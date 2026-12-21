import http from 'http';
import { URL } from 'url';
import { Router } from 'express';
import { config } from '../config';
import { ah, input, AppError, badRequest, notFound, conflict, forbidden } from '../core/http';
import { requirePerm, orgOf, can, deptFilterSql, deptScope } from '../core/auth';
import { camelRows, toCamel } from '../core/crud';
import { audit } from '../core/audit';
import { query, queryOne, execute, nowSql, withTransaction } from '../db/pool';
import { addDays, eachDate } from '../domain/time';

export const aiRouter = Router();

/** Calls the local AI engine. Node 12 has no fetch, so this uses the http module. */
export function callEngine(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<any> {
  const url = new URL(path, config.aiEngineUrl);
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname, method, timeout: 60000,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let parsed: any = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* handled below */ }
          if (res.statusCode === 200) return resolve(parsed);
          const msg = parsed && typeof parsed.error === 'string' ? parsed.error : `AI engine returned HTTP ${res.statusCode}; check AI_ENGINE_URL (${config.aiEngineUrl})`;
          reject(new AppError(res.statusCode === 422 ? 422 : 502, 'AI_ENGINE', msg));
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => reject(new AppError(503, 'AI_UNAVAILABLE', 'The local AI engine is not running. Start it with scripts/start-ai.')));
    if (data) req.write(data);
    req.end();
  });
}

async function storePrediction(orgId: number, userId: number, out: any, params: unknown): Promise<number> {
  const r = await execute(
    `INSERT INTO ai_predictions (organization_id, model_code, model_version, request_params, result, review_status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, 'PENDING_REVIEW', ?, ?)`,
    [orgId, out.model, out.version, JSON.stringify(params), JSON.stringify(out), userId, nowSql()],
  );
  await execute(
    `INSERT INTO ai_models (code, name, purpose, method, current_version, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
     ON DUPLICATE KEY UPDATE current_version = VALUES(current_version), method = VALUES(method), updated_at = VALUES(updated_at)`,
    [out.model, out.model, out.model, out.method || '', out.version, nowSql(), nowSql()],
  );
  return r.insertId;
}

function dateRange(i: ReturnType<typeof input>, defaultDays: number) {
  const today = new Date().toISOString().slice(0, 10);
  const to = i.optDate('to') || addDays(today, -1);
  const from = i.optDate('from') || addDays(to, -(defaultDays - 1));
  if (from > to) throw badRequest('from must be on or before to');
  if (eachDate(from, to).length > 730) throw badRequest('History is limited to 730 days');
  return { from, to };
}

/** Daily series from processed attendance: present headcount and absence rate. */
async function dailySeries(req: any, orgId: number, from: string, to: string, departmentId?: number | null) {
  const scope = deptFilterSql(req.auth, orgId);
  const params: any[] = [orgId, from, to, ...scope.params];
  let dept = '';
  if (departmentId) { dept = ' AND e.department_id = ?'; params.push(departmentId); }
  const rows = await query<any>(
    `SELECT r.work_date, SUM(r.status IN ('PRESENT','INCOMPLETE')) AS present, SUM(r.status = 'ABSENT') AS absent,
            SUM(r.status IN ('PRESENT','INCOMPLETE','ABSENT')) AS scheduled
       FROM attendance_records r JOIN employees e ON e.id = r.employee_id
      WHERE r.organization_id = ? AND r.work_date BETWEEN ? AND ?${scope.sql}${dept} GROUP BY r.work_date ORDER BY r.work_date`,
    params,
  );
  const byDate = new Map(rows.map((r) => [r.work_date, r]));
  return eachDate(from, to).map((d) => {
    const r: any = byDate.get(d);
    const scheduled = r ? Number(r.scheduled) : 0;
    return { date: d, present: r ? Number(r.present) : 0, absent: r ? Number(r.absent) : 0, scheduled,
      absenceRate: scheduled ? Number(r.absent) / scheduled : null };
  });
}

