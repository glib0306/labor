"""Unit tests for the AI models: python -m unittest test_models -v"""
import datetime as dt
import unittest

from ilwms_ai import models


def series(n, fn):
    d0 = dt.date(2026, 1, 5)  # a Monday
    return [{"date": (d0 + dt.timedelta(days=i)).isoformat(), "value": fn(i, (d0 + dt.timedelta(days=i)).weekday())} for i in range(n)]


class ForecastTests(unittest.TestCase):
    def test_recovers_trend_and_weekly_pattern(self):
        s = series(84, lambda i, wd: 50 + 0.1 * i - (20 if wd >= 5 else 0))
        out = models.forecast_series("staffing_forecast", s, 7)
        self.assertEqual(out["version"], "1.0.0")
        f = out["result"]["forecast"]
        self.assertEqual(len(f), 7)
        # The forecast starts on a Monday (day 84): 50 + 8.4 = 58.4
        self.assertAlmostEqual(f[0]["value"], 58.4, places=2)
        self.assertAlmostEqual(f[5]["value"], 50 + 0.1 * 89 - 20, places=2)  # Saturday
        self.assertLess(out["quality"]["mae"], 1e-6)

    def test_needs_history(self):
        with self.assertRaises(ValueError):
            models.forecast_series("staffing_forecast", series(5, lambda i, wd: 1), 7)

    def test_rate_is_clipped(self):
        s = series(30, lambda i, wd: 0.02 * i)
        out = models.forecast_series("absenteeism_forecast", s, 30, clip=(0.0, 1.0))
        self.assertTrue(all(0.0 <= p["value"] <= 1.0 for p in out["result"]["forecast"]))


class AnomalyTests(unittest.TestCase):
    def test_flags_outlier_only(self):
        rows = [{"employeeId": i, "late_days": 1, "absent_days": 0, "incomplete_days": 0, "avg_worked_minutes": 480, "early_days": 0} for i in range(1, 20)]
        rows.append({"employeeId": 99, "late_days": 12, "absent_days": 0, "incomplete_days": 0, "avg_worked_minutes": 470, "early_days": 0})
        rows[3]["incomplete_days"] = 1  # one missed clock-out is normal, not an anomaly
        out = models.attendance_anomalies(rows)
        self.assertEqual([f["employeeId"] for f in out["result"]["flagged"]], [99])


class ScheduleTests(unittest.TestCase):
    def test_respects_skill_rest_and_balance(self):
        payload = {
            "dates": ["2026-12-01", "2026-12-02"],
            "shifts": [{"id": 1, "code": "D", "requiredSkill": None, "crossesMidnight": False},
                       {"id": 2, "code": "N", "requiredSkill": "FORKLIFT", "crossesMidnight": True}],
            "requirements": [{"shiftId": 2, "date": "2026-12-01", "count": 1}, {"shiftId": 1, "date": "2026-12-02", "count": 2}],
            "employees": [{"id": 10, "skills": ["FORKLIFT"]}, {"id": 11, "skills": []}, {"id": 12, "skills": [], "unavailable": ["2026-12-02"]}],
        }
        out = models.optimize_schedule(payload)
        a = out["result"]["assignments"]
        self.assertIn({"employeeId": 10, "date": "2026-12-01", "shiftId": 2}, a)
        day2 = [x["employeeId"] for x in a if x["date"] == "2026-12-02"]
        self.assertEqual(day2, [11])  # 10 rests after nights, 12 unavailable
        self.assertEqual(out["result"]["unmet"], [{"date": "2026-12-02", "shiftId": 1, "missing": 1}])


if __name__ == "__main__":
    unittest.main()
