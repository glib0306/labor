import { Router, Request } from 'express';
import { PoolConnection } from 'mysql2/promise';
import { ah, input, badRequest, notFound, conflict, forbidden } from '../core/http';
import { requirePerm, orgOf, can, deptScope, assertEmployeeInScope } from '../core/auth';
import { camelRows, toCamel } from '../core/crud';
import { audit } from '../core/audit';
import { notify, usersWithPermission } from '../core/realtime';
import { query, queryOne, execute, nowSql, withTransaction, Db, getPool } from '../db/pool';
import { TASK_STATUSES, TaskStatus, canMoveTask, hourlyCost, targetRate, productivityMetrics, progressFromOutput, workLogProblem } from '../domain/productivity';
import { addDays } from '../domain/time';

export const productivityRouter = Router();
const today = () => new Date().toISOString().slice(0, 10);
const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
const PROJECT_STATUSES = ['PLANNED', 'ACTIVE', 'ON_HOLD', 'COMPLETED', 'CANCELLED'] as const;

// ------------------------------------------------------------ helpers

/** Department restriction: department-limited users see work in their departments only. */
function deptSql(req: Request, orgId: number, alias: string): { sql: string; params: any[] } {
  const depts = deptScope(req.auth!, orgId);
  if (depts === null) return { sql: '', params: [] };
  if (!depts.length) return { sql: ' AND 1 = 0', params: [] };
  return { sql: ` AND ${alias}.department_id IN (${depts.map(() => '?').join(',')})`, params: depts };
}

function assertDept(req: Request, orgId: number, departmentId: number) {
  const depts = deptScope(req.auth!, orgId);
  if (depts !== null && !depts.includes(departmentId)) throw forbidden('Department is outside your scope');
}

async function checkDept(orgId: number, departmentId: number, db: Db = getPool()) {
  if (!(await queryOne('SELECT id FROM departments WHERE id = ? AND organization_id = ?', [departmentId, orgId], db))) {
    throw badRequest('departmentId does not exist in this organization');
  }
}

const n = (v: unknown) => Number(v || 0);

/**
 * Labor cost of one work-log row (FR-PRO-012). Employees: hours x the hourly cost of the
 * contract in force on the day. Contractor workers: the agreement rate on its basis.
 */
function rowCost(r: any): number | null {
  const hours = n(r.minutes) / 60;
  if (r.employee_id) {
    if (!r.contract) return null;
    const [pay_basis, base_rate, hours_per_week] = String(r.contract).split('|');
    const h = hourlyCost({ pay_basis, base_rate, hours_per_week });
    return h === null ? null : h * hours;
  }
  if (r.agreement_basis) {
    const rate = n(r.agreement_rate);
    if (r.agreement_basis === 'HOURLY') return rate * hours;
    if (r.agreement_basis === 'DAILY') return rate * Math.min(1, hours / 8);
    if (r.agreement_basis === 'UNIT') return rate * Math.max(0, n(r.quantity) - n(r.rejected_quantity));
  }
  return null;
}

/** SELECT list for work-log rows with everything the metrics need. */
const LOG_SELECT = `tp.*, t.title AS task_title, t.department_id, t.work_order_id, t.project_id, wo.wo_no, wo.title AS wo_title, wo.unit,
  wo.target_quantity AS wo_target_quantity, wo.standard_hours AS wo_standard_hours, d.name AS department_name,
  e.employee_no, e.first_name, e.last_name, w.worker_no, w.first_name AS worker_first_name, w.last_name AS worker_last_name, c.name AS contractor_name,
  (SELECT CONCAT(ec.pay_basis, '|', ec.base_rate, '|', ec.hours_per_week) FROM employee_contracts ec
     WHERE ec.employee_id = tp.employee_id AND ec.start_date <= tp.work_date AND (ec.end_date IS NULL OR ec.end_date >= tp.work_date)
     ORDER BY ec.start_date DESC LIMIT 1) AS contract,
  (SELECT ag.rate_basis FROM contractor_agreements ag WHERE ag.contractor_id = w.contractor_id AND ag.status = 'ACTIVE'
     AND ag.start_date <= tp.work_date AND ag.end_date >= tp.work_date ORDER BY ag.start_date DESC LIMIT 1) AS agreement_basis,
  (SELECT ag.rate FROM contractor_agreements ag WHERE ag.contractor_id = w.contractor_id AND ag.status = 'ACTIVE'
     AND ag.start_date <= tp.work_date AND ag.end_date >= tp.work_date ORDER BY ag.start_date DESC LIMIT 1) AS agreement_rate`;
const LOG_FROM = `FROM task_progress tp JOIN tasks t ON t.id = tp.task_id LEFT JOIN work_orders wo ON wo.id = t.work_order_id
  JOIN departments d ON d.id = t.department_id LEFT JOIN employees e ON e.id = tp.employee_id
  LEFT JOIN contractor_workers w ON w.id = tp.contractor_worker_id LEFT JOIN contractors c ON c.id = w.contractor_id`;

const personName = (r: any) => (r.employee_id ? `${r.first_name} ${r.last_name} (${r.employee_no})` : r.contractor_worker_id
  ? `${r.worker_first_name} ${r.worker_last_name} (${r.contractor_name})` : '');

/**
 * Aggregates work-log rows into metrics. Efficiency uses earned hours: good output
 * divided by each work order's target rate, over the hours spent on rated work.
 */
function aggregate(rows: any[], showCost: boolean) {
  let minutes = 0; let quantity = 0; let rejected = 0; let cost = 0; let costKnown = true;
  let earned = 0; let ratedMinutes = 0;
  for (const r of rows) {
    minutes += n(r.minutes); quantity += n(r.quantity); rejected += n(r.rejected_quantity);
    const c = rowCost(r);
    if (c === null) costKnown = false; else cost += c;
    const rate = targetRate(r.wo_target_quantity, r.wo_standard_hours);
    if (rate) { earned += Math.max(0, n(r.quantity) - n(r.rejected_quantity)) / rate; ratedMinutes += n(r.minutes); }
  }
  const m = productivityMetrics({ minutes, quantity, rejected, cost: showCost && rows.length && costKnown ? cost : null });
  return {
    ...m,
    entries: rows.length,
    efficiencyPct: ratedMinutes > 0 ? Math.round((earned / (ratedMinutes / 60)) * 10000) / 100 : null,
    earnedHours: Math.round(earned * 100) / 100,
  };
}

async function loadTask(req: Request, orgId: number, id: number, db: Db = getPool(), lock = false): Promise<any> {
  const t = await queryOne<any>(`SELECT * FROM tasks WHERE id = ? AND organization_id = ?${lock ? ' FOR UPDATE' : ''}`, [id, orgId], db);
  if (!t) throw notFound('Task');
  if (!(await isAssignee(req, t.id, db))) assertDept(req, orgId, t.department_id);
  return t;
}

async function isAssignee(req: Request, taskId: number, db: Db = getPool()): Promise<boolean> {
  if (!req.auth!.employeeId) return false;
  return !!(await queryOne('SELECT id FROM task_assignments WHERE task_id = ? AND employee_id = ?', [taskId, req.auth!.employeeId], db));
}

