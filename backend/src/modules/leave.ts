import { Router } from 'express';
import { PoolConnection } from 'mysql2/promise';
import { ah, input, badRequest, notFound, conflict, forbidden } from '../core/http';
import { requirePerm, orgOf, can, deptFilterSql, assertEmployeeInScope, assertActOnEmployee } from '../core/auth';
import { orgCrud, camelRows, toCamel } from '../core/crud';
import { audit, recordWorkflowAction } from '../core/audit';
import { notify, usersWithPermission } from '../core/realtime';
import { query, queryOne, execute, nowSql, withTransaction, Db, getPool } from '../db/pool';
import { eachDate, weekday } from '../domain/time';
import { Dec } from '../domain/decimal';
import { getSettings } from './settings';
import { processAttendance } from './attendanceService';

export const leaveRouter = Router();
const CATEGORIES = ['ANNUAL', 'SICK', 'CASUAL', 'EMERGENCY', 'MATERNITY', 'PARENTAL', 'UNPAID', 'OTHER'] as const;

// Employees read leave types for self-service, so this GET comes before the generic CRUD.
leaveRouter.get(
  '/leave/types',
  requirePerm('leave.read', 'self.service'),
  ah(async (req, res) => {
    res.json({ data: camelRows(await query("SELECT * FROM leave_types WHERE organization_id = ? AND status = 'ACTIVE' ORDER BY name", [orgOf(req)])) });
  }),
);

orgCrud(leaveRouter, {
  path: '/leave/types', table: 'leave_types', entity: 'leave_type', readPerm: 'leave.read', writePerm: 'leave.configure',
  hasUpdatedAt: false, hasStatus: true, defaults: { status: 'ACTIVE' }, search: ['code', 'name'],
  fields: [
    { col: 'code', key: 'code', type: 'str', required: true, max: 32 },
    { col: 'name', key: 'name', type: 'str', required: true, max: 191 },
    { col: 'category', key: 'category', type: 'enum', required: true, values: CATEGORIES },
    { col: 'paid', key: 'paid', type: 'bool', default: 1 },
    { col: 'annual_entitlement', key: 'annualEntitlement', type: 'decimal', required: true },
    { col: 'requires_approval', key: 'requiresApproval', type: 'bool', default: 1 },
  ],
});

/** Working days in a range: weekends and holidays excluded unless configured otherwise. */
export async function countLeaveDays(orgId: number, start: string, end: string, halfDay: boolean, db: Db = getPool()): Promise<string> {
  const settings = await getSettings(orgId);
  const countWeekends = settings['leave.count_weekends'] === 'true';
  const holidays = new Set((await query<any>('SELECT holiday_date FROM holidays WHERE organization_id = ? AND holiday_date BETWEEN ? AND ?',
    [orgId, start, end], db)).map((h) => h.holiday_date));
  let days = 0;
  for (const d of eachDate(start, end)) {
    const wd = weekday(d);
    if (!countWeekends && (wd === 0 || wd === 6)) continue;
    if (holidays.has(d)) continue;
    days++;
  }
  if (halfDay) {
    if (start !== end) throw badRequest('A half-day request must start and end on the same date');
    return days ? '0.50' : '0.00';
  }
  return Dec.of(days).toFixed(2);
}

/** Gets or creates the balance row for a year (FR-LEV-008). New hires get a prorated entitlement. */
export async function ensureBalance(db: Db, employee: any, type: any, year: number): Promise<any> {
  let bal = await queryOne<any>('SELECT * FROM leave_balances WHERE employee_id = ? AND leave_type_id = ? AND year = ? FOR UPDATE',
    [employee.id, type.id, year], db);
  if (bal) return bal;
  let entitled = Dec.of(type.annual_entitlement);
  const hireYear = Number(String(employee.hire_date).slice(0, 4));
  if (hireYear === year) {
    const monthsLeft = 12 - Number(String(employee.hire_date).slice(5, 7)) + 1;
    // Round prorated entitlement to the nearest half day.
    entitled = entitled.mul(monthsLeft).div(12).mul(2).cents();
    entitled = Dec.of(Math.round(entitled.toNumber())).div(2);
  } else if (hireYear > year) {
    entitled = Dec.zero();
  }
  await execute(
    `INSERT INTO leave_balances (employee_id, leave_type_id, year, entitled, carried_over, used, pending, updated_at)
     VALUES (?, ?, ?, ?, 0, 0, 0, ?) ON DUPLICATE KEY UPDATE updated_at = updated_at`,
    [employee.id, type.id, year, entitled.toFixed(2), nowSql()],
    db,
  );
  bal = await queryOne<any>('SELECT * FROM leave_balances WHERE employee_id = ? AND leave_type_id = ? AND year = ? FOR UPDATE',
    [employee.id, type.id, year], db);
  return bal;
}

