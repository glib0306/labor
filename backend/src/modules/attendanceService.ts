import { computeDay, ShiftDef, CalcEvent, AttendanceRules } from '../domain/attendanceCalc';
import { shiftWindow } from '../domain/attendanceCalc';
import { addDays, eachDate, localToUtcMs, msToSql, sqlToMs } from '../domain/time';
import { query, queryOne, execute, nowSql, withTransaction } from '../db/pool';
import { getSettings } from './settings';

const HOUR = 3600000;

export async function attendanceRules(orgId: number): Promise<Partial<AttendanceRules>> {
  const s = await getSettings(orgId);
  return {
    overtimeThresholdMinutes: Number(s['attendance.overtime_threshold_minutes']),
    overtimeRoundingMinutes: Number(s['attendance.overtime_rounding_minutes']),
    autoBreakAfterMinutes: Number(s['attendance.auto_break_after_minutes']),
    duplicateWindowSeconds: Number(s['attendance.duplicate_window_seconds']),
  };
}

/**
 * Recomputes attendance_records for an organization over [from, to] (FR-ATT-004..012).
 * Re-running is safe: each employee-day is upserted.
 */
export async function processAttendance(orgId: number, from: string, to: string, employeeIds?: number[]): Promise<{ days: number; records: number }> {
  const org = await queryOne<any>('SELECT timezone FROM organizations WHERE id = ?', [orgId]);
  const tz = org ? org.timezone : 'UTC';
  const rules = await attendanceRules(orgId);
  const empFilter = employeeIds && employeeIds.length ? ` AND e.id IN (${employeeIds.map(() => '?').join(',')})` : '';
  const empParams = employeeIds && employeeIds.length ? employeeIds : [];

  const employees = await query<any>(
    `SELECT e.id, e.hire_date, e.termination_date FROM employees e
      WHERE e.organization_id = ? AND e.hire_date <= ? AND (e.termination_date IS NULL OR e.termination_date >= ?)${empFilter}`,
    [orgId, to, from, ...empParams],
  );
  if (!employees.length) return { days: 0, records: 0 };
  const ids = employees.map((e) => e.id);
  const inList = ids.map(() => '?').join(',');

  const shifts = await query<any>(
    `SELECT sa.id, sa.employee_id, sa.work_date, st.start_time, st.end_time, st.break_minutes, st.grace_minutes
       FROM shift_assignments sa JOIN shift_templates st ON st.id = sa.shift_template_id
      WHERE sa.organization_id = ? AND sa.status <> 'CANCELLED' AND sa.work_date BETWEEN ? AND ? AND sa.employee_id IN (${inList})`,
    [orgId, from, to, ...ids],
  );
  const shiftMap = new Map<string, any>(shifts.map((s) => [`${s.employee_id}|${s.work_date}`, s]));

  const leaves = await query<any>(
    `SELECT employee_id, start_date, end_date FROM leave_requests
      WHERE organization_id = ? AND status = 'APPROVED' AND start_date <= ? AND end_date >= ? AND employee_id IN (${inList})`,
    [orgId, to, from, ...ids],
  );
  const holidays = new Set(
    (await query<any>('SELECT holiday_date FROM holidays WHERE organization_id = ? AND holiday_date BETWEEN ? AND ?', [orgId, from, to])).map(
      (h) => h.holiday_date,
    ),
  );

  const evFrom = msToSql(localToUtcMs(addDays(from, -1), '00:00', tz));
  const evTo = msToSql(localToUtcMs(addDays(to, 2), '00:00', tz));
  const events = await query<any>(
    `SELECT employee_id, event_type, event_time FROM attendance_events
      WHERE organization_id = ? AND event_time >= ? AND event_time < ? AND employee_id IN (${inList}) ORDER BY event_time`,
    [orgId, evFrom, evTo, ...ids],
  );
  const evByEmp = new Map<number, CalcEvent[]>();
  for (const e of events) {
    if (!evByEmp.has(e.employee_id)) evByEmp.set(e.employee_id, []);
    evByEmp.get(e.employee_id)!.push({ type: e.event_type, timeMs: sqlToMs(e.event_time) });
  }

  const dates = eachDate(from, to);
  const now = nowSql();
  const rows: unknown[][] = [];
  for (const emp of employees) {
    const empEvents = evByEmp.get(emp.id) || [];
    for (const date of dates) {
      if (date < emp.hire_date || (emp.termination_date && date > emp.termination_date)) continue;
      const sa = shiftMap.get(`${emp.id}|${date}`);
      const shift: ShiftDef | null = sa
        ? { startTime: sa.start_time, endTime: sa.end_time, breakMinutes: sa.break_minutes, graceMinutes: sa.grace_minutes }
        : null;
      let winStart: number;
      let winEnd: number;
      if (shift) {
        const w = shiftWindow(date, shift, tz);
        winStart = w.startMs - 4 * HOUR;
        winEnd = w.endMs + 6 * HOUR;
      } else {
        winStart = localToUtcMs(date, '00:00', tz);
        winEnd = localToUtcMs(addDays(date, 1), '00:00', tz);
      }
      const dayEvents = empEvents.filter((e) => e.timeMs >= winStart && e.timeMs < winEnd);
      const onLeave = leaves.some((l) => l.employee_id === emp.id && l.start_date <= date && l.end_date >= date);
      const r = computeDay({ workDate: date, tz, shift, events: dayEvents, onLeave, isHoliday: holidays.has(date), rules });
      rows.push([orgId, emp.id, date, sa ? sa.id : null, r.firstInMs === null ? null : msToSql(r.firstInMs), r.lastOutMs === null ? null : msToSql(r.lastOutMs),
        r.scheduledMinutes, r.workedMinutes, r.breakMinutes, r.lateMinutes, r.earlyLeaveMinutes, r.overtimeMinutes, r.status,
        r.flags.join(',').slice(0, 255) || null, now]);
    }
  }
  // Multi-row upserts in one transaction: one round trip and one commit per 500 rows.
  await withTransaction(async (conn) => {
    for (let k = 0; k < rows.length; k += 500) {
      const chunk = rows.slice(k, k + 500);
      await execute(
        `INSERT INTO attendance_records (organization_id, employee_id, work_date, shift_assignment_id, first_in, last_out, scheduled_minutes,
           worked_minutes, break_minutes, late_minutes, early_leave_minutes, overtime_minutes, status, flags, computed_at)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
         ON DUPLICATE KEY UPDATE shift_assignment_id = VALUES(shift_assignment_id), first_in = VALUES(first_in), last_out = VALUES(last_out),
           scheduled_minutes = VALUES(scheduled_minutes), worked_minutes = VALUES(worked_minutes), break_minutes = VALUES(break_minutes),
           late_minutes = VALUES(late_minutes), early_leave_minutes = VALUES(early_leave_minutes), overtime_minutes = VALUES(overtime_minutes),
           status = VALUES(status), flags = VALUES(flags), computed_at = VALUES(computed_at)`,
        chunk.flat(),
        conn,
      );
    }
  });
  return { days: dates.length, records: rows.length };
}