/** Adds employees and contractor workers to a task; skips people already on it. */
async function assign(conn: PoolConnection, req: Request, orgId: number, task: any, employeeIds: number[], workerIds: number[]) {
  const added: { employees: number[]; workers: number[] } = { employees: [], workers: [] };
  for (const id of employeeIds) {
    const emp = await assertEmployeeInScope(req, orgId, id);
    if (emp.status !== 'ACTIVE') throw conflict(`${emp.first_name} ${emp.last_name} is not active`);
    if (await queryOne('SELECT id FROM task_assignments WHERE task_id = ? AND employee_id = ?', [task.id, id], conn)) continue;
    await execute('INSERT INTO task_assignments (task_id, employee_id, assigned_by, assigned_at) VALUES (?, ?, ?, ?)', [task.id, id, req.auth!.userId, nowSql()], conn);
    added.employees.push(id);
  }
  for (const id of workerIds) {
    const w = await queryOne<any>(`SELECT w.*, c.status AS contractor_status FROM contractor_workers w JOIN contractors c ON c.id = w.contractor_id
                                    WHERE w.id = ? AND w.organization_id = ?`, [id, orgId], conn);
    if (!w) throw badRequest(`Contractor worker ${id} does not exist`);
    if (w.status !== 'ACTIVE' || w.contractor_status !== 'ACTIVE') throw conflict(`${w.first_name} ${w.last_name} or their contractor is not active`);
    const ag = await queryOne(`SELECT id FROM contractor_agreements WHERE contractor_id = ? AND status = 'ACTIVE' AND start_date <= ? AND end_date >= ? LIMIT 1`,
      [w.contractor_id, today(), today()], conn);
    if (!ag) throw conflict(`${w.first_name} ${w.last_name}'s contractor has no active agreement`);
    if (await queryOne('SELECT id FROM task_assignments WHERE task_id = ? AND contractor_worker_id = ?', [task.id, id], conn)) continue;
    await execute('INSERT INTO task_assignments (task_id, contractor_worker_id, assigned_by, assigned_at) VALUES (?, ?, ?, ?)', [task.id, id, req.auth!.userId, nowSql()], conn);
    added.workers.push(id);
  }
  if (added.employees.length || added.workers.length) {
    await audit(req, { action: 'TASK_ASSIGNED', entityType: 'task', entityId: task.id, organizationId: orgId, after: added }, conn);
  }
  return added;
}

async function notifyAssigned(orgId: number, task: any, employeeIds: number[]) {
  if (!employeeIds.length) return;
  const users = await query<any>(`SELECT id FROM users WHERE employee_id IN (${employeeIds.map(() => '?').join(',')})`, employeeIds);
  await notify(users.map((u) => u.id), { organizationId: orgId, category: 'TASK', title: 'Task assigned to you',
    body: `${task.title}${task.due_date ? `, due ${task.due_date}` : ''}`, link: '/self-service' });
}

// ------------------------------------------------------------ projects (FR-PRO-001)
productivityRouter.get(
  '/projects',
  requirePerm('productivity.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [orgId];
    let where = 'WHERE p.organization_id = ?';
    const depts = deptScope(req.auth!, orgId);
    if (depts !== null) {
      where += ` AND (p.department_id IS NULL OR p.department_id IN (${depts.length ? depts.map(() => '?').join(',') : 'NULL'}))`;
      params.push(...depts);
    }
    if (req.query.status) { where += ' AND p.status = ?'; params.push(String(req.query.status)); }
    const rows = await query(
      `SELECT p.*, d.name AS department_name, u.display_name AS manager_name,
              (SELECT COUNT(*) FROM work_orders wo WHERE wo.project_id = p.id) AS work_orders,
              (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status IN ('TODO','IN_PROGRESS','DONE')) AS open_tasks,
              (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status = 'VERIFIED') AS verified_tasks,
              (SELECT COALESCE(SUM(tp.minutes), 0) FROM task_progress tp JOIN tasks t ON t.id = tp.task_id WHERE t.project_id = p.id AND tp.status <> 'REJECTED') AS minutes
         FROM projects p LEFT JOIN departments d ON d.id = p.department_id LEFT JOIN users u ON u.id = p.manager_user_id
         ${where} ORDER BY FIELD(p.status, 'ACTIVE', 'PLANNED', 'ON_HOLD', 'COMPLETED', 'CANCELLED'), p.code LIMIT 500`, params);
    res.json({ data: camelRows(rows).map((r: any) => ({ ...r, hours: Math.round(n(r.minutes) / 6) / 10 })) });
  }),
);

function projectValues(i: ReturnType<typeof input>, partial: boolean) {
  const v: Record<string, unknown> = {};
  const set = (col: string, val: unknown) => { if (val !== undefined) v[col] = val; };
  set('code', partial ? i.optStr('code', { max: 32 }) : i.str('code', { max: 32 }));
  set('name', partial ? i.optStr('name', { max: 191 }) : i.str('name', { max: 191 }));
  set('client', i.optStr('client', { max: 191 }));
  set('department_id', i.optInt('departmentId'));
  set('manager_user_id', i.optInt('managerUserId'));
  set('start_date', i.optDate('startDate'));
  set('end_date', i.optDate('endDate'));
  set('budget', i.optDecimal('budget', { min: 0 }));
  set('description', i.optStr('description', { max: 4000 }));
  set('status', i.optOneOf('status', PROJECT_STATUSES));
  return v;
}

async function checkProject(orgId: number, v: Record<string, unknown>, before: any = {}) {
  if (v.code === null || v.name === null) throw badRequest('code and name cannot be empty');
  if (v.department_id) await checkDept(orgId, Number(v.department_id));
  if (v.manager_user_id && !(await queryOne('SELECT id FROM users WHERE id = ?', [v.manager_user_id]))) throw badRequest('managerUserId does not exist');
  const start = v.start_date !== undefined ? v.start_date : before.start_date;
  const end = v.end_date !== undefined ? v.end_date : before.end_date;
  if (start && end && end < start) throw badRequest('endDate must be on or after startDate');
  const code = v.code || before.code;
  const dup = await queryOne<any>('SELECT id FROM projects WHERE organization_id = ? AND code = ? AND id <> ?', [orgId, code, before.id || 0]);
  if (dup) throw conflict(`Project code ${code} is already used`);
}

productivityRouter.post(
  '/projects',
  requirePerm('productivity.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const v = projectValues(input(req.body), false);
    await checkProject(orgId, v);
    if (v.department_id) assertDept(req, orgId, Number(v.department_id));
    const now = nowSql();
    const cols = Object.keys(v);
    const r = await execute(
      `INSERT INTO projects (organization_id, ${cols.join(', ')}, ${v.status ? '' : 'status, '}created_by, created_at, updated_at)
       VALUES (?, ${cols.map(() => '?').join(', ')}, ${v.status ? '' : "'PLANNED', "}?, ?, ?)`, [orgId, ...cols.map((c) => v[c]), req.auth!.userId, now, now]);
    await audit(req, { action: 'CREATE', entityType: 'project', entityId: r.insertId, organizationId: orgId, after: v });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM projects WHERE id = ?', [r.insertId]))!));
  }),
);