// ------------------------------------------------------------ traditional analytics (SRS 4.14)
aiRouter.get(
  '/analytics/workforce',
  requirePerm('report.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId);
    const p = [orgId, ...scope.params];
    const [byDept, byCategory, byStatus, hires, exits] = await Promise.all([
      query<any>(`SELECT COALESCE(d.name, '(none)') AS name, COUNT(*) AS n FROM employees e LEFT JOIN departments d ON d.id = e.department_id
        WHERE e.organization_id = ? AND e.status IN ('ACTIVE','ON_LEAVE')${scope.sql} GROUP BY d.name ORDER BY n DESC`, p),
      query<any>(`SELECT e.employment_category AS name, COUNT(*) AS n FROM employees e WHERE e.organization_id = ? AND e.status IN ('ACTIVE','ON_LEAVE')${scope.sql}
        GROUP BY e.employment_category ORDER BY n DESC`, p),
      query<any>(`SELECT e.status AS name, COUNT(*) AS n FROM employees e WHERE e.organization_id = ?${scope.sql} GROUP BY e.status`, p),
      query<any>(`SELECT DATE_FORMAT(e.hire_date, '%Y-%m') AS month, COUNT(*) AS n FROM employees e
        WHERE e.organization_id = ? AND e.hire_date >= DATE_SUB(UTC_DATE(), INTERVAL 12 MONTH)${scope.sql} GROUP BY month ORDER BY month`, p),
      query<any>(`SELECT DATE_FORMAT(e.termination_date, '%Y-%m') AS month, COUNT(*) AS n FROM employees e
        WHERE e.organization_id = ? AND e.termination_date >= DATE_SUB(UTC_DATE(), INTERVAL 12 MONTH)${scope.sql} GROUP BY month ORDER BY month`, p),
    ]);
    const num = (rows: any[]) => rows.map((r) => ({ ...r, n: Number(r.n) }));
    res.json({ byDepartment: num(byDept), byCategory: num(byCategory), byStatus: num(byStatus), hires: num(hires), exits: num(exits) });
  }),
);

aiRouter.get(
  '/analytics/attendance',
  requirePerm('attendance.read', 'report.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const { from, to } = dateRange(input(req.query), 30);
    res.json({ from, to, data: await dailySeries(req, orgId, from, to, Number(req.query.departmentId) || null) });
  }),
);

aiRouter.get(
  '/analytics/labor-cost',
  requirePerm('payroll.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const rows = await query<any>(
      `SELECT p.code AS period, p.start_date, COALESCE(d.name, '(none)') AS department, SUM(pd.gross_pay) AS gross, SUM(pd.overtime_pay) AS overtime
         FROM payroll_runs r JOIN payroll_periods p ON p.id = r.period_id JOIN payroll_details pd ON pd.run_id = r.id
         LEFT JOIN departments d ON d.id = pd.department_id
        WHERE r.organization_id = ? AND r.status IN ('CALCULATED','APPROVED','FINALIZED') AND r.run_type = 'REGULAR'
        GROUP BY p.code, p.start_date, d.name ORDER BY p.start_date DESC LIMIT 500`,
      [orgId],
    );
    res.json({ data: rows.map((r) => ({ ...toCamel(r), gross: Number(r.gross), overtime: Number(r.overtime) })) });
  }),
);

// ------------------------------------------------------------ AI (SRS 5.2)
aiRouter.get('/ai/health', requirePerm('ai.use'), ah(async (_req, res) => {
  try {
    res.json({ engine: await callEngine('/health') });
  } catch (e: any) {
    res.json({ engine: null, error: e.message });
  }
}));