const tracksBalance = (type: any) => type.category !== 'UNPAID' && Number(type.annual_entitlement) > 0;

leaveRouter.get(
  '/leave/balances/:employeeId',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const emp = await assertActOnEmployee(req, orgId, Number(req.params.employeeId), 'leave.read');
    const year = Number(req.query.year) || new Date().getUTCFullYear();
    const types = await query<any>("SELECT * FROM leave_types WHERE organization_id = ? AND status = 'ACTIVE' ORDER BY name", [orgId]);
    const out = await withTransaction(async (conn) => {
      const rows: any[] = [];
      for (const t of types) {
        if (!tracksBalance(t)) {
          rows.push({ leaveTypeId: t.id, code: t.code, name: t.name, category: t.category, tracked: false });
          continue;
        }
        const b = await ensureBalance(conn, emp, t, year);
        const available = Dec.of(b.entitled).add(b.carried_over).sub(b.used).sub(b.pending);
        rows.push({ leaveTypeId: t.id, code: t.code, name: t.name, category: t.category, tracked: true, year,
          entitled: b.entitled, carriedOver: b.carried_over, used: b.used, pending: b.pending, available: available.toFixed(2) });
      }
      return rows;
    });
    res.json({ employeeId: emp.id, year, data: out });
  }),
);