productivityRouter.put(
  '/projects/:id',
  requirePerm('productivity.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await queryOne<any>('SELECT * FROM projects WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!before) throw notFound('Project');
    if (before.department_id) assertDept(req, orgId, before.department_id);
    const v = projectValues(input(req.body), true);
    await checkProject(orgId, v, before);
    if (v.status === 'COMPLETED') {
      const open = await queryOne<any>("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND status IN ('TODO','IN_PROGRESS','DONE')", [before.id]);
      if (n(open!.n)) throw conflict(`${open!.n} task(s) in this project are not finished`);
    }
    v.updated_at = nowSql();
    const cols = Object.keys(v);
    await execute(`UPDATE projects SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => v[c]), before.id]);
    const after = await queryOne('SELECT * FROM projects WHERE id = ?', [before.id]);
    await audit(req, { action: 'UPDATE', entityType: 'project', entityId: before.id, organizationId: orgId, before, after });
    res.json(toCamel(after!));
  }),
);

productivityRouter.get(
  '/projects/:id',
  requirePerm('productivity.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const p = await queryOne<any>(`SELECT p.*, d.name AS department_name, u.display_name AS manager_name FROM projects p
      LEFT JOIN departments d ON d.id = p.department_id LEFT JOIN users u ON u.id = p.manager_user_id WHERE p.id = ? AND p.organization_id = ?`, [req.params.id, orgId]);
    if (!p) throw notFound('Project');
    if (p.department_id) assertDept(req, orgId, p.department_id);
    const logs = await query<any>(`SELECT ${LOG_SELECT} ${LOG_FROM} WHERE t.project_id = ? AND tp.status <> 'REJECTED'`, [p.id]);
    const showCost = can(req, 'payroll.read') || can(req, 'productivity.manage');
    const metrics = aggregate(logs, showCost);
    res.json({
      ...toCamel(p),
      metrics,
      budgetUsedPct: showCost && p.budget && metrics.laborCost !== null ? Math.round((metrics.laborCost / n(p.budget)) * 1000) / 10 : null,
      workOrders: camelRows(await query('SELECT id, wo_no, title, status, unit, target_quantity, planned_end FROM work_orders WHERE project_id = ? ORDER BY id', [p.id])),
    });
  }),
);

// ------------------------------------------------------------ work orders (FR-PRO-002, FR-PRO-011)
productivityRouter.get(
  '/work-orders',
  requirePerm('productivity.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptSql(req, orgId, 'wo');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE wo.organization_id = ?${scope.sql}`;
    if (req.query.status) { where += ' AND wo.status = ?'; params.push(String(req.query.status)); }
    if (req.query.open === 'true') where += " AND wo.status IN ('OPEN','IN_PROGRESS')";
    if (req.query.projectId) { where += ' AND wo.project_id = ?'; params.push(Number(req.query.projectId)); }
    const rows = await query<any>(
      `SELECT wo.*, d.name AS department_name, p.code AS project_code, p.name AS project_name,
              (SELECT COUNT(*) FROM tasks t WHERE t.work_order_id = wo.id AND t.status <> 'CANCELLED') AS tasks,
              (SELECT COUNT(*) FROM tasks t WHERE t.work_order_id = wo.id AND t.status = 'VERIFIED') AS verified_tasks,
              (SELECT COALESCE(SUM(tp.quantity - tp.rejected_quantity), 0) FROM task_progress tp JOIN tasks t ON t.id = tp.task_id
                 WHERE t.work_order_id = wo.id AND tp.status = 'VERIFIED') AS good_quantity,
              (SELECT COALESCE(SUM(tp.quantity), 0) FROM task_progress tp JOIN tasks t ON t.id = tp.task_id
                 WHERE t.work_order_id = wo.id AND tp.status = 'VERIFIED') AS quantity,
              (SELECT COALESCE(SUM(tp.minutes), 0) FROM task_progress tp JOIN tasks t ON t.id = tp.task_id
                 WHERE t.work_order_id = wo.id AND tp.status = 'VERIFIED') AS minutes
         FROM work_orders wo JOIN departments d ON d.id = wo.department_id LEFT JOIN projects p ON p.id = wo.project_id
         ${where} ORDER BY FIELD(wo.status, 'IN_PROGRESS', 'OPEN', 'COMPLETED', 'CANCELLED'), FIELD(wo.priority, 'URGENT', 'HIGH', 'NORMAL', 'LOW'), wo.planned_end LIMIT 1000`, params);
    res.json({
      data: rows.map((r) => {
        const m = productivityMetrics({ minutes: n(r.minutes), quantity: n(r.quantity), rejected: n(r.quantity) - n(r.good_quantity) },
          targetRate(r.target_quantity, r.standard_hours));
        return { ...toCamel(r), goodQuantity: m.goodQuantity, hours: m.hours, unitsPerHour: m.unitsPerHour, efficiencyPct: m.efficiencyPct, qualityPct: m.qualityPct,
          completionPct: progressFromOutput(m.goodQuantity, r.target_quantity), late: ['OPEN', 'IN_PROGRESS'].includes(r.status) && r.planned_end && r.planned_end < today() };
      }),
    });
  }),
);

function workOrderValues(i: ReturnType<typeof input>, partial: boolean) {
  const v: Record<string, unknown> = {};
  const set = (col: string, val: unknown) => { if (val !== undefined) v[col] = val; };
  set('title', partial ? i.optStr('title', { max: 191 }) : i.str('title', { max: 191 }));
  set('project_id', i.optInt('projectId'));
  set('description', i.optStr('description', { max: 4000 }));
  set('unit', partial ? i.optStr('unit', { max: 32 }) : i.str('unit', { max: 32 }));
  set('target_quantity', partial ? i.optDecimal('targetQuantity', { scale: 3, min: 0 }) : i.decimal('targetQuantity', { scale: 3, min: 0 }));
  set('standard_hours', i.optDecimal('standardHours', { min: 0 }));
  set('quality_target_pct', i.optDecimal('qualityTargetPct', { min: 0 }));
  set('planned_start', i.optDate('plannedStart'));
  set('planned_end', i.optDate('plannedEnd'));
  set('priority', i.optOneOf('priority', PRIORITIES));
  return v;
}

