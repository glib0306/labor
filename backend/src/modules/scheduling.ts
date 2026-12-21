import { Router } from 'express';
import { ah, input, badRequest, notFound, conflict, forbidden } from '../core/http';
import { requirePerm, orgOf, can, deptFilterSql, assertEmployeeInScope, assertActOnEmployee } from '../core/auth';
import { orgCrud, camelRows, toCamel } from '../core/crud';
import { audit, recordWorkflowAction } from '../core/audit';
import { notify, usersWithPermission } from '../core/realtime';
import { query, queryOne, execute, nowSql, withTransaction } from '../db/pool';
import { eachDate, weekday, addDays } from '../domain/time';
import { shiftWindow } from '../domain/attendanceCalc';

export const schedulingRouter = Router();
const MIN_REST_HOURS = 8;

// ------------------------------------------------------------ shift templates (FR-SCH-001..005)
orgCrud(schedulingRouter, {
  path: '/shifts', table: 'shift_templates', entity: 'shift_template', readPerm: 'schedule.read', writePerm: 'schedule.manage',
  search: ['code', 'name'], hasStatus: true, defaults: { status: 'ACTIVE' },
  fields: [
    { col: 'code', key: 'code', type: 'str', required: true, max: 32 },
    { col: 'name', key: 'name', type: 'str', required: true, max: 191 },
    { col: 'shift_type', key: 'shiftType', type: 'enum', required: true, values: ['DAY', 'NIGHT', 'ROTATING', 'FLEXIBLE'] },
    { col: 'start_time', key: 'startTime', type: 'time', required: true },
    { col: 'end_time', key: 'endTime', type: 'time', required: true },
    { col: 'break_minutes', key: 'breakMinutes', type: 'int' },
    { col: 'grace_minutes', key: 'graceMinutes', type: 'int' },
    { col: 'required_skill', key: 'requiredSkill', type: 'str', max: 64 },
  ],
});

interface Planned {
  employeeId: number;
  date: string;
}

/**
 * Validates assignments before they are written (FR-SCH-011/012): one shift per day,
 * no approved leave that day, required skill held, minimum rest between shifts.
 */
async function checkAssignments(orgId: number, tz: string, template: any, planned: Planned[], replace: boolean) {
  const issues: { employeeId: number; date: string; reason: string }[] = [];
  if (!planned.length) return issues;
  const empIds = Array.from(new Set(planned.map((p) => p.employeeId)));
  const dates = planned.map((p) => p.date).sort();
  const from = addDays(dates[0], -1);
  const to = addDays(dates[dates.length - 1], 1);
  const inList = empIds.map(() => '?').join(',');
  const existing = await query<any>(
    `SELECT sa.employee_id, sa.work_date, st.start_time, st.end_time, st.break_minutes, st.grace_minutes, st.code
       FROM shift_assignments sa JOIN shift_templates st ON st.id = sa.shift_template_id
      WHERE sa.organization_id = ? AND sa.status <> 'CANCELLED' AND sa.employee_id IN (${inList}) AND sa.work_date BETWEEN ? AND ?`,
    [orgId, ...empIds, from, to],
  );
  const leaves = await query<any>(
    `SELECT employee_id, start_date, end_date FROM leave_requests WHERE organization_id = ? AND status = 'APPROVED'
       AND employee_id IN (${inList}) AND start_date <= ? AND end_date >= ?`,
    [orgId, ...empIds, to, from],
  );
  const skills = template.required_skill
    ? new Set((await query<any>(`SELECT employee_id FROM employee_skills WHERE skill_code = ? AND employee_id IN (${inList})
        AND (certified_until IS NULL OR certified_until >= UTC_DATE())`, [template.required_skill, ...empIds])).map((r) => r.employee_id))
    : null;
  const newShift = { startTime: template.start_time, endTime: template.end_time, breakMinutes: template.break_minutes, graceMinutes: template.grace_minutes };
  const plannedSet = new Set(planned.map((p) => `${p.employeeId}|${p.date}`));

  for (const p of planned) {
    const same = existing.find((e) => e.employee_id === p.employeeId && e.work_date === p.date);
    if (same && !replace) issues.push({ ...p, reason: `Already assigned to ${same.code}` });
    if (leaves.some((l) => l.employee_id === p.employeeId && l.start_date <= p.date && l.end_date >= p.date)) {
      issues.push({ ...p, reason: 'On approved leave' });
    }
    if (skills && !skills.has(p.employeeId)) issues.push({ ...p, reason: `Missing required skill ${template.required_skill}` });
    const w = shiftWindow(p.date, newShift, tz);
    for (const [neighborDate, isBefore] of [[addDays(p.date, -1), true], [addDays(p.date, 1), false]] as [string, boolean][]) {
      const n = plannedSet.has(`${p.employeeId}|${neighborDate}`)
        ? { start_time: template.start_time, end_time: template.end_time, break_minutes: 0, grace_minutes: 0 }
        : existing.find((e) => e.employee_id === p.employeeId && e.work_date === neighborDate);
      if (!n) continue;
      const nw = shiftWindow(neighborDate, { startTime: n.start_time, endTime: n.end_time, breakMinutes: 0, graceMinutes: 0 }, tz);
      const restMs = isBefore ? w.startMs - nw.endMs : nw.startMs - w.endMs;
      if (restMs < MIN_REST_HOURS * 3600000) {
        issues.push({ ...p, reason: `Less than ${MIN_REST_HOURS}h rest ${isBefore ? 'after previous' : 'before next'} shift` });
      }
    }
  }
  return issues;
}