aiRouter.get(
  '/ai/models',
  requirePerm('ai.use'),
  ah(async (_req, res) => {
    let engine: any = null;
    try {
      engine = await callEngine('/models');
    } catch { /* engine offline: list what the database knows */ }
    if (engine) {
      for (const m of engine.models) {
        await execute(
          `INSERT INTO ai_models (code, name, purpose, method, current_version, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
           ON DUPLICATE KEY UPDATE name = VALUES(name), purpose = VALUES(purpose), method = VALUES(method), current_version = VALUES(current_version), updated_at = VALUES(updated_at)`,
          [m.code, m.name, m.purpose, m.method, m.version, nowSql(), nowSql()],
        );
      }
    }
    const rows = await query<any>(
      `SELECT m.*, (SELECT COUNT(*) FROM ai_predictions p WHERE p.model_code = m.code) AS predictions,
              (SELECT COUNT(*) FROM ai_feedback f JOIN ai_predictions p ON p.id = f.prediction_id WHERE p.model_code = m.code AND f.decision = 'ACCEPTED') AS accepted,
              (SELECT COUNT(*) FROM ai_feedback f JOIN ai_predictions p ON p.id = f.prediction_id WHERE p.model_code = m.code AND f.decision = 'REJECTED') AS rejected
         FROM ai_models m ORDER BY m.code`,
    );
    res.json({ engineOnline: !!engine, data: camelRows(rows) });
  }),
);

aiRouter.post(
  '/ai/forecast/staffing',
  requirePerm('ai.use'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const { from, to } = dateRange(i, 90);
    const horizon = i.optInt('horizon', { min: 1, max: 90 }) || 14;
    const departmentId = i.optInt('departmentId') || null;
    const daily = await dailySeries(req, orgId, from, to, departmentId);
    const series = daily.filter((d) => d.scheduled > 0).map((d) => ({ date: d.date, value: d.present }));
    const out = await callEngine('/forecast/staffing', { series, horizon });
    const params = { from, to, horizon, departmentId };
    const id = await storePrediction(orgId, req.auth!.userId, out, params);
    res.json({ predictionId: id, history: series, ...out });
  }),
);

aiRouter.post(
  '/ai/forecast/absenteeism',
  requirePerm('ai.use'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const { from, to } = dateRange(i, 90);
    const horizon = i.optInt('horizon', { min: 1, max: 90 }) || 14;
    const departmentId = i.optInt('departmentId') || null;
    const daily = await dailySeries(req, orgId, from, to, departmentId);
    const series = daily.filter((d) => d.absenceRate !== null).map((d) => ({ date: d.date, value: d.absenceRate }));
    const out = await callEngine('/forecast/absenteeism', { series, horizon });
    const id = await storePrediction(orgId, req.auth!.userId, out, { from, to, horizon, departmentId });
    res.json({ predictionId: id, history: series, ...out });
  }),
);

/** Group-level attendance anomalies (FR-ATT-017, FR-AI-005). Uses attendance features only. */
aiRouter.post(
  '/ai/anomalies/attendance',
  requirePerm('ai.use'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    if (!can(req, 'attendance.read')) throw forbidden('Attendance access is needed to analyse attendance patterns');
    const i = input(req.body);
    const { from, to } = dateRange(i, 30);
    const scope = deptFilterSql(req.auth!, orgId);
    const rows = await query<any>(
      `SELECT r.employee_id, e.employee_no, e.first_name, e.last_name,
              SUM(r.late_minutes > 0) AS late_days, SUM(r.status = 'ABSENT') AS absent_days, SUM(r.status = 'INCOMPLETE') AS incomplete_days,
              SUM(r.early_leave_minutes > 0) AS early_days,
              AVG(IF(r.status = 'PRESENT', r.worked_minutes, NULL)) AS avg_worked_minutes
         FROM attendance_records r JOIN employees e ON e.id = r.employee_id
        WHERE r.organization_id = ? AND r.work_date BETWEEN ? AND ?${scope.sql}
        GROUP BY r.employee_id, e.employee_no, e.first_name, e.last_name`,
      [orgId, from, to, ...scope.params],
    );
    const features = rows.map((r) => ({
      employeeId: r.employee_id, late_days: Number(r.late_days), absent_days: Number(r.absent_days), incomplete_days: Number(r.incomplete_days),
      early_days: Number(r.early_days), avg_worked_minutes: r.avg_worked_minutes === null ? 0 : Number(r.avg_worked_minutes),
    }));
    const out = await callEngine('/anomaly/attendance', { rows: features });
    const names = new Map(rows.map((r) => [r.employee_id, { employeeNo: r.employee_no, name: `${r.first_name} ${r.last_name}` }]));
    out.result.flagged = out.result.flagged.map((f: any) => ({ ...f, ...names.get(f.employeeId) }));
    const id = await storePrediction(orgId, req.auth!.userId, out, { from, to });
    res.json({ predictionId: id, ...out });
  }),
);