productivityRouter.post(
  '/work-orders',
  requirePerm('productivity.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const departmentId = i.int('departmentId');
    await checkDept(orgId, departmentId);
    assertDept(req, orgId, departmentId);
    const v = workOrderValues(i, false);
    if (Number(v.target_quantity) <= 0) throw badRequest('targetQuantity: must be greater than zero');
    if (v.quality_target_pct && Number(v.quality_target_pct) > 100) throw badRequest('qualityTargetPct: at most 100');
    if (v.planned_start && v.planned_end && v.planned_end < v.planned_start) throw badRequest('plannedEnd must be on or after plannedStart');
    if (v.project_id) {
      const p = await queryOne<any>('SELECT status FROM projects WHERE id = ? AND organization_id = ?', [v.project_id, orgId]);
      if (!p) throw badRequest('projectId does not exist');
      if (p.status === 'COMPLETED' || p.status === 'CANCELLED') throw conflict(`The project is ${p.status.toLowerCase()}`);
    }
    const id = await withTransaction(async (conn) => {
      const now = nowSql();
      const cols = Object.keys(v);
      const r = await execute(
        `INSERT INTO work_orders (organization_id, department_id, wo_no, ${cols.join(', ')}, ${v.priority ? '' : 'priority, '}status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ${cols.map(() => '?').join(', ')}, ${v.priority ? '' : "'NORMAL', "}'OPEN', ?, ?, ?)`,
        [orgId, departmentId, `TMP-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, ...cols.map((c) => v[c]), req.auth!.userId, now, now], conn);
      await execute('UPDATE work_orders SET wo_no = ? WHERE id = ?', [`WO-${today().slice(0, 4)}-${String(r.insertId).padStart(5, '0')}`, r.insertId], conn);
      await audit(req, { action: 'CREATE', entityType: 'work_order', entityId: r.insertId, organizationId: orgId, after: { departmentId, ...v } }, conn);
      return r.insertId;
    });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM work_orders WHERE id = ?', [id]))!));
  }),
);

productivityRouter.put(
  '/work-orders/:id',
  requirePerm('productivity.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await queryOne<any>('SELECT * FROM work_orders WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!before) throw notFound('Work order');
    assertDept(req, orgId, before.department_id);
    if (before.status === 'COMPLETED' || before.status === 'CANCELLED') throw conflict(`The work order is ${before.status.toLowerCase()}`);
    const i = input(req.body);
    const v = workOrderValues(i, true);
    const status = i.optOneOf('status', ['OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'] as const);
    if (v.title === null || v.unit === null || v.target_quantity === null) throw badRequest('title, unit and targetQuantity cannot be empty');
    if (status === 'COMPLETED') {
      const open = await queryOne<any>("SELECT COUNT(*) AS n FROM tasks WHERE work_order_id = ? AND status IN ('TODO','IN_PROGRESS','DONE')", [before.id]);
      if (n(open!.n)) throw conflict(`${open!.n} task(s) on this work order are not verified yet`);
      const unverified = await queryOne<any>("SELECT COUNT(*) AS n FROM task_progress tp JOIN tasks t ON t.id = tp.task_id WHERE t.work_order_id = ? AND tp.status = 'SUBMITTED'", [before.id]);
      if (n(unverified!.n)) throw conflict(`${unverified!.n} work log entr${n(unverified!.n) === 1 ? 'y is' : 'ies are'} waiting for verification`);
      v.completed_at = nowSql();
    }
    if (status === 'CANCELLED') {
      await execute("UPDATE tasks SET status = 'CANCELLED', updated_at = ? WHERE work_order_id = ? AND status IN ('TODO','IN_PROGRESS')", [nowSql(), before.id]);
    }
    if (status) v.status = status;
    v.updated_at = nowSql();
    const cols = Object.keys(v);
    await execute(`UPDATE work_orders SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => v[c]), before.id]);
    const after = await queryOne('SELECT * FROM work_orders WHERE id = ?', [before.id]);
    await audit(req, { action: 'UPDATE', entityType: 'work_order', entityId: before.id, organizationId: orgId, before, after });
    res.json(toCamel(after!));
  }),
);

productivityRouter.get(
  '/work-orders/:id',
  requirePerm('productivity.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const wo = await queryOne<any>(`SELECT wo.*, d.name AS department_name, p.code AS project_code, p.name AS project_name FROM work_orders wo
      JOIN departments d ON d.id = wo.department_id LEFT JOIN projects p ON p.id = wo.project_id WHERE wo.id = ? AND wo.organization_id = ?`, [req.params.id, orgId]);
    if (!wo) throw notFound('Work order');
    assertDept(req, orgId, wo.department_id);
    const logs = await query<any>(`SELECT ${LOG_SELECT} ${LOG_FROM} WHERE t.work_order_id = ? AND tp.status = 'VERIFIED'`, [wo.id]);
    const showCost = can(req, 'payroll.read') || can(req, 'productivity.manage');
    const metrics = aggregate(logs, showCost);
    const byPerson: Record<string, any[]> = {};
    for (const r of logs) (byPerson[personName(r)] = byPerson[personName(r)] || []).push(r);
    res.json({
      ...toCamel(wo),
      targetRate: targetRate(wo.target_quantity, wo.standard_hours),
      metrics: { ...metrics, completionPct: progressFromOutput(metrics.goodQuantity, wo.target_quantity) },
      contributors: Object.entries(byPerson).map(([name, rows]) => ({ name, ...aggregate(rows, can(req, 'payroll.read')) }))
        .sort((a, b) => b.goodQuantity - a.goodQuantity),
      tasks: camelRows(await query(`SELECT t.id, t.title, t.status, t.progress_pct, t.due_date, t.target_quantity,
        (SELECT GROUP_CONCAT(COALESCE(CONCAT(e.first_name, ' ', e.last_name), CONCAT(w.first_name, ' ', w.last_name)) SEPARATOR ', ')
           FROM task_assignments a LEFT JOIN employees e ON e.id = a.employee_id LEFT JOIN contractor_workers w ON w.id = a.contractor_worker_id
          WHERE a.task_id = t.id) AS assignees FROM tasks t WHERE t.work_order_id = ? ORDER BY t.id`, [wo.id])),
    });
  }),
);

// ------------------------------------------------------------ tasks (FR-PRO-003/004/005)
const ASSIGNEES = `(SELECT GROUP_CONCAT(COALESCE(CONCAT(e.first_name, ' ', e.last_name), CONCAT(w.first_name, ' ', w.last_name, ' (contractor)')) SEPARATOR ', ')
   FROM task_assignments a LEFT JOIN employees e ON e.id = a.employee_id LEFT JOIN contractor_workers w ON w.id = a.contractor_worker_id WHERE a.task_id = t.id) AS assignees`;

productivityRouter.get(
  '/tasks',
  requirePerm('productivity.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptSql(req, orgId, 't');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE t.organization_id = ?${scope.sql}`;
    if (req.query.status) { where += ' AND t.status = ?'; params.push(String(req.query.status)); }
    if (req.query.open === 'true') where += " AND t.status IN ('TODO','IN_PROGRESS','DONE')";
    if (req.query.workOrderId) { where += ' AND t.work_order_id = ?'; params.push(Number(req.query.workOrderId)); }
    if (req.query.projectId) { where += ' AND t.project_id = ?'; params.push(Number(req.query.projectId)); }
    if (req.query.employeeId) { where += ' AND EXISTS (SELECT 1 FROM task_assignments a WHERE a.task_id = t.id AND a.employee_id = ?)'; params.push(Number(req.query.employeeId)); }
    const rows = await query<any>(
      `SELECT t.*, d.name AS department_name, wo.wo_no, wo.unit, p.code AS project_code, ${ASSIGNEES},
              (SELECT COUNT(*) FROM task_progress tp WHERE tp.task_id = t.id AND tp.status = 'SUBMITTED') AS unverified_logs
         FROM tasks t JOIN departments d ON d.id = t.department_id LEFT JOIN work_orders wo ON wo.id = t.work_order_id LEFT JOIN projects p ON p.id = t.project_id
         ${where} ORDER BY FIELD(t.status, 'DONE', 'IN_PROGRESS', 'TODO', 'VERIFIED', 'CANCELLED'), t.due_date IS NULL, t.due_date,
                  FIELD(t.priority, 'URGENT', 'HIGH', 'NORMAL', 'LOW') LIMIT 1000`, params);
    const t = today();
    res.json({ data: camelRows(rows).map((r: any) => ({ ...r, overdue: ['TODO', 'IN_PROGRESS'].includes(r.status) && r.dueDate && r.dueDate < t })) });
  }),
);