// ------------------------------------------------------------ assignments (FR-SCH-006..016)
schedulingRouter.post(
  '/shift-assignments',
  requirePerm('schedule.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const template = await queryOne<any>("SELECT * FROM shift_templates WHERE id = ? AND organization_id = ? AND status = 'ACTIVE'", [i.int('shiftTemplateId'), orgId]);
    if (!template) throw notFound('Shift template');
    const employeeIds = i.intList('employeeIds');
    if (!employeeIds.length || employeeIds.length > 500) throw badRequest('employeeIds must list 1 to 500 employees');
    const from = i.date('from');
    const to = i.optDate('to') || from;
    if (to < from) throw badRequest('to must be on or after from');
    const days = eachDate(from, to);
    if (days.length > 62) throw badRequest('Assign at most 62 days at a time');
    const weekdays: number[] = Array.isArray(req.body.weekdays) ? req.body.weekdays.map(Number) : [0, 1, 2, 3, 4, 5, 6];
    const replace = i.bool('replace', false);
    const force = i.bool('force', false) && can(req, 'schedule.approve');
    const source = i.optOneOf('source', ['MANUAL', 'AUTO', 'AI'] as const) || 'MANUAL';

    for (const id of employeeIds) await assertEmployeeInScope(req, orgId, id);
    const org = (await queryOne<any>('SELECT timezone FROM organizations WHERE id = ?', [orgId]))!;
    const planned: Planned[] = [];
    for (const d of days) if (weekdays.includes(weekday(d))) for (const e of employeeIds) planned.push({ employeeId: e, date: d });

    const issues = await checkAssignments(orgId, org.timezone, template, planned, replace);
    if (issues.length && !force) {
      throw conflict('Some assignments conflict with existing schedules, leave, skills or rest rules', { issues });
    }
    const now = nowSql();
    await withTransaction(async (conn) => {
      for (const p of planned) {
        await execute(
          `INSERT INTO shift_assignments (organization_id, employee_id, shift_template_id, work_date, status, source, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'PLANNED', ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE shift_template_id = IF(? OR status = 'CANCELLED', VALUES(shift_template_id), shift_template_id),
             status = IF(? OR status = 'CANCELLED', 'PLANNED', status), updated_at = VALUES(updated_at)`,
          [orgId, p.employeeId, template.id, p.date, source, req.auth!.userId, now, now, replace, replace],
          conn,
        );
      }
      await audit(req, { action: 'ASSIGN', entityType: 'shift_assignment', organizationId: orgId,
        after: { templateId: template.id, employeeIds, from, to, weekdays, count: planned.length, forcedIssues: force ? issues : undefined } }, conn);
    });
    res.status(201).json({ assigned: planned.length, warnings: issues });
  }),
);

schedulingRouter.post(
  '/shift-assignments/:id/cancel',
  requirePerm('schedule.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const sa = await queryOne<any>('SELECT * FROM shift_assignments WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!sa) throw notFound('Shift assignment');
    await assertEmployeeInScope(req, orgId, sa.employee_id);
    await execute("UPDATE shift_assignments SET status = 'CANCELLED', updated_at = ? WHERE id = ?", [nowSql(), sa.id]);
    await audit(req, { action: 'CANCEL', entityType: 'shift_assignment', entityId: sa.id, organizationId: orgId, before: sa });
    res.json({ ok: true });
  }),
);