/** Proposes a roster (FR-AI-006). Nothing is assigned until a person accepts the proposal. */
aiRouter.post(
  '/ai/optimize/schedule',
  requirePerm('ai.use'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const from = i.date('from');
    const to = i.optDate('to') || addDays(from, 6);
    const dates = eachDate(from, to);
    if (dates.length > 31) throw badRequest('Optimize at most 31 days at a time');
    const departmentId = i.int('departmentId');
    const depts = deptScope(req.auth!, orgId);
    if (depts !== null && !depts.includes(departmentId)) throw forbidden('Department is outside your scope');
    const reqs = req.body.requirements;
    if (!Array.isArray(reqs) || !reqs.length) throw badRequest('requirements must list {shiftTemplateId, count, weekdays?}');
    const templateIds = Array.from(new Set(reqs.map((r: any) => Number(r.shiftTemplateId))));
    const templates = await query<any>(
      `SELECT id, code, start_time, end_time, required_skill FROM shift_templates WHERE organization_id = ? AND status = 'ACTIVE' AND id IN (${templateIds.map(() => '?').join(',')})`,
      [orgId, ...templateIds],
    );
    if (templates.length !== templateIds.length) throw notFound('Shift template');
    const employees = await query<any>(
      "SELECT id FROM employees WHERE organization_id = ? AND department_id = ? AND status = 'ACTIVE' ORDER BY id", [orgId, departmentId]);
    if (!employees.length) throw badRequest('Department has no active employees');
    const ids = employees.map((e) => e.id);
    const inList = ids.map(() => '?').join(',');
    const skills = await query<any>(`SELECT employee_id, skill_code FROM employee_skills WHERE employee_id IN (${inList}) AND (certified_until IS NULL OR certified_until >= UTC_DATE())`, ids);
    const leaves = await query<any>(`SELECT employee_id, start_date, end_date FROM leave_requests WHERE status = 'APPROVED' AND employee_id IN (${inList}) AND start_date <= ? AND end_date >= ?`, [...ids, to, from]);
    const existing = await query<any>(`SELECT employee_id, work_date, shift_template_id FROM shift_assignments WHERE status <> 'CANCELLED' AND employee_id IN (${inList}) AND work_date BETWEEN ? AND ?`, [...ids, addDays(from, -1), to]);

    const payload = {
      dates,
      shifts: templates.map((t) => ({ id: t.id, code: t.code, requiredSkill: t.required_skill, crossesMidnight: t.end_time <= t.start_time })),
      requirements: dates.flatMap((d) => reqs
        .filter((r: any) => !Array.isArray(r.weekdays) || r.weekdays.map(Number).includes(new Date(`${d}T00:00:00Z`).getUTCDay()))
        .map((r: any) => ({ shiftId: Number(r.shiftTemplateId), date: d, count: Math.max(0, Math.min(500, Number(r.count) || 0)) }))),
      employees: employees.map((e) => ({
        id: e.id,
        skills: skills.filter((s) => s.employee_id === e.id).map((s) => s.skill_code),
        unavailable: dates.filter((d) => leaves.some((l) => l.employee_id === e.id && l.start_date <= d && l.end_date >= d)),
        maxShiftsPerWeek: Number(req.body.maxShiftsPerWeek) || 5,
      })),
      existing: existing.map((x) => ({ employeeId: x.employee_id, date: x.work_date, shiftId: x.shift_template_id })),
    };
    const out = await callEngine('/optimize/schedule', payload);
    const id = await storePrediction(orgId, req.auth!.userId, out, { from, to, departmentId, requirements: reqs });
    res.json({ predictionId: id, ...out });
  }),
);