productivityRouter.post(
  '/tasks',
  requirePerm('productivity.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const workOrderId = i.optInt('workOrderId') || null;
    let projectId = i.optInt('projectId') || null;
    let departmentId = i.optInt('departmentId') || null;
    if (workOrderId) {
      const wo = await queryOne<any>('SELECT * FROM work_orders WHERE id = ? AND organization_id = ?', [workOrderId, orgId]);
      if (!wo) throw badRequest('workOrderId does not exist');
      if (wo.status === 'COMPLETED' || wo.status === 'CANCELLED') throw conflict(`The work order is ${wo.status.toLowerCase()}`);
      departmentId = departmentId || wo.department_id;
      projectId = projectId || wo.project_id;
    }
    if (projectId) {
      const p = await queryOne<any>('SELECT * FROM projects WHERE id = ? AND organization_id = ?', [projectId, orgId]);
      if (!p) throw badRequest('projectId does not exist');
      if (p.status === 'COMPLETED' || p.status === 'CANCELLED') throw conflict(`The project is ${p.status.toLowerCase()}`);
      departmentId = departmentId || p.department_id;
    }
    if (!departmentId) throw badRequest('departmentId is required for a task without a work order');
    await checkDept(orgId, departmentId);
    assertDept(req, orgId, departmentId);
    const v = {
      title: i.str('title', { max: 191 }), description: i.optStr('description', { max: 4000 }) || null,
      priority: i.optOneOf('priority', PRIORITIES) || 'NORMAL', dueDate: i.optDate('dueDate') || null,
      estimatedHours: i.optDecimal('estimatedHours', { min: 0 }) || null, targetQuantity: i.optDecimal('targetQuantity', { scale: 3, min: 0 }) || null,
    };
    const employeeIds = Array.from(new Set(i.raw('employeeIds') ? i.intList('employeeIds') : []));
    const workerIds = Array.from(new Set(i.raw('workerIds') ? i.intList('workerIds') : []));
    const out = await withTransaction(async (conn) => {
      const now = nowSql();
      const r = await execute(
        `INSERT INTO tasks (organization_id, project_id, work_order_id, department_id, title, description, priority, due_date, estimated_hours, target_quantity,
           progress_pct, status, version, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'TODO', 1, ?, ?, ?)`,
        [orgId, projectId, workOrderId, departmentId, v.title, v.description, v.priority, v.dueDate, v.estimatedHours, v.targetQuantity, req.auth!.userId, now, now], conn);
      const task = { id: r.insertId, title: v.title, due_date: v.dueDate };
      await audit(req, { action: 'CREATE', entityType: 'task', entityId: r.insertId, organizationId: orgId, after: { projectId, workOrderId, departmentId, ...v } }, conn);
      const added = await assign(conn, req, orgId, task, employeeIds, workerIds);
      if (workOrderId) await execute("UPDATE work_orders SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ? AND status = 'OPEN'", [now, workOrderId], conn);
      return { task, added };
    });
    await notifyAssigned(orgId, out.task, out.added.employees);
    res.status(201).json(toCamel((await queryOne('SELECT * FROM tasks WHERE id = ?', [out.task.id]))!));
  }),
);