/** Supervisor approval of a planned roster (FR-SCH-015). */
schedulingRouter.post(
  '/shift-assignments/approve',
  requirePerm('schedule.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const from = i.date('from');
    const to = i.optDate('to') || from;
    const scope = deptFilterSql(req.auth!, orgId);
    const deptId = i.optInt('departmentId');
    const r = await execute(
      `UPDATE shift_assignments sa JOIN employees e ON e.id = sa.employee_id
          SET sa.status = 'APPROVED', sa.approved_by = ?, sa.updated_at = ?
        WHERE sa.organization_id = ? AND sa.status = 'PLANNED' AND sa.work_date BETWEEN ? AND ?${scope.sql}${deptId ? ' AND e.department_id = ?' : ''}`,
      [req.auth!.userId, nowSql(), orgId, from, to, ...scope.params, ...(deptId ? [deptId] : [])],
    );
    await audit(req, { action: 'APPROVE_ROSTER', entityType: 'shift_assignment', organizationId: orgId, after: { from, to, deptId, count: r.affectedRows } });
    res.json({ approved: r.affectedRows });
  }),
);

/** Roster grid: employees x dates (FR-SCH-016). */
schedulingRouter.get(
  '/rosters',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const q = input(req.query);
    const from = q.date('from');
    const to = q.optDate('to') || addDays(from, 6);
    if (eachDate(from, to).length > 62) throw badRequest('Roster range is limited to 62 days');
    let where = "WHERE e.organization_id = ? AND e.status IN ('ACTIVE','ON_LEAVE')";
    const params: any[] = [orgId];
    if (can(req, 'schedule.read')) {
      const scope = deptFilterSql(req.auth!, orgId);
      where += scope.sql;
      params.push(...scope.params);
      if (req.query.departmentId) { where += ' AND e.department_id = ?'; params.push(Number(req.query.departmentId)); }
    } else if (can(req, 'self.service') && req.auth!.employeeId) {
      where += ' AND e.id = ?';
      params.push(req.auth!.employeeId);
    } else {
      throw forbidden();
    }
    const employees = await query<any>(
      `SELECT e.id, e.employee_no, e.first_name, e.last_name, e.department_id, d.name AS department_name
         FROM employees e LEFT JOIN departments d ON d.id = e.department_id ${where} ORDER BY d.name, e.last_name LIMIT 1000`,
      params,
    );
    const ids = employees.map((e) => e.id);
    const assignments = ids.length
      ? await query<any>(
          `SELECT sa.id, sa.employee_id, sa.work_date, sa.status, sa.source, st.code, st.name, st.start_time, st.end_time, st.shift_type
             FROM shift_assignments sa JOIN shift_templates st ON st.id = sa.shift_template_id
            WHERE sa.organization_id = ? AND sa.status <> 'CANCELLED' AND sa.work_date BETWEEN ? AND ? AND sa.employee_id IN (${ids.map(() => '?').join(',')})`,
          [orgId, from, to, ...ids],
        )
      : [];
    const leaves = ids.length
      ? await query<any>(
          `SELECT lr.employee_id, lr.start_date, lr.end_date, lt.code FROM leave_requests lr JOIN leave_types lt ON lt.id = lr.leave_type_id
            WHERE lr.organization_id = ? AND lr.status = 'APPROVED' AND lr.start_date <= ? AND lr.end_date >= ?
              AND lr.employee_id IN (${ids.map(() => '?').join(',')})`,
          [orgId, to, from, ...ids],
        )
      : [];
    res.json({
      from, to, dates: eachDate(from, to),
      employees: camelRows(employees),
      assignments: camelRows(assignments),
      leaves: camelRows(leaves),
    });
  }),
);

