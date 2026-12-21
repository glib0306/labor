"""ILWMS local AI models (SRS section 5).

Every function is deterministic, CPU-only and explainable, and returns:
  model, version, result, explanation, quality (where measurable).

Safeguards (SRS 5.4): these models forecast, flag and propose. They never decide
anything about an individual's employment; the backend stores every output as
PENDING_REVIEW until an authorized person accepts or rejects it.
Inputs never include sensitive personal characteristics (age, gender, national id).
"""
import datetime as dt
import math

try:
    import numpy as np
except ImportError:  # the engine still runs, with pure-Python fallbacks
    np = None

MODELS = {
    "staffing_forecast": {
        "version": "1.0.0",
        "name": "Staffing forecast",
        "purpose": "Forecast daily headcount present (FR-AI-001)",
        "method": "Linear trend + day-of-week seasonality (least squares), 80% interval from residuals",
    },
    "absenteeism_forecast": {
        "version": "1.0.0",
        "name": "Absenteeism forecast",
        "purpose": "Forecast daily absence rate (FR-AI-003)",
        "method": "Linear trend + day-of-week seasonality (least squares), clipped to [0, 1]",
    },
    "attendance_anomaly": {
        "version": "1.1.0",
        "name": "Attendance pattern anomaly",
        "purpose": "Flag unusual attendance patterns for human review (FR-AI-005, FR-ATT-017)",
        "method": "Robust z-score (median / MAD with per-feature floor) per feature, threshold 3.5",
    },
    "schedule_optimizer": {
        "version": "1.0.0",
        "name": "Schedule optimizer",
        "purpose": "Propose shift assignments meeting staffing needs (FR-AI-006, FR-SCH-014)",
        "method": "Constraint-based greedy assignment with fairness balancing",
    },
}


def _meta(code):
    m = MODELS[code]
    return {"model": code, "version": m["version"], "method": m["method"]}


# --------------------------------------------------------------------- linear algebra helpers
def _lstsq(X, y):
    """Least squares solution; numpy when present, else normal equations with Gauss-Jordan."""
    if np is not None:
        coef, *_ = np.linalg.lstsq(np.array(X, dtype=float), np.array(y, dtype=float), rcond=None)
        return [float(c) for c in coef]
    n = len(X[0])
    A = [[sum(X[k][i] * X[k][j] for k in range(len(X))) for j in range(n)] for i in range(n)]
    b = [sum(X[k][i] * y[k] for k in range(len(X))) for i in range(n)]
    for i in range(n):
        A[i][i] += 1e-9  # ridge term keeps the system solvable
    for i in range(n):
        p = max(range(i, n), key=lambda r: abs(A[r][i]))
        A[i], A[p], b[i], b[p] = A[p], A[i], b[p], b[i]
        piv = A[i][i] or 1e-12
        for j in range(i, n):
            A[i][j] /= piv
        b[i] /= piv
        for r in range(n):
            if r != i and A[r][i]:
                f = A[r][i]
                for j in range(i, n):
                    A[r][j] -= f * A[i][j]
                b[r] -= f * b[i]
    return b


def _design(t, weekday, use_dow):
    row = [1.0, float(t)]
    if use_dow:
        row += [1.0 if weekday == d else 0.0 for d in range(1, 7)]  # Monday is the baseline
    return row


def _parse_date(s):
    return dt.date(int(s[0:4]), int(s[5:7]), int(s[8:10]))