productivityRouter.put(
  '/tasks/:id',
  requirePerm('productivity.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await loadTask(req, orgId, Number(req.params.id));
    assertDept(req, orgId, before.department_id);
    if (before.status === 'VERIFIED' || before.status === 'CANCELLED') throw conflict(`The task is ${before.status.toLowerCase()}`);
    const i = input(req.body);
    const v: Record<string, unknown> = {};
    const set = (col: string, val: unknown) => { if (val !== undefined) v[col] = val; };
    set('title', i.optStr('title', { max: 191 }));
    set('description', i.optStr('description', { max: 4000 }));
    set('priority', i.optOneOf('priority', PRIORITIES));
    set('due_date', i.optDate('dueDate'));
    set('estimated_hours', i.optDecimal('estimatedHours', { min: 0 }));
    set('target_quantity', i.optDecimal('targetQuantity', { scale: 3, min: 0 }));
    if (v.title === null) throw badRequest('title cannot be empty');
    v.version = before.version + 1;
    v.updated_at = nowSql();
    const cols = Object.keys(v);
    const r = await execute(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND version = ?`, [...cols.map((c) => v[c]), before.id, before.version]);
    if (!r.affectedRows) throw conflict('The task changed in the meantime; reload and try again');
    const after = await queryOne('SELECT * FROM tasks WHERE id = ?', [before.id]);
    await audit(req, { action: 'UPDATE', entityType: 'task', entityId: before.id, organizationId: orgId, before, after });
    res.json(toCamel(after!));
  }),
);

productivityRouter.get(
  '/tasks/:id',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const t = await loadTask(req, orgId, Number(req.params.id));
    const mine = await isAssignee(req, t.id);
    if (!mine && !can(req, 'productivity.read')) throw forbidden();
    const [detail, assignments, logs] = await Promise.all([
      queryOne<any>(`SELECT d.name AS department_name, wo.wo_no, wo.title AS wo_title, wo.unit, wo.target_quantity AS wo_target_quantity, wo.standard_hours AS wo_standard_hours,
                            p.code AS project_code, p.name AS project_name, cu.display_name AS completed_by_name, vu.display_name AS verified_by_name
                       FROM tasks t JOIN departments d ON d.id = t.department_id LEFT JOIN work_orders wo ON wo.id = t.work_order_id
                       LEFT JOIN projects p ON p.id = t.project_id LEFT JOIN users cu ON cu.id = t.completed_by LEFT JOIN users vu ON vu.id = t.verified_by WHERE t.id = ?`, [t.id]),
      query(`SELECT a.id, a.employee_id, a.contractor_worker_id, e.employee_no, e.first_name, e.last_name, w.worker_no, w.first_name AS worker_first_name,
                    w.last_name AS worker_last_name, c.name AS contractor_name FROM task_assignments a LEFT JOIN employees e ON e.id = a.employee_id
               LEFT JOIN contractor_workers w ON w.id = a.contractor_worker_id LEFT JOIN contractors c ON c.id = w.contractor_id WHERE a.task_id = ? ORDER BY a.id`, [t.id]),
      query<any>(`SELECT tp.*, e.first_name, e.last_name, e.employee_no, w.first_name AS worker_first_name, w.last_name AS worker_last_name, c.name AS contractor_name,
                         w.worker_no, ru.display_name AS recorded_by_name, vu.display_name AS verified_by_name
                    FROM task_progress tp LEFT JOIN employees e ON e.id = tp.employee_id LEFT JOIN contractor_workers w ON w.id = tp.contractor_worker_id
                    LEFT JOIN contractors c ON c.id = w.contractor_id JOIN users ru ON ru.id = tp.recorded_by LEFT JOIN users vu ON vu.id = tp.verified_by
                   WHERE tp.task_id = ? ORDER BY tp.work_date DESC, tp.id DESC`, [t.id]),
    ]);
    const valid = logs.filter((l) => l.status !== 'REJECTED');
    const m = productivityMetrics({ minutes: valid.reduce((s, l) => s + n(l.minutes), 0), quantity: valid.reduce((s, l) => s + n(l.quantity), 0),
      rejected: valid.reduce((s, l) => s + n(l.rejected_quantity), 0) }, targetRate(detail!.wo_target_quantity, detail!.wo_standard_hours));
    res.json({
      ...toCamel(t), ...toCamel(detail!), mine,
      assignments: camelRows(assignments).map((a: any) => ({ ...a, name: personName({ ...a, employee_id: a.employeeId, contractor_worker_id: a.contractorWorkerId,
        first_name: a.firstName, last_name: a.lastName, employee_no: a.employeeNo, worker_first_name: a.workerFirstName, worker_last_name: a.workerLastName,
        contractor_name: a.contractorName }) })),
      logs: logs.map((l) => ({ ...toCamel(l), person: personName(l) })),
      metrics: { hours: m.hours, quantity: m.quantity, goodQuantity: m.goodQuantity, unitsPerHour: m.unitsPerHour, efficiencyPct: m.efficiencyPct, qualityPct: m.qualityPct },
      allowedMoves: TASK_STATUSES.filter((s) => canMoveTask(t.status, s) && s !== 'VERIFIED'),
    });
  }),
);

productivityRouter.post(
  '/tasks/:id/assignments',
  requirePerm('productivity.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const employeeIds = Array.from(new Set(i.raw('employeeIds') ? i.intList('employeeIds') : []));
    const workerIds = Array.from(new Set(i.raw('workerIds') ? i.intList('workerIds') : []));
    if (!employeeIds.length && !workerIds.length) throw badRequest('employeeIds or workerIds: choose at least one person');
    const out = await withTransaction(async (conn) => {
      const t = await loadTask(req, orgId, Number(req.params.id), conn, true);
      assertDept(req, orgId, t.department_id);
      if (t.status === 'VERIFIED' || t.status === 'CANCELLED') throw conflict(`The task is ${t.status.toLowerCase()}`);
      return { t, added: await assign(conn, req, orgId, t, employeeIds, workerIds) };
    });
    await notifyAssigned(orgId, out.t, out.added.employees);
    res.json({ added: out.added.employees.length + out.added.workers.length });
  }),
);

productivityRouter.post(
  '/tasks/:id/assignments/:detailId/remove',
  requirePerm('productivity.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    await withTransaction(async (conn) => {
      const t = await loadTask(req, orgId, Number(req.params.id), conn, true);
      assertDept(req, orgId, t.department_id);
      const a = await queryOne<any>('SELECT * FROM task_assignments WHERE id = ? AND task_id = ?', [req.params.detailId, t.id], conn);
      if (!a) throw notFound('Assignment');
      const logged = await queryOne<any>(`SELECT COUNT(*) AS n FROM task_progress WHERE task_id = ? AND ${a.employee_id ? 'employee_id' : 'contractor_worker_id'} = ?`,
        [t.id, a.employee_id || a.contractor_worker_id], conn);
      if (n(logged!.n)) throw conflict('This person has recorded work on the task; their history is kept, so they cannot be removed');
      await execute('DELETE FROM task_assignments WHERE id = ?', [a.id], conn);
      await audit(req, { action: 'TASK_UNASSIGNED', entityType: 'task', entityId: t.id, organizationId: orgId, before: { employeeId: a.employee_id, workerId: a.contractor_worker_id } }, conn);
    });
    res.json({ ok: true });
  }),
);

/** Status moves by an assignee or a supervisor: start, put back, mark done, cancel. Verification is separate. */
productivityRouter.post(
  '/tasks/:id/status',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const to = i.oneOf('status', ['TODO', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const);
    const note = i.optStr('note', { max: 1000 }) || null;
    const t = await withTransaction(async (conn) => {
      const task = await loadTask(req, orgId, Number(req.params.id), conn, true);
      const mine = await isAssignee(req, task.id, conn);
      const staff = can(req, 'productivity.record') || can(req, 'productivity.manage');
      if (!mine && !staff) throw forbidden('Only people assigned to the task or supervisors can change its status');
      if (to === 'CANCELLED' && !can(req, 'productivity.manage')) throw forbidden('Only a planner can cancel a task');
      if (!canMoveTask(task.status, to)) throw conflict(`A task cannot move from ${task.status.toLowerCase().replace('_', ' ')} to ${to.toLowerCase().replace('_', ' ')}`);
      const extra = to === 'DONE' ? ', completed_at = ?, completed_by = ?, progress_pct = 100' : ', completed_at = NULL, completed_by = NULL';
      const extraParams = to === 'DONE' ? [nowSql(), req.auth!.userId] : [];
      const r = await execute(`UPDATE tasks SET status = ?, version = version + 1, updated_at = ?${extra} WHERE id = ? AND version = ?`,
        [to, nowSql(), ...extraParams, task.id, task.version], conn);
      if (!r.affectedRows) throw conflict('The task changed in the meantime; reload and try again');
      await audit(req, { action: 'TASK_STATUS', entityType: 'task', entityId: task.id, organizationId: orgId, before: { status: task.status }, after: { status: to, note } }, conn);
      return task;
    });
    if (to === 'DONE') {
      const verifiers = (await usersWithPermission(orgId, 'productivity.verify', t.department_id)).filter((u) => u !== req.auth!.userId);
      await notify(verifiers, { organizationId: orgId, category: 'APPROVAL', title: 'Completed task to verify', body: t.title, link: '/productivity' });
    }
    res.json(toCamel((await queryOne('SELECT * FROM tasks WHERE id = ?', [t.id]))!));
  }),
);

/** Verification of completed work (FR-PRO-009) by someone who neither did nor completed it. */
productivityRouter.post(
  '/tasks/:id/verify',
  requirePerm('productivity.verify'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const decision = i.oneOf('decision', ['VERIFIED', 'REJECTED'] as const);
    const note = i.optStr('note', { max: 1000 }) || null;
    if (decision === 'REJECTED' && !note) throw badRequest('note: say what still needs doing');
    const t = await withTransaction(async (conn) => {
      const task = await loadTask(req, orgId, Number(req.params.id), conn, true);
      assertDept(req, orgId, task.department_id);
      if (task.status !== 'DONE') throw conflict('Only a completed task can be verified');
      if (task.completed_by === req.auth!.userId || (await isAssignee(req, task.id, conn))) throw forbidden('Someone who did not work on the task must verify it');
      if (decision === 'VERIFIED') {
        const pending = await queryOne<any>("SELECT COUNT(*) AS n FROM task_progress WHERE task_id = ? AND status = 'SUBMITTED'", [task.id], conn);
        if (n(pending!.n)) throw conflict(`Verify or reject the ${pending!.n} work log entr${n(pending!.n) === 1 ? 'y' : 'ies'} on this task first`);
      }
      const to = decision === 'VERIFIED' ? 'VERIFIED' : 'IN_PROGRESS';
      await execute(`UPDATE tasks SET status = ?, verified_by = ?, verified_at = ?, verification_note = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        [to, decision === 'VERIFIED' ? req.auth!.userId : null, decision === 'VERIFIED' ? nowSql() : null, note, nowSql(), task.id], conn);
      await audit(req, { action: `TASK_${decision}`, entityType: 'task', entityId: task.id, organizationId: orgId, before: { status: 'DONE' }, after: { status: to, note } }, conn);
      return task;
    });
    if (decision === 'REJECTED') {
      const people = await query<any>('SELECT u.id FROM task_assignments a JOIN users u ON u.employee_id = a.employee_id WHERE a.task_id = ?', [t.id]);
      await notify(people.map((p) => p.id), { organizationId: orgId, category: 'TASK', title: 'Task sent back for more work', body: `${t.title}: ${note}`, link: '/self-service' });
    }
    res.json(toCamel((await queryOne('SELECT * FROM tasks WHERE id = ?', [t.id]))!));
  }),
);