/** Staffing per department and day against minimum staffing (FR-SCH-013). */
schedulingRouter.get(
  '/rosters/staffing-check',
  requirePerm('schedule.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const q = input(req.query);
    const from = q.date('from');
    const to = q.optDate('to') || addDays(from, 6);
    const rows = await query<any>(
      `SELECT d.id AS department_id, d.name, d.min_daily_staff, sa.work_date, COUNT(sa.id) AS assigned
         FROM departments d
         LEFT JOIN employees e ON e.department_id = d.id
         LEFT JOIN shift_assignments sa ON sa.employee_id = e.id AND sa.status <> 'CANCELLED' AND sa.work_date BETWEEN ? AND ?
        WHERE d.organization_id = ? AND d.min_daily_staff > 0
        GROUP BY d.id, d.name, d.min_daily_staff, sa.work_date`,
      [from, to, orgId],
    );
    const out: any[] = [];
    const depts = new Map<number, any>();
    for (const r of rows) depts.set(r.department_id, { id: r.department_id, name: r.name, min: r.min_daily_staff });
    for (const d of depts.values()) {
      for (const date of eachDate(from, to)) {
        const row = rows.find((r) => r.department_id === d.id && r.work_date === date);
        const assigned = row ? Number(row.assigned) : 0;
        if (assigned < d.min) out.push({ departmentId: d.id, department: d.name, date, assigned, required: d.min, shortfall: d.min - assigned });
      }
    }
    res.json({ data: out });
  }),
);

// ------------------------------------------------------------ overtime requests (FR-SCH-010)
schedulingRouter.post(
  '/overtime-requests',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const employeeId = i.int('employeeId');
    const emp = await assertActOnEmployee(req, orgId, employeeId, 'overtime.request');
    const r = await execute(
      `INSERT INTO overtime_requests (organization_id, employee_id, work_date, planned_minutes, reason, status, requested_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
      [orgId, employeeId, i.date('workDate'), i.int('plannedMinutes', { min: 15, max: 960 }), i.optStr('reason', { max: 500 }) || null, req.auth!.userId, nowSql()],
    );
    await audit(req, { action: 'OVERTIME_REQUEST', entityType: 'overtime_request', entityId: r.insertId, organizationId: orgId, after: req.body });
    const approvers = await usersWithPermission(orgId, 'overtime.approve', emp.department_id);
    await notify(approvers.filter((u) => u !== req.auth!.userId), { organizationId: orgId, category: 'APPROVAL', title: 'Overtime request to review',
      body: `${emp.first_name} ${emp.last_name}`, link: '/scheduling?tab=overtime' });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM overtime_requests WHERE id = ?', [r.insertId]))!));
  }),
);

schedulingRouter.get(
  '/overtime-requests',
  requirePerm('schedule.read', 'overtime.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId);
    const params: any[] = [orgId, ...scope.params];
    let extra = '';
    if (req.query.status) { extra = ' AND o.status = ?'; params.push(String(req.query.status)); }
    const rows = await query(
      `SELECT o.*, e.employee_no, e.first_name, e.last_name FROM overtime_requests o JOIN employees e ON e.id = o.employee_id
        WHERE o.organization_id = ?${scope.sql}${extra} ORDER BY o.work_date DESC LIMIT 500`,
      params,
    );
    res.json({ data: camelRows(rows) });
  }),
);

schedulingRouter.post(
  '/overtime-requests/:id/decide',
  requirePerm('overtime.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const decision = i.oneOf('decision', ['APPROVED', 'REJECTED'] as const);
    const comment = i.optStr('comment', { max: 500 }) || null;
    const o = await queryOne<any>('SELECT * FROM overtime_requests WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!o) throw notFound('Overtime request');
    await assertEmployeeInScope(req, orgId, o.employee_id);
    if (o.status !== 'PENDING') throw conflict('Request was already decided');
    if (o.requested_by === req.auth!.userId) throw forbidden('You cannot approve your own request');
    await withTransaction(async (conn) => {
      const r = await execute("UPDATE overtime_requests SET status = ?, decided_by = ?, decided_at = ?, version = version + 1 WHERE id = ? AND status = 'PENDING'",
        [decision, req.auth!.userId, nowSql(), o.id], conn);
      if (!r.affectedRows) throw conflict('Request was already decided');
      await recordWorkflowAction(conn, { organizationId: orgId, entityType: 'overtime_request', entityId: o.id, requesterId: o.requested_by,
        approverId: req.auth!.userId, decision, comments: comment, recordVersion: o.version + 1, workflowStatus: decision });
      await audit(req, { action: `OVERTIME_${decision}`, entityType: 'overtime_request', entityId: o.id, organizationId: orgId, after: { decision, comment } }, conn);
    });
    await notify([o.requested_by], { organizationId: orgId, category: 'SCHEDULE', title: `Overtime request ${decision.toLowerCase()}`, body: `${o.work_date}` });
    res.json(toCamel((await queryOne('SELECT * FROM overtime_requests WHERE id = ?', [o.id]))!));
  }),
);