aiRouter.get(
  '/ai/predictions',
  requirePerm('ai.use', 'ai.review'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [orgId];
    let extra = '';
    if (req.query.model) { extra += ' AND p.model_code = ?'; params.push(String(req.query.model)); }
    if (req.query.status) { extra += ' AND p.review_status = ?'; params.push(String(req.query.status)); }
    const rows = await query<any>(
      `SELECT p.id, p.model_code, p.model_version, p.request_params, p.review_status, p.created_at, u.display_name AS created_by_name
         FROM ai_predictions p LEFT JOIN users u ON u.id = p.created_by WHERE p.organization_id = ?${extra} ORDER BY p.id DESC LIMIT 200`,
      params,
    );
    res.json({ data: rows.map((r) => ({ ...toCamel(r), requestParams: JSON.parse(r.request_params) })) });
  }),
);

aiRouter.get(
  '/ai/predictions/:id',
  requirePerm('ai.use', 'ai.review'),
  ah(async (req, res) => {
    const p = await queryOne<any>('SELECT * FROM ai_predictions WHERE id = ? AND organization_id = ?', [req.params.id, orgOf(req)]);
    if (!p) throw notFound('Prediction');
    const feedback = await query('SELECT f.*, u.display_name AS reviewer_name FROM ai_feedback f LEFT JOIN users u ON u.id = f.reviewer_id WHERE f.prediction_id = ?', [p.id]);
    res.json({ ...toCamel(p), requestParams: JSON.parse(p.request_params), result: JSON.parse(p.result), feedback: camelRows(feedback) });
  }),
);

/** Human review of an AI output (FR-AI-016, BR-012). */
aiRouter.post(
  '/ai/feedback',
  requirePerm('ai.review'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const predictionId = i.int('predictionId');
    const decision = i.oneOf('decision', ['ACCEPTED', 'REJECTED'] as const);
    const comments = i.optStr('comments', { max: 1000 }) || null;
    const p = await queryOne<any>('SELECT * FROM ai_predictions WHERE id = ? AND organization_id = ?', [predictionId, orgId]);
    if (!p) throw notFound('Prediction');
    if (p.review_status !== 'PENDING_REVIEW') throw conflict('This output was already reviewed');
    await withTransaction(async (conn) => {
      await execute('INSERT INTO ai_feedback (prediction_id, reviewer_id, decision, comments, created_at) VALUES (?, ?, ?, ?, ?)',
        [p.id, req.auth!.userId, decision, comments, nowSql()], conn);
      await execute('UPDATE ai_predictions SET review_status = ? WHERE id = ?', [decision, p.id], conn);
      await audit(req, { action: `AI_${decision}`, entityType: 'ai_prediction', entityId: p.id, organizationId: orgId, after: { model: p.model_code, version: p.model_version, comments } }, conn);
    });
    res.json({ ok: true });
  }),
);

/** Turns an accepted schedule proposal into planned assignments (source = AI). */
aiRouter.post(
  '/ai/predictions/:id/apply-schedule',
  requirePerm('schedule.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const p = await queryOne<any>('SELECT * FROM ai_predictions WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!p) throw notFound('Prediction');
    if (p.model_code !== 'schedule_optimizer') throw badRequest('Not a schedule proposal');
    if (p.review_status !== 'ACCEPTED') throw conflict('The proposal must be reviewed and accepted first');
    const out = JSON.parse(p.result);
    const now = nowSql();
    let created = 0;
    await withTransaction(async (conn) => {
      for (const a of out.result.assignments) {
        const r = await execute(
          `INSERT IGNORE INTO shift_assignments (organization_id, employee_id, shift_template_id, work_date, status, source, created_by, created_at, updated_at)
           SELECT ?, e.id, ?, ?, 'PLANNED', 'AI', ?, ?, ? FROM employees e WHERE e.id = ? AND e.organization_id = ?`,
          [orgId, a.shiftId, a.date, req.auth!.userId, now, now, a.employeeId, orgId], conn);
        created += r.affectedRows;
      }
      await audit(req, { action: 'AI_SCHEDULE_APPLY', entityType: 'ai_prediction', entityId: p.id, organizationId: orgId, after: { created } }, conn);
    });
    res.json({ created, skipped: out.result.assignments.length - created });
  }),
);