// ------------------------------------------------------------ work log (FR-PRO-005..009)
productivityRouter.post(
  '/tasks/:id/progress',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const e = {
      workDate: i.optDate('workDate') || today(),
      minutes: i.optInt('minutes', { min: 0, max: 1440 }) || 0,
      quantity: Number(i.optDecimal('quantity', { scale: 3, min: 0 }) || 0),
      rejected: Number(i.optDecimal('rejectedQuantity', { scale: 3, min: 0 }) || 0),
    };
    const progressPct = i.optInt('progressPct', { min: 0, max: 100 });
    const note = i.optStr('note', { max: 1000 }) || null;
    const problem = workLogProblem(e, today());
    if (problem) throw badRequest(problem);
    if (e.workDate < addDays(today(), -31)) throw badRequest('workDate: work older than 31 days must be corrected by a supervisor through the audit process');
    let employeeId = i.optInt('employeeId') || null;
    const workerId = i.optInt('contractorWorkerId') || null;
    if (!employeeId && !workerId) employeeId = req.auth!.employeeId;
    if (!employeeId && !workerId) throw badRequest('employeeId or contractorWorkerId is required');
    if (employeeId && workerId) throw badRequest('Give either employeeId or contractorWorkerId, not both');
    const id = await withTransaction(async (conn) => {
      const t = await loadTask(req, orgId, Number(req.params.id), conn, true);
      if (t.status === 'VERIFIED' || t.status === 'CANCELLED') throw conflict(`The task is ${t.status.toLowerCase()}`);
      const self = employeeId !== null && employeeId === req.auth!.employeeId;
      if (!self && !can(req, 'productivity.record')) throw forbidden('You can only record your own work');
      if (!self) assertDept(req, orgId, t.department_id);
      const assigned = await queryOne(`SELECT id FROM task_assignments WHERE task_id = ? AND ${employeeId ? 'employee_id' : 'contractor_worker_id'} = ?`,
        [t.id, employeeId || workerId], conn);
      if (!assigned) throw conflict('Work can only be recorded for people assigned to the task');
      const r = await execute(
        `INSERT INTO task_progress (organization_id, task_id, employee_id, contractor_worker_id, work_date, minutes, quantity, rejected_quantity, progress_pct, note,
           status, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?, ?)`,
        [orgId, t.id, employeeId, workerId, e.workDate, e.minutes, e.quantity, e.rejected, progressPct === undefined ? null : progressPct, note, req.auth!.userId, nowSql()], conn);
      // Task progress follows the latest stated percentage, or the output against the task's target.
      let pct: number | null = progressPct === undefined || progressPct === null ? null : progressPct;
      if (pct === null && t.target_quantity) {
        const sum = await queryOne<any>("SELECT COALESCE(SUM(quantity - rejected_quantity), 0) AS good FROM task_progress WHERE task_id = ? AND status <> 'REJECTED'", [t.id], conn);
        pct = progressFromOutput(n(sum!.good), t.target_quantity);
      }
      await execute(`UPDATE tasks SET status = IF(status = 'TODO', 'IN_PROGRESS', status), progress_pct = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        [pct === null ? t.progress_pct : Math.min(99, pct), nowSql(), t.id], conn);
      if (t.work_order_id) await execute("UPDATE work_orders SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ? AND status = 'OPEN'", [nowSql(), t.work_order_id], conn);
      await audit(req, { action: 'WORK_RECORDED', entityType: 'task', entityId: t.id, organizationId: orgId, after: { employeeId, workerId, ...e, progressPct, note } }, conn);
      return r.insertId;
    });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM task_progress WHERE id = ?', [id]))!));
  }),
);

productivityRouter.get(
  '/work-logs',
  requirePerm('productivity.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptSql(req, orgId, 't');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE tp.organization_id = ?${scope.sql}`;
    if (req.query.status) { where += ' AND tp.status = ?'; params.push(String(req.query.status)); }
    if (req.query.from) { where += ' AND tp.work_date >= ?'; params.push(String(req.query.from)); }
    if (req.query.to) { where += ' AND tp.work_date <= ?'; params.push(String(req.query.to)); }
    if (req.query.employeeId) { where += ' AND tp.employee_id = ?'; params.push(Number(req.query.employeeId)); }
    const rows = await query<any>(`SELECT ${LOG_SELECT}, ru.display_name AS recorded_by_name ${LOG_FROM} JOIN users ru ON ru.id = tp.recorded_by
      ${where} ORDER BY tp.work_date DESC, tp.id DESC LIMIT 1000`, params);
    res.json({ data: rows.map((r) => { const { contract: _c, agreement_rate: _r, agreement_basis: _b, ...rest } = r; return { ...toCamel(rest), person: personName(r) }; }) });
  }),
);

productivityRouter.post(
  '/work-logs/:id/verify',
  requirePerm('productivity.verify'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const decision = i.oneOf('decision', ['VERIFIED', 'REJECTED'] as const);
    const note = i.optStr('note', { max: 500 }) || null;
    if (decision === 'REJECTED' && !note) throw badRequest('note: say why the entry is rejected');
    await withTransaction(async (conn) => {
      const log = await queryOne<any>('SELECT * FROM task_progress WHERE id = ? AND organization_id = ? FOR UPDATE', [req.params.id, orgId], conn);
      if (!log) throw notFound('Work log entry');
      const t = await loadTask(req, orgId, log.task_id, conn);
      assertDept(req, orgId, t.department_id);
      if (log.status !== 'SUBMITTED') throw conflict(`The entry is already ${log.status.toLowerCase()}`);
      if (log.recorded_by === req.auth!.userId || (log.employee_id && log.employee_id === req.auth!.employeeId)) {
        throw forbidden('Someone other than the person who did or recorded the work must verify it');
      }
      await execute('UPDATE task_progress SET status = ?, verified_by = ?, verified_at = ?, verification_note = ? WHERE id = ?',
        [decision, req.auth!.userId, nowSql(), note, log.id], conn);
      await audit(req, { action: `WORK_${decision}`, entityType: 'task', entityId: t.id, organizationId: orgId, after: { logId: log.id, note } }, conn);
    });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ self-service: my tasks
productivityRouter.get(
  '/productivity/my-tasks',
  requirePerm('self.service'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    if (!req.auth!.employeeId) return res.json({ data: [] });
    const rows = await query(
      `SELECT t.id, t.title, t.description, t.priority, t.due_date, t.status, t.progress_pct, t.target_quantity, t.verification_note, wo.wo_no, wo.unit,
              p.name AS project_name,
              (SELECT COALESCE(SUM(tp.minutes), 0) FROM task_progress tp WHERE tp.task_id = t.id AND tp.employee_id = ? AND tp.status <> 'REJECTED') AS my_minutes,
              (SELECT COALESCE(SUM(tp.quantity - tp.rejected_quantity), 0) FROM task_progress tp WHERE tp.task_id = t.id AND tp.employee_id = ? AND tp.status <> 'REJECTED') AS my_good
         FROM tasks t JOIN task_assignments a ON a.task_id = t.id AND a.employee_id = ? LEFT JOIN work_orders wo ON wo.id = t.work_order_id
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.organization_id = ? AND (t.status IN ('TODO','IN_PROGRESS','DONE') OR t.updated_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 14 DAY))
        ORDER BY FIELD(t.status, 'IN_PROGRESS', 'TODO', 'DONE', 'VERIFIED', 'CANCELLED'), t.due_date IS NULL, t.due_date LIMIT 200`,
      [req.auth!.employeeId, req.auth!.employeeId, req.auth!.employeeId, orgId]);
    res.json({ data: camelRows(rows) });
  }),
);

// ------------------------------------------------------------ productivity summary and report (FR-PRO-010..014, FR-REP-007)
productivityRouter.get(
  '/productivity/summary',
  requirePerm('productivity.read', 'report.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const from = typeof req.query.from === 'string' ? req.query.from : addDays(today(), -90);
    const to = typeof req.query.to === 'string' ? req.query.to : today();
    const groupBy = ['employee', 'department', 'workOrder', 'project'].includes(String(req.query.groupBy)) ? String(req.query.groupBy) : 'department';
    const scope = deptSql(req, orgId, 't');
    // Only verified work counts toward productivity history.
    const rows = await query<any>(`SELECT ${LOG_SELECT}, p.code AS project_code, p.name AS project_name ${LOG_FROM} LEFT JOIN projects p ON p.id = t.project_id
      WHERE tp.organization_id = ? AND tp.status = 'VERIFIED' AND tp.work_date BETWEEN ? AND ?${scope.sql}`, [orgId, from, to, ...scope.params]);
    // Labor cost by person reveals pay, so it needs payroll access; totals by department, work order or project need planning access.
    const showCost = can(req, 'payroll.read') || (groupBy !== 'employee' && can(req, 'productivity.manage'));
    const keyOf = (r: any) => (groupBy === 'employee' ? personName(r) : groupBy === 'department' ? r.department_name
      : groupBy === 'workOrder' ? (r.wo_no ? `${r.wo_no}: ${r.wo_title}` : 'No work order') : (r.project_code ? `${r.project_code}: ${r.project_name}` : 'No project'));
    const groups: Record<string, any[]> = {};
    const months: Record<string, any[]> = {};
    for (const r of rows) {
      (groups[keyOf(r)] = groups[keyOf(r)] || []).push(r);
      const m = String(r.work_date).slice(0, 7);
      (months[m] = months[m] || []).push(r);
    }
    const pending = await queryOne<any>(`SELECT COUNT(*) AS n FROM task_progress tp JOIN tasks t ON t.id = tp.task_id WHERE tp.organization_id = ? AND tp.status = 'SUBMITTED'${scope.sql}`,
      [orgId, ...scope.params]);
    const tasks = await queryOne<any>(`SELECT SUM(t.status IN ('TODO','IN_PROGRESS')) AS open, SUM(t.status = 'DONE') AS done,
        SUM(t.status IN ('TODO','IN_PROGRESS') AND t.due_date < UTC_DATE()) AS overdue FROM tasks t WHERE t.organization_id = ?${scope.sql}`, [orgId, ...scope.params]);
    res.json({
      from, to, groupBy, costShown: showCost,
      totals: aggregate(rows, showCost),
      groups: Object.entries(groups).map(([name, g]) => ({ name, ...aggregate(g, showCost) })).sort((a, b) => b.hours - a.hours),
      byMonth: Object.keys(months).sort().map((m) => { const a = aggregate(months[m], false); return { month: m, hours: a.hours, goodQuantity: a.goodQuantity,
        efficiencyPct: a.efficiencyPct, qualityPct: a.qualityPct }; }),
      unverifiedEntries: n(pending!.n),
      tasks: { open: n(tasks!.open), awaitingVerification: n(tasks!.done), overdue: n(tasks!.overdue) },
    });
  }),
);

/** Dashboard tile: weekly productivity trend over the last eight weeks (SRS 12.1 productivity trends). */
export async function productivityDashboard(req: Request, orgId: number, day: string) {
  const scope = deptSql(req, orgId, 't');
  const from = addDays(day, -55);
  const rows = await query<any>(`SELECT ${LOG_SELECT} ${LOG_FROM} WHERE tp.organization_id = ? AND tp.status = 'VERIFIED' AND tp.work_date BETWEEN ? AND ?${scope.sql}`,
    [orgId, from, day, ...scope.params]);
  const weeks: { start: string; rows: any[] }[] = [];
  for (let k = 0; k < 8; k++) weeks.push({ start: addDays(from, k * 7), rows: [] });
  for (const r of rows) {
    const idx = Math.floor((Date.parse(`${String(r.work_date).slice(0, 10)}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / (7 * 86400000));
    if (idx >= 0 && idx < 8) weeks[idx].rows.push(r);
  }
  const counts = (await queryOne<any>(`SELECT
      (SELECT COUNT(*) FROM work_orders t WHERE t.organization_id = ? AND t.status IN ('OPEN','IN_PROGRESS')${scope.sql}) AS open_work_orders,
      (SELECT COUNT(*) FROM tasks t WHERE t.organization_id = ? AND t.status IN ('TODO','IN_PROGRESS') AND t.due_date < ?${scope.sql}) AS overdue_tasks,
      (SELECT COUNT(*) FROM tasks t WHERE t.organization_id = ? AND t.status IN ('TODO','IN_PROGRESS')${scope.sql}) AS open_tasks`,
    [orgId, ...scope.params, orgId, day, ...scope.params, orgId, ...scope.params]))!;
  const last4 = aggregate(weeks.slice(4).flatMap((w) => w.rows), false);
  return {
    openWorkOrders: n(counts.open_work_orders), openTasks: n(counts.open_tasks), overdueTasks: n(counts.overdue_tasks),
    last4Weeks: { hours: last4.hours, goodQuantity: last4.goodQuantity, efficiencyPct: last4.efficiencyPct, qualityPct: last4.qualityPct },
    weekly: weeks.map((w) => { const a = aggregate(w.rows, false); return { week: w.start, hours: a.hours, efficiencyPct: a.efficiencyPct, qualityPct: a.qualityPct }; }),
  };
}