// ------------------------------------------------------------ requests (FR-LEV-009..013)
leaveRouter.post(
  '/leave/requests',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const employeeId = i.int('employeeId');
    const emp = await assertActOnEmployee(req, orgId, employeeId, 'leave.request');
    if (emp.status !== 'ACTIVE' && emp.status !== 'ON_LEAVE') throw conflict('Employee is not active');
    const type = await queryOne<any>("SELECT * FROM leave_types WHERE id = ? AND organization_id = ? AND status = 'ACTIVE'", [i.int('leaveTypeId'), orgId]);
    if (!type) throw notFound('Leave type');
    const start = i.date('startDate');
    const end = i.date('endDate');
    if (end < start) throw badRequest('endDate must be on or after startDate');
    if (start.slice(0, 4) !== end.slice(0, 4)) throw badRequest('Split leave that crosses a year boundary into two requests');
    if (start < emp.hire_date) throw badRequest('Leave cannot start before the hire date');
    const halfDay = i.bool('halfDay', false);
    const reason = i.optStr('reason', { max: 500 }) || null;

    const created = await withTransaction(async (conn: PoolConnection) => {
      // Lock the employee row so two concurrent requests cannot both pass the balance check.
      await queryOne('SELECT id FROM employees WHERE id = ? FOR UPDATE', [emp.id], conn);
      const days = await countLeaveDays(orgId, start, end, halfDay, conn);
      if (Dec.of(days).isZero()) throw badRequest('The selected dates contain no working days');
      const overlap = await queryOne<any>(
        "SELECT id FROM leave_requests WHERE employee_id = ? AND status IN ('PENDING','APPROVED') AND start_date <= ? AND end_date >= ? LIMIT 1",
        [emp.id, end, start], conn);
      if (overlap) throw conflict('Overlaps an existing leave request');
      if (tracksBalance(type)) {
        const b = await ensureBalance(conn, emp, type, Number(start.slice(0, 4)));
        const available = Dec.of(b.entitled).add(b.carried_over).sub(b.used).sub(b.pending);
        if (Dec.of(days).gt(available)) throw conflict(`Insufficient balance: ${available.toFixed(2)} day(s) available, ${days} requested`);
      }
      const autoApprove = !type.requires_approval;
      const r = await execute(
        `INSERT INTO leave_requests (organization_id, employee_id, leave_type_id, start_date, end_date, days, reason, status, requested_by,
           decided_by, decided_at, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [orgId, emp.id, type.id, start, end, days, reason, autoApprove ? 'APPROVED' : 'PENDING', req.auth!.userId,
          autoApprove ? req.auth!.userId : null, autoApprove ? nowSql() : null, nowSql()],
        conn,
      );
      if (tracksBalance(type)) {
        await execute(`UPDATE leave_balances SET ${autoApprove ? 'used = used + ?' : 'pending = pending + ?'}, updated_at = ?
          WHERE employee_id = ? AND leave_type_id = ? AND year = ?`, [days, nowSql(), emp.id, type.id, Number(start.slice(0, 4))], conn);
      }
      await audit(req, { action: 'LEAVE_REQUEST', entityType: 'leave_request', entityId: r.insertId, organizationId: orgId,
        after: { employeeId: emp.id, type: type.code, start, end, days, autoApprove } }, conn);
      return { id: r.insertId, autoApprove };
    });
    if (!created.autoApprove) {
      const approvers = await usersWithPermission(orgId, 'leave.approve', emp.department_id);
      await notify(approvers.filter((u) => u !== req.auth!.userId), { organizationId: orgId, category: 'APPROVAL', title: 'Leave request to review',
        body: `${emp.first_name} ${emp.last_name}: ${type.name} ${start} to ${end}`, link: '/leave' });
    }
    res.status(201).json(toCamel((await queryOne('SELECT * FROM leave_requests WHERE id = ?', [created.id]))!));
  }),
);

leaveRouter.get(
  '/leave/requests',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    let where = 'WHERE lr.organization_id = ?';
    const params: any[] = [orgId];
    if (can(req, 'leave.read')) {
      const scope = deptFilterSql(req.auth!, orgId);
      where += scope.sql;
      params.push(...scope.params);
      if (req.query.employeeId) { where += ' AND lr.employee_id = ?'; params.push(Number(req.query.employeeId)); }
    } else if (can(req, 'self.service') && req.auth!.employeeId) {
      where += ' AND lr.employee_id = ?';
      params.push(req.auth!.employeeId);
    } else {
      throw forbidden();
    }
    if (req.query.status) { where += ' AND lr.status = ?'; params.push(String(req.query.status)); }
    if (req.query.from) { where += ' AND lr.end_date >= ?'; params.push(String(req.query.from)); }
    if (req.query.to) { where += ' AND lr.start_date <= ?'; params.push(String(req.query.to)); }
    const rows = await query(
      `SELECT lr.*, lt.code AS leave_type_code, lt.name AS leave_type_name, e.employee_no, e.first_name, e.last_name, d.name AS department_name
         FROM leave_requests lr JOIN leave_types lt ON lt.id = lr.leave_type_id JOIN employees e ON e.id = lr.employee_id
         LEFT JOIN departments d ON d.id = e.department_id ${where} ORDER BY lr.start_date DESC LIMIT 1000`,
      params,
    );
    res.json({ data: camelRows(rows) });
  }),
);

/** Approve or reject (FR-LEV-010/011). Body: { decision: APPROVED|REJECTED, comment } */
leaveRouter.post(
  '/leave/:id/approve',
  requirePerm('leave.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const decision = i.optOneOf('decision', ['APPROVED', 'REJECTED'] as const) || 'APPROVED';
    const comment = i.optStr('comment', { max: 500 }) || null;
    const lr = await queryOne<any>('SELECT * FROM leave_requests WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!lr) throw notFound('Leave request');
    await assertEmployeeInScope(req, orgId, lr.employee_id);
    if (lr.status !== 'PENDING') throw conflict(`Request is already ${lr.status.toLowerCase()}`);
    if (lr.requested_by === req.auth!.userId || req.auth!.employeeId === lr.employee_id) throw forbidden('You cannot decide your own leave request');
    const type = (await queryOne<any>('SELECT * FROM leave_types WHERE id = ?', [lr.leave_type_id]))!;
    await withTransaction(async (conn) => {
      const r = await execute(
        "UPDATE leave_requests SET status = ?, decided_by = ?, decided_at = ?, decision_comment = ?, version = version + 1 WHERE id = ? AND status = 'PENDING'",
        [decision, req.auth!.userId, nowSql(), comment, lr.id], conn);
      if (!r.affectedRows) throw conflict('Request was already decided');
      if (tracksBalance(type)) {
        await execute(
          `UPDATE leave_balances SET pending = GREATEST(pending - ?, 0)${decision === 'APPROVED' ? ', used = used + ?' : ''}, updated_at = ?
            WHERE employee_id = ? AND leave_type_id = ? AND year = ?`,
          decision === 'APPROVED'
            ? [lr.days, lr.days, nowSql(), lr.employee_id, lr.leave_type_id, Number(lr.start_date.slice(0, 4))]
            : [lr.days, nowSql(), lr.employee_id, lr.leave_type_id, Number(lr.start_date.slice(0, 4))],
          conn);
      }
      await recordWorkflowAction(conn, { organizationId: orgId, entityType: 'leave_request', entityId: lr.id, requesterId: lr.requested_by,
        approverId: req.auth!.userId, decision, comments: comment, recordVersion: lr.version + 1, workflowStatus: decision });
      await audit(req, { action: `LEAVE_${decision}`, entityType: 'leave_request', entityId: lr.id, organizationId: orgId,
        before: { status: 'PENDING' }, after: { status: decision, comment } }, conn);
    });
    // Approved leave in the past changes attendance outcomes (FR-LEV-014).
    const today = new Date().toISOString().slice(0, 10);
    if (decision === 'APPROVED' && lr.start_date <= today) {
      await processAttendance(orgId, lr.start_date, lr.end_date < today ? lr.end_date : today, [lr.employee_id]);
    }
    const requester = await queryOne<any>('SELECT id FROM users WHERE employee_id = ?', [lr.employee_id]);
    await notify([lr.requested_by, requester ? requester.id : 0], { organizationId: orgId, category: 'APPROVAL',
      title: `Leave ${decision.toLowerCase()}`, body: `${lr.start_date} to ${lr.end_date}${comment ? `: ${comment}` : ''}`, link: '/self-service' });
    res.json(toCamel((await queryOne('SELECT * FROM leave_requests WHERE id = ?', [lr.id]))!));
  }),
);

leaveRouter.post(
  '/leave/requests/:id/cancel',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const lr = await queryOne<any>('SELECT * FROM leave_requests WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!lr) throw notFound('Leave request');
    await assertActOnEmployee(req, orgId, lr.employee_id, 'leave.approve');
    const today = new Date().toISOString().slice(0, 10);
    if (!(lr.status === 'PENDING' || (lr.status === 'APPROVED' && lr.start_date > today))) {
      throw conflict('Only pending requests or approved leave that has not started can be cancelled');
    }
    const type = (await queryOne<any>('SELECT * FROM leave_types WHERE id = ?', [lr.leave_type_id]))!;
    await withTransaction(async (conn) => {
      const r = await execute("UPDATE leave_requests SET status = 'CANCELLED', version = version + 1 WHERE id = ? AND status = ?", [lr.id, lr.status], conn);
      if (!r.affectedRows) throw conflict('Request changed; reload and try again');
      if (tracksBalance(type)) {
        const col = lr.status === 'PENDING' ? 'pending' : 'used';
        await execute(`UPDATE leave_balances SET ${col} = GREATEST(${col} - ?, 0), updated_at = ? WHERE employee_id = ? AND leave_type_id = ? AND year = ?`,
          [lr.days, nowSql(), lr.employee_id, lr.leave_type_id, Number(lr.start_date.slice(0, 4))], conn);
      }
      await audit(req, { action: 'LEAVE_CANCEL', entityType: 'leave_request', entityId: lr.id, organizationId: orgId, before: { status: lr.status } }, conn);
    });
    res.json({ ok: true });
  }),
);