def forecast_series(code, series, horizon, clip=None):
    """series: [{date: YYYY-MM-DD, value: float}] ordered by date."""
    if horizon < 1 or horizon > 90:
        raise ValueError("horizon must be between 1 and 90 days")
    pts = [(_parse_date(p["date"]), float(p["value"])) for p in series if p.get("value") is not None]
    pts.sort()
    if len(pts) < 14:
        raise ValueError("At least 14 days of history are needed for a forecast")
    d0 = pts[0][0]
    use_dow = len(pts) >= 28
    X = [_design((d - d0).days, d.weekday(), use_dow) for d, _ in pts]
    y = [v for _, v in pts]

    # Hold out the last 20% to measure accuracy before refitting on everything.
    split = max(7, int(len(pts) * 0.8))
    quality = None
    if len(pts) - split >= 3:
        coef_tr = _lstsq(X[:split], y[:split])
        errs = [abs(sum(c * x for c, x in zip(coef_tr, X[k])) - y[k]) for k in range(split, len(pts))]
        denom = sum(abs(v) for v in y[split:]) or 1.0
        quality = {
            "holdoutDays": len(errs),
            "mae": round(sum(errs) / len(errs), 4),
            "wape": round(sum(errs) / denom, 4),
        }

    coef = _lstsq(X, y)
    fitted = [sum(c * x for c, x in zip(coef, row)) for row in X]
    resid = [a - b for a, b in zip(y, fitted)]
    sd = math.sqrt(sum(r * r for r in resid) / max(1, len(resid) - len(coef)))
    z80 = 1.2816

    last = pts[-1][0]
    out = []
    for h in range(1, horizon + 1):
        d = last + dt.timedelta(days=h)
        v = sum(c * x for c, x in zip(coef, _design((d - d0).days, d.weekday(), use_dow)))
        lo, hi = v - z80 * sd, v + z80 * sd
        if clip:
            v, lo, hi = (min(clip[1], max(clip[0], a)) for a in (v, lo, hi))
        out.append({"date": d.isoformat(), "value": round(v, 4), "low": round(lo, 4), "high": round(hi, 4)})

    trend = coef[1] * 7
    explanation = [
        "Fitted on {} days of history ({} to {}).".format(len(pts), pts[0][0].isoformat(), last.isoformat()),
        "Trend: {}{:.3f} per week.".format("+" if trend >= 0 else "", trend),
    ]
    if use_dow:
        names = ["Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
        effects = sorted(zip(names, coef[2:]), key=lambda e: e[1])
        explanation.append(
            "Day-of-week effect vs Monday: lowest {} ({:+.2f}), highest {} ({:+.2f}).".format(
                effects[0][0], effects[0][1], effects[-1][0], effects[-1][1]
            )
        )
    else:
        explanation.append("Less than 28 days of history: day-of-week pattern not modelled.")
    if quality:
        explanation.append(
            "Hold-out check on last {} days: mean absolute error {:.3f}.".format(quality["holdoutDays"], quality["mae"])
        )
    res = _meta(code)
    res.update({"result": {"forecast": out, "residualSd": round(sd, 4)}, "explanation": explanation, "quality": quality})
    return res


# --------------------------------------------------------------------- anomaly detection
FEATURES = ["late_days", "absent_days", "incomplete_days", "avg_worked_minutes", "early_days"]
# Smallest spread used per feature. Without it, a feature that is 0 for most people has
# MAD = 0 and a single missed clock-out would look extreme.
SCALE_FLOOR = {"late_days": 1.0, "absent_days": 1.0, "incomplete_days": 1.0, "early_days": 1.0, "avg_worked_minutes": 15.0}


def _median(xs):
    s = sorted(xs)
    n = len(s)
    return 0.0 if n == 0 else (s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2.0)


def attendance_anomalies(rows, threshold=3.5):
    """rows: [{employeeId, late_days, absent_days, incomplete_days, avg_worked_minutes, early_days}].

    Flags people whose pattern is far from the group on any feature. A flag is a prompt
    for a supervisor to look, not a finding of misconduct.
    """
    if len(rows) < 5:
        raise ValueError("At least 5 employees are needed to compare attendance patterns")
    stats = {}
    for f in FEATURES:
        vals = [float(r.get(f) or 0) for r in rows]
        med = _median(vals)
        mad = _median([abs(v - med) for v in vals])
        stats[f] = (med, max(mad, SCALE_FLOOR[f]))
    flagged = []
    for r in rows:
        reasons = []
        score = 0.0
        for f in FEATURES:
            med, scale = stats[f]
            v = float(r.get(f) or 0)
            z = 0.6745 * (v - med) / scale  # modified z-score (Iglewicz & Hoaglin)
            if f == "avg_worked_minutes":
                z = -z  # unusually short days are the concern
            if z > threshold:
                reasons.append("{} = {:g} (group median {:g})".format(f, v, med))
            score = max(score, z)
        if reasons:
            flagged.append({"employeeId": r["employeeId"], "score": round(score, 2), "reasons": reasons})
    flagged.sort(key=lambda x: -x["score"])
    res = _meta("attendance_anomaly")
    res.update({
        "result": {"flagged": flagged, "population": len(rows), "threshold": threshold},
        "explanation": [
            "Compared {} employees on {}.".format(len(rows), ", ".join(FEATURES)),
            "{} flagged with a robust z-score above {}.".format(len(flagged), threshold),
            "Flags are for supervisor review only; they are not evidence of misconduct.",
        ],
        "quality": None,
    })
    return res


# --------------------------------------------------------------------- schedule optimization
def optimize_schedule(payload):
    """Greedy constraint-based roster proposal.

    payload = {
      dates: [YYYY-MM-DD], shifts: [{id, code, requiredSkill, crossesMidnight}],
      requirements: [{shiftId, date, count}],
      employees: [{id, skills: [..], unavailable: [dates], maxShiftsPerWeek}],
      existing: [{employeeId, date, shiftId}]
    }
    Hard rules: one shift per employee per day, availability, required skill, no day
    shift right after a night shift, weekly cap. Soft rule: spread shifts evenly.
    """
    dates = sorted(payload.get("dates") or [])
    shifts = {s["id"]: s for s in payload.get("shifts") or []}
    reqs = payload.get("requirements") or []
    emps = payload.get("employees") or []
    if not dates or not shifts or not emps:
        raise ValueError("dates, shifts and employees are required")

    busy = {}
    load = {e["id"]: 0 for e in emps}
    for x in payload.get("existing") or []:
        busy[(x["employeeId"], x["date"])] = x["shiftId"]
        if x["employeeId"] in load:
            load[x["employeeId"]] += 1
    week_load = {}

    def week_of(d):
        y, w, _ = _parse_date(d).isocalendar()
        return (y, w)

    for (eid, d), _sid in list(busy.items()):
        week_load[(eid, week_of(d))] = week_load.get((eid, week_of(d)), 0) + 1

    assignments, unmet = [], []
    # Hardest needs first: shifts needing a skill, then by date.
    order = sorted(reqs, key=lambda r: (r["date"], 0 if shifts.get(r["shiftId"], {}).get("requiredSkill") else 1))
    for r in order:
        s = shifts.get(r["shiftId"])
        if not s:
            continue
        need = int(r.get("count") or 0) - sum(1 for (e, d), sid in busy.items() if d == r["date"] and sid == s["id"])
        prev_day = (_parse_date(r["date"]) - dt.timedelta(days=1)).isoformat()
        for _ in range(max(0, need)):
            best = None
            for e in emps:
                eid = e["id"]
                if (eid, r["date"]) in busy or r["date"] in (e.get("unavailable") or []):
                    continue
                if s.get("requiredSkill") and s["requiredSkill"] not in (e.get("skills") or []):
                    continue
                prev = busy.get((eid, prev_day))
                if prev and shifts.get(prev, {}).get("crossesMidnight") and not s.get("crossesMidnight"):
                    continue  # rest rule after a night shift
                cap = e.get("maxShiftsPerWeek") or 5
                if week_load.get((eid, week_of(r["date"])), 0) >= cap:
                    continue
                key = (load[eid], eid)  # fewest shifts first, then stable order
                if best is None or key < best[0]:
                    best = (key, eid)
            if best is None:
                unmet.append({"date": r["date"], "shiftId": s["id"], "missing": 1})
                continue
            eid = best[1]
            busy[(eid, r["date"])] = s["id"]
            load[eid] += 1
            week_load[(eid, week_of(r["date"]))] = week_load.get((eid, week_of(r["date"])), 0) + 1
            assignments.append({"employeeId": eid, "date": r["date"], "shiftId": s["id"]})

    merged = {}
    for u in unmet:
        k = (u["date"], u["shiftId"])
        merged[k] = merged.get(k, 0) + 1
    unmet = [{"date": k[0], "shiftId": k[1], "missing": v} for k, v in sorted(merged.items())]
    total_req = sum(int(r.get("count") or 0) for r in reqs)
    filled = total_req - sum(u["missing"] for u in unmet)
    loads = [v for v in load.values()]
    res = _meta("schedule_optimizer")
    res.update({
        "result": {"assignments": assignments, "unmet": unmet},
        "explanation": [
            "Filled {} of {} required shift slots.".format(filled, total_req),
            "Rules applied: one shift per day, availability, required skills, no day shift after a night shift, weekly cap.",
            "Shifts per employee range from {} to {} (balanced by assigning the least-loaded first).".format(
                min(loads) if loads else 0, max(loads) if loads else 0
            ),
            "This is a proposal. A scheduler must accept it before any assignment is created.",
        ],
        "quality": {"coverage": round(filled / total_req, 4) if total_req else 1.0},
    })
    return res
