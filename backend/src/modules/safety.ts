import { Router, Request } from 'express';
import { PoolConnection } from 'mysql2/promise';
import { ah, input, Input, badRequest, notFound, conflict, forbidden } from '../core/http';
import { requirePerm, orgOf, can, deptScope, deptFilterSql, assertEmployeeInScope } from '../core/auth';
import { orgCrud, camelRows, toCamel } from '../core/crud';
import { audit } from '../core/audit';
import { notify, usersWithPermission } from '../core/realtime';
import { query, queryOne, execute, nowSql, withTransaction, Db, getPool } from '../db/pool';
import { riskScore, riskLevel, reviewIntervalDays, injuryRates, isRecordable, closeBlocker } from '../domain/safety';
import { addMonths } from '../domain/training';
import { addDays } from '../domain/time';

export const safetyRouter = Router();
const today = () => new Date().toISOString().slice(0, 10);
const HAZARD_TYPES = ['PHYSICAL', 'CHEMICAL', 'BIOLOGICAL', 'ERGONOMIC', 'ELECTRICAL', 'FIRE', 'MECHANICAL', 'PSYCHOSOCIAL', 'OTHER'] as const;
const INCIDENT_TYPES = ['ACCIDENT', 'NEAR_MISS', 'DANGEROUS_OCCURRENCE', 'OCCUPATIONAL_ILLNESS', 'PROPERTY_DAMAGE'] as const;
const SEVERITIES = ['MINOR', 'MODERATE', 'MAJOR', 'FATAL'] as const;

// ------------------------------------------------------------ helpers

/** Safety records without a department belong to the whole site and are visible to every scoped user. */
function deptSql(req: Request, orgId: number, alias: string): { sql: string; params: any[] } {
  const depts = deptScope(req.auth!, orgId);
  if (depts === null) return { sql: '', params: [] };
  if (!depts.length) return { sql: ` AND ${alias}.department_id IS NULL`, params: [] };
  return { sql: ` AND (${alias}.department_id IS NULL OR ${alias}.department_id IN (${depts.map(() => '?').join(',')}))`, params: depts };
}

function assertDeptVisible(req: Request, orgId: number, departmentId: number | null) {
  const depts = deptScope(req.auth!, orgId);
  if (departmentId !== null && depts !== null && !depts.includes(departmentId)) throw forbidden('Record is outside your department scope');
}

async function checkDept(orgId: number, departmentId: number | null | undefined) {
  if (departmentId && !(await queryOne('SELECT id FROM departments WHERE id = ? AND organization_id = ?', [departmentId, orgId]))) {
    throw badRequest('departmentId does not exist in this organization');
  }
}

function scoreOf(i: Input, lKey = 'likelihood', sKey = 'severity') {
  const likelihood = i.int(lKey, { min: 1, max: 5 });
  const severity = i.int(sKey, { min: 1, max: 5 });
  return { likelihood, severity, score: riskScore(likelihood, severity) };
}

function withLevel<T extends { riskScore?: number }>(row: T) {
  return { ...row, riskLevel: riskLevel(Number(row.riskScore)) };
}

/** Creates corrective actions from a list in a request body (used by inspections and investigations). */
async function createActions(conn: PoolConnection, req: Request, orgId: number, sourceType: string, sourceId: number, raw: unknown): Promise<number> {
  if (raw === undefined || raw === null) return 0;
  if (!Array.isArray(raw)) throw badRequest('actions: must be a list');
  let n = 0;
  for (const a of raw) {
    const i = input(a);
    const owner = i.optInt('ownerUserId') || null;
    if (owner && !(await queryOne('SELECT id FROM users WHERE id = ?', [owner], conn))) throw badRequest('actions: ownerUserId does not exist');
    const due = i.date('dueDate');
    const now = nowSql();
    const r = await execute(
      `INSERT INTO corrective_actions (organization_id, source_type, source_id, description, owner_user_id, due_date, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`, [orgId, sourceType, sourceId, i.str('description', { max: 2000 }), owner, due, req.auth!.userId, now, now], conn);
    await audit(req, { action: 'CREATE', entityType: 'corrective_action', entityId: r.insertId, organizationId: orgId, after: { sourceType, sourceId, owner, due } }, conn);
    if (owner) await notify([owner], { organizationId: orgId, category: 'TASK', title: 'Safety corrective action assigned to you', body: `Due ${due}`, link: '/safety' });
    n++;
  }
  return n;
}

// ------------------------------------------------------------ hazards and risk assessments (FR-SAF-001/009)
safetyRouter.get(
  '/safety/hazards',
  requirePerm('safety.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptSql(req, orgId, 'h');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE h.organization_id = ?${scope.sql}`;
    if (req.query.status) { where += ' AND h.status = ?'; params.push(String(req.query.status)); }
    const rows = await query(
      `SELECT h.*, d.name AS department_name, u.display_name AS reported_by_name,
              (SELECT MAX(ra.next_review_on) FROM safety_risk_assessments ra WHERE ra.hazard_id = h.id) AS next_review_on,
              (SELECT COUNT(*) FROM corrective_actions ca WHERE ca.source_type = 'HAZARD' AND ca.source_id = h.id AND ca.status IN ('OPEN','DONE')) AS open_actions
         FROM safety_hazards h LEFT JOIN departments d ON d.id = h.department_id JOIN users u ON u.id = h.reported_by
         ${where} ORDER BY h.status = 'CLOSED', h.risk_score DESC, h.created_at DESC LIMIT 1000`, params);
    res.json({ data: camelRows(rows).map(withLevel) });
  }),
);

safetyRouter.post(
  '/safety/hazards',
  requirePerm('safety.report'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const departmentId = i.optInt('departmentId') || null;
    await checkDept(orgId, departmentId);
    const h = {
      title: i.str('title', { max: 191 }), location: i.str('location', { max: 191 }), hazardType: i.oneOf('hazardType', HAZARD_TYPES),
      description: i.optStr('description', { max: 2000 }) || null, controls: i.optStr('controls', { max: 2000 }) || null, ...scoreOf(i),
    };
    const now = nowSql();
    const r = await execute(
      `INSERT INTO safety_hazards (organization_id, department_id, location, title, description, hazard_type, likelihood, severity, risk_score, controls, status,
         reported_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`,
      [orgId, departmentId, h.location, h.title, h.description, h.hazardType, h.likelihood, h.severity, h.score, h.controls, req.auth!.userId, now, now]);
    await audit(req, { action: 'HAZARD_REPORTED', entityType: 'safety_hazard', entityId: r.insertId, organizationId: orgId, after: { departmentId, ...h } });
    const level = riskLevel(h.score);
    const officers = (await usersWithPermission(orgId, 'safety.manage')).filter((u) => u !== req.auth!.userId);
    await notify(officers, { organizationId: orgId, category: level === 'CRITICAL' || level === 'HIGH' ? 'ALERT' : 'INFO',
      title: `Hazard reported (${level.toLowerCase()} risk)`, body: `${h.title} at ${h.location}`, link: '/safety' });
    res.status(201).json(withLevel(toCamel((await queryOne('SELECT * FROM safety_hazards WHERE id = ?', [r.insertId]))!)));
  }),
);

async function loadHazard(req: Request, orgId: number, id: number, db: Db = getPool()) {
  const h = await queryOne<any>('SELECT * FROM safety_hazards WHERE id = ? AND organization_id = ?', [id, orgId], db);
  if (!h) throw notFound('Hazard');
  assertDeptVisible(req, orgId, h.department_id);
  return h;
}

safetyRouter.get(
  '/safety/hazards/:id',
  requirePerm('safety.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const h = await loadHazard(req, orgId, Number(req.params.id));
    const [assessments, actions, incidents] = await Promise.all([
      query(`SELECT ra.*, u.display_name AS assessed_by_name FROM safety_risk_assessments ra JOIN users u ON u.id = ra.assessed_by WHERE ra.hazard_id = ? ORDER BY ra.assessed_on DESC, ra.id DESC`, [h.id]),
      query(`SELECT ca.*, u.display_name AS owner_name FROM corrective_actions ca LEFT JOIN users u ON u.id = ca.owner_user_id WHERE ca.source_type = 'HAZARD' AND ca.source_id = ? ORDER BY ca.id`, [h.id]),
      query('SELECT id, incident_no, incident_type, occurred_at, severity, status FROM safety_incidents WHERE hazard_id = ? ORDER BY occurred_at DESC', [h.id]),
    ]);
    res.json({
      ...withLevel(toCamel(h)),
      assessments: camelRows(assessments).map((a: any) => ({ ...a, riskLevel: riskLevel(a.riskScore), residualLevel: riskLevel(a.residualScore) })),
      actions: camelRows(actions), incidents: camelRows(incidents),
    });
  }),
);

safetyRouter.put(
  '/safety/hazards/:id',
  requirePerm('safety.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await loadHazard(req, orgId, Number(req.params.id));
    const i = input(req.body);
    const values: Record<string, unknown> = {};
    const set = (col: string, v: unknown) => { if (v !== undefined) values[col] = v; };
    set('title', i.optStr('title', { max: 191 }));
    set('location', i.optStr('location', { max: 191 }));
    set('description', i.optStr('description', { max: 2000 }));
    set('controls', i.optStr('controls', { max: 2000 }));
    set('hazard_type', i.optOneOf('hazardType', HAZARD_TYPES));
    const status = i.optOneOf('status', ['OPEN', 'CONTROLLED', 'CLOSED'] as const);
    if (status === 'CLOSED') {
      const open = await queryOne<any>("SELECT COUNT(*) AS n FROM corrective_actions WHERE source_type = 'HAZARD' AND source_id = ? AND status IN ('OPEN','DONE')", [before.id]);
      if (Number(open!.n)) throw conflict(`${open!.n} corrective action(s) for this hazard are still open`);
    }
    set('status', status);
    if (values.title === null || values.location === null) throw badRequest('title and location cannot be empty');
    values.updated_at = nowSql();
    const cols = Object.keys(values);
    await execute(`UPDATE safety_hazards SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => values[c]), before.id]);
    const after = await queryOne('SELECT * FROM safety_hazards WHERE id = ?', [before.id]);
    await audit(req, { action: 'UPDATE', entityType: 'safety_hazard', entityId: before.id, organizationId: orgId, before, after });
    res.json(withLevel(toCamel(after!)));
  }),
);

/** A risk assessment scores the hazard before and after controls; the hazard then carries the residual risk. */
safetyRouter.post(
  '/safety/hazards/:id/assessments',
  requirePerm('safety.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const assessedOn = i.optDate('assessedOn') || today();
    const inherent = scoreOf(i);
    const residual = scoreOf(i, 'residualLikelihood', 'residualSeverity');
    if (residual.score > inherent.score) throw badRequest('Residual risk cannot be higher than the risk before controls');
    const existing = i.optStr('existingControls', { max: 2000 }) || null;
    const additional = i.optStr('additionalControls', { max: 2000 }) || null;
    const level = riskLevel(residual.score);
    const nextReview = i.optDate('nextReviewOn') || addDays(assessedOn, reviewIntervalDays(level));
    const id = await withTransaction(async (conn) => {
      const h = await loadHazard(req, orgId, Number(req.params.id), conn);
      if (h.status === 'CLOSED') throw conflict('The hazard is closed');
      const r = await execute(
        `INSERT INTO safety_risk_assessments (hazard_id, assessed_on, likelihood, severity, risk_score, existing_controls, additional_controls,
           residual_likelihood, residual_severity, residual_score, next_review_on, assessed_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [h.id, assessedOn, inherent.likelihood, inherent.severity, inherent.score, existing, additional, residual.likelihood, residual.severity, residual.score,
          nextReview, req.auth!.userId, nowSql()], conn);
      const controls = [existing, additional].filter(Boolean).join('\n') || h.controls;
      await execute('UPDATE safety_hazards SET likelihood = ?, severity = ?, risk_score = ?, controls = ?, status = ?, updated_at = ? WHERE id = ?',
        [residual.likelihood, residual.severity, residual.score, controls, level === 'LOW' || level === 'MEDIUM' ? 'CONTROLLED' : 'OPEN', nowSql(), h.id], conn);
      await audit(req, { action: 'RISK_ASSESSMENT', entityType: 'safety_hazard', entityId: h.id, organizationId: orgId,
        before: { riskScore: h.risk_score }, after: { inherent: inherent.score, residual: residual.score, nextReview } }, conn);
      return r.insertId;
    });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM safety_risk_assessments WHERE id = ?', [id]))!));
  }),
);

// ------------------------------------------------------------ inspections (FR-SAF-002)
safetyRouter.get(
  '/safety/inspections',
  requirePerm('safety.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptSql(req, orgId, 'i');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE i.organization_id = ?${scope.sql}`;
    if (req.query.status) { where += ' AND i.status = ?'; params.push(String(req.query.status)); }
    const rows = await query(
      `SELECT i.*, d.name AS department_name, u.display_name AS inspector_name,
              (SELECT COUNT(*) FROM corrective_actions ca WHERE ca.source_type = 'INSPECTION' AND ca.source_id = i.id) AS actions
         FROM safety_inspections i LEFT JOIN departments d ON d.id = i.department_id LEFT JOIN users u ON u.id = i.inspector_id
         ${where} ORDER BY i.status = 'SCHEDULED' DESC, i.scheduled_on DESC LIMIT 1000`, params);
    res.json({ data: camelRows(rows) });
  }),
);

safetyRouter.post(
  '/safety/inspections',
  requirePerm('safety.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const departmentId = i.optInt('departmentId') || null;
    await checkDept(orgId, departmentId);
    const inspectorId = i.optInt('inspectorId') || req.auth!.userId;
    if (!(await queryOne('SELECT id FROM users WHERE id = ?', [inspectorId]))) throw badRequest('inspectorId does not exist');
    const v = { location: i.str('location', { max: 191 }), inspectionType: i.str('inspectionType', { max: 64 }), scheduledOn: i.date('scheduledOn') };
    const r = await execute(
      `INSERT INTO safety_inspections (organization_id, department_id, location, inspection_type, scheduled_on, inspector_id, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'SCHEDULED', ?, ?)`, [orgId, departmentId, v.location, v.inspectionType, v.scheduledOn, inspectorId, req.auth!.userId, nowSql()]);
    await audit(req, { action: 'CREATE', entityType: 'safety_inspection', entityId: r.insertId, organizationId: orgId, after: { departmentId, inspectorId, ...v } });
    if (inspectorId !== req.auth!.userId) {
      await notify([inspectorId], { organizationId: orgId, category: 'TASK', title: 'Safety inspection assigned to you', body: `${v.inspectionType}: ${v.location} on ${v.scheduledOn}`, link: '/safety' });
    }
    res.status(201).json(toCamel((await queryOne('SELECT * FROM safety_inspections WHERE id = ?', [r.insertId]))!));
  }),
);

safetyRouter.post(
  '/safety/inspections/:id/complete',
  requirePerm('safety.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const result = i.oneOf('result', ['PASS', 'PASS_WITH_FINDINGS', 'FAIL'] as const);
    const findings = i.optStr('findings', { max: 4000 }) || null;
    if (result !== 'PASS' && !findings) throw badRequest('findings: describe what was found');
    const n = await withTransaction(async (conn) => {
      const insp = await queryOne<any>('SELECT * FROM safety_inspections WHERE id = ? AND organization_id = ? FOR UPDATE', [req.params.id, orgId], conn);
      if (!insp) throw notFound('Inspection');
      assertDeptVisible(req, orgId, insp.department_id);
      if (insp.status !== 'SCHEDULED') throw conflict(`The inspection is ${insp.status.toLowerCase()}`);
      if (insp.scheduled_on > today()) throw conflict('The inspection is scheduled for a later date');
      await execute("UPDATE safety_inspections SET status = 'COMPLETED', result = ?, findings = ?, completed_at = ? WHERE id = ?", [result, findings, nowSql(), insp.id], conn);
      const count = await createActions(conn, req, orgId, 'INSPECTION', insp.id, i.raw('actions'));
      if (result === 'FAIL' && !count) throw badRequest('actions: a failed inspection needs at least one corrective action');
      await audit(req, { action: 'INSPECTION_COMPLETED', entityType: 'safety_inspection', entityId: insp.id, organizationId: orgId, after: { result, findings, actions: count } }, conn);
      return count;
    });
    res.json({ ok: true, actions: n });
  }),
);

safetyRouter.post(
  '/safety/inspections/:id/cancel',
  requirePerm('safety.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const insp = await queryOne<any>('SELECT * FROM safety_inspections WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!insp) throw notFound('Inspection');
    if (insp.status !== 'SCHEDULED') throw conflict(`The inspection is ${insp.status.toLowerCase()}`);
    await execute("UPDATE safety_inspections SET status = 'CANCELLED' WHERE id = ?", [insp.id]);
    await audit(req, { action: 'INSPECTION_CANCELLED', entityType: 'safety_inspection', entityId: insp.id, organizationId: orgId });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ incidents: accidents and near misses (FR-SAF-003..005)
safetyRouter.get(
  '/safety/incidents',
  requirePerm('safety.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptSql(req, orgId, 'i');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE i.organization_id = ?${scope.sql}`;
    if (req.query.type) { where += ' AND i.incident_type = ?'; params.push(String(req.query.type)); }
    if (req.query.status) { where += ' AND i.status = ?'; params.push(String(req.query.status)); }
    if (req.query.open === 'true') where += " AND i.status <> 'CLOSED'";
    if (req.query.from) { where += ' AND i.occurred_at >= ?'; params.push(`${req.query.from} 00:00:00`); }
    if (req.query.to) { where += ' AND i.occurred_at <= ?'; params.push(`${req.query.to} 23:59:59`); }
    const rows = await query(
      `SELECT i.id, i.incident_no, i.incident_type, i.occurred_at, i.location, i.severity, i.lost_days, i.status, i.department_id, d.name AS department_name,
              e.employee_no AS injured_employee_no, CONCAT(e.first_name, ' ', e.last_name) AS injured_name, u.display_name AS reported_by_name,
              (SELECT COUNT(*) FROM corrective_actions ca WHERE ca.source_type = 'INCIDENT' AND ca.source_id = i.id AND ca.status IN ('OPEN','DONE')) AS open_actions
         FROM safety_incidents i LEFT JOIN departments d ON d.id = i.department_id LEFT JOIN employees e ON e.id = i.injured_employee_id
         JOIN users u ON u.id = i.reported_by ${where} ORDER BY i.occurred_at DESC LIMIT 1000`, params);
    res.json({ data: camelRows(rows) });
  }),
);

safetyRouter.post(
  '/safety/incidents',
  requirePerm('safety.report'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const type = i.oneOf('incidentType', INCIDENT_TYPES);
    const occurredAt = i.datetime('occurredAt');
    if (occurredAt > nowSql()) throw badRequest('occurredAt cannot be in the future');
    const departmentId = i.optInt('departmentId') || null;
    await checkDept(orgId, departmentId);
    const injured = i.optInt('injuredEmployeeId') || null;
    if (injured && !(await queryOne('SELECT id FROM employees WHERE id = ? AND organization_id = ?', [injured, orgId]))) throw badRequest('injuredEmployeeId does not exist in this organization');
    if (type === 'NEAR_MISS' && injured) throw badRequest('A near miss has no injured person; record it as an accident');
    const hazardId = i.optInt('hazardId') || null;
    if (hazardId && !(await queryOne('SELECT id FROM safety_hazards WHERE id = ? AND organization_id = ?', [hazardId, orgId]))) throw badRequest('hazardId does not exist');
    const v = {
      location: i.str('location', { max: 191 }), description: i.str('description', { max: 4000 }),
      severity: i.optOneOf('severity', SEVERITIES) || 'MINOR', injuryType: i.optStr('injuryType', { max: 128 }) || null,
      lostDays: i.optInt('lostDays', { min: 0, max: 3650 }) || 0,
    };
    if (type === 'NEAR_MISS' && v.lostDays) throw badRequest('A near miss has no lost days');
    const id = await withTransaction(async (conn) => {
      const now = nowSql();
      const r = await execute(
        `INSERT INTO safety_incidents (organization_id, incident_no, incident_type, occurred_at, department_id, location, description, severity, injured_employee_id,
           injury_type, lost_days, hazard_id, status, reported_by, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'REPORTED', ?, 1, ?, ?)`,
        [orgId, `TMP-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, type, occurredAt, departmentId, v.location, v.description, v.severity, injured, v.injuryType,
          v.lostDays, hazardId, req.auth!.userId, now, now], conn);
      await execute('UPDATE safety_incidents SET incident_no = ? WHERE id = ?', [`INC-${occurredAt.slice(0, 4)}-${String(r.insertId).padStart(5, '0')}`, r.insertId], conn);
      await audit(req, { action: 'INCIDENT_REPORTED', entityType: 'safety_incident', entityId: r.insertId, organizationId: orgId,
        after: { type, occurredAt, departmentId, injured, hazardId, ...v } }, conn);
      return r.insertId;
    });
    const serious = v.severity === 'MAJOR' || v.severity === 'FATAL';
    const investigators = (await usersWithPermission(orgId, 'safety.investigate')).filter((u) => u !== req.auth!.userId);
    await notify(investigators, { organizationId: orgId, category: serious ? 'ALERT' : 'INFO',
      title: `${type === 'NEAR_MISS' ? 'Near miss' : 'Safety incident'} reported${serious ? ` (${v.severity.toLowerCase()})` : ''}`, body: `${v.location}: ${v.description.slice(0, 140)}`, link: '/safety' });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM safety_incidents WHERE id = ?', [id]))!));
  }),
);

async function loadIncident(req: Request, orgId: number, id: number, db: Db = getPool(), lock = false) {
  const inc = await queryOne<any>(`SELECT * FROM safety_incidents WHERE id = ? AND organization_id = ?${lock ? ' FOR UPDATE' : ''}`, [id, orgId], db);
  if (!inc) throw notFound('Incident');
  assertDeptVisible(req, orgId, inc.department_id);
  return inc;
}

safetyRouter.get(
  '/safety/incidents/:id',
  requirePerm('safety.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const inc = await loadIncident(req, orgId, Number(req.params.id));
    const [actions, people] = await Promise.all([
      query(`SELECT ca.*, u.display_name AS owner_name, cu.display_name AS completed_by_name, vu.display_name AS verified_by_name
               FROM corrective_actions ca LEFT JOIN users u ON u.id = ca.owner_user_id LEFT JOIN users cu ON cu.id = ca.completed_by
               LEFT JOIN users vu ON vu.id = ca.verified_by WHERE ca.source_type = 'INCIDENT' AND ca.source_id = ? ORDER BY ca.id`, [inc.id]),
      queryOne<any>(`SELECT e.employee_no, CONCAT(e.first_name, ' ', e.last_name) AS injured_name, d.name AS department_name, ru.display_name AS reported_by_name,
                            iu.display_name AS investigator_name, h.title AS hazard_title
                       FROM safety_incidents i LEFT JOIN employees e ON e.id = i.injured_employee_id LEFT JOIN departments d ON d.id = i.department_id
                       JOIN users ru ON ru.id = i.reported_by LEFT JOIN users iu ON iu.id = i.investigator_id LEFT JOIN safety_hazards h ON h.id = i.hazard_id WHERE i.id = ?`, [inc.id]),
    ]);
    res.json({ ...toCamel(inc), ...toCamel(people!), actions: camelRows(actions), recordable: isRecordable(inc.incident_type) });
  }),
);

safetyRouter.put(
  '/safety/incidents/:id',
  requirePerm('safety.investigate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await loadIncident(req, orgId, Number(req.params.id));
    if (before.status === 'CLOSED') throw conflict('The incident is closed');
    const i = input(req.body);
    const values: Record<string, unknown> = {};
    const set = (col: string, v: unknown) => { if (v !== undefined) values[col] = v; };
    set('severity', i.optOneOf('severity', SEVERITIES));
    set('lost_days', i.optInt('lostDays', { min: 0, max: 3650 }));
    set('injury_type', i.optStr('injuryType', { max: 128 }));
    set('description', i.optStr('description', { max: 4000 }));
    set('location', i.optStr('location', { max: 191 }));
    if (values.description === null || values.location === null) throw badRequest('description and location cannot be empty');
    if (before.incident_type === 'NEAR_MISS' && values.lost_days) throw badRequest('A near miss has no lost days');
    values.version = before.version + 1;
    values.updated_at = nowSql();
    const cols = Object.keys(values);
    const r = await execute(`UPDATE safety_incidents SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND version = ?`, [...cols.map((c) => values[c]), before.id, before.version]);
    if (!r.affectedRows) throw conflict('The incident changed in the meantime; reload and try again');
    const after = await queryOne('SELECT * FROM safety_incidents WHERE id = ?', [before.id]);
    await audit(req, { action: 'UPDATE', entityType: 'safety_incident', entityId: before.id, organizationId: orgId, before, after });
    res.json(toCamel(after!));
  }),
);

/** Investigation: root cause, findings and the corrective actions that follow (FR-SAF-005/006). */
safetyRouter.post(
  '/safety/incidents/:id/investigate',
  requirePerm('safety.investigate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const rootCause = i.str('rootCause', { max: 2000 });
    const findings = i.optStr('findings', { max: 4000 }) || null;
    await withTransaction(async (conn) => {
      const inc = await loadIncident(req, orgId, Number(req.params.id), conn, true);
      if (inc.status === 'CLOSED') throw conflict('The incident is closed');
      await createActions(conn, req, orgId, 'INCIDENT', inc.id, i.raw('actions'));
      const open = await queryOne<any>("SELECT COUNT(*) AS n FROM corrective_actions WHERE source_type = 'INCIDENT' AND source_id = ? AND status IN ('OPEN','DONE')", [inc.id], conn);
      const status = Number(open!.n) ? 'ACTION_REQUIRED' : 'UNDER_INVESTIGATION';
      await execute(
        `UPDATE safety_incidents SET root_cause = ?, investigation_findings = ?, investigator_id = ?, investigated_at = ?, status = ?, version = version + 1, updated_at = ?
          WHERE id = ?`, [rootCause, findings, req.auth!.userId, nowSql(), status, nowSql(), inc.id], conn);
      await audit(req, { action: 'INCIDENT_INVESTIGATED', entityType: 'safety_incident', entityId: inc.id, organizationId: orgId,
        before: { status: inc.status, rootCause: inc.root_cause }, after: { status, rootCause, findings } }, conn);
    });
    res.json(toCamel((await queryOne('SELECT * FROM safety_incidents WHERE id = ?', [req.params.id]))!));
  }),
);

safetyRouter.post(
  '/safety/incidents/:id/close',
  requirePerm('safety.investigate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    await withTransaction(async (conn) => {
      const inc = await loadIncident(req, orgId, Number(req.params.id), conn, true);
      const actions = await query<any>("SELECT status FROM corrective_actions WHERE source_type = 'INCIDENT' AND source_id = ?", [inc.id], conn);
      const block = closeBlocker(inc, actions.map((a) => a.status));
      if (block) throw conflict(block);
      await execute("UPDATE safety_incidents SET status = 'CLOSED', closed_by = ?, closed_at = ?, version = version + 1, updated_at = ? WHERE id = ?",
        [req.auth!.userId, nowSql(), nowSql(), inc.id], conn);
      await audit(req, { action: 'INCIDENT_CLOSED', entityType: 'safety_incident', entityId: inc.id, organizationId: orgId, before: { status: inc.status }, after: { status: 'CLOSED' } }, conn);
    });
    res.json({ ok: true });
  }),
);

/** What the current user has reported, so anyone can follow up on their own reports. */
safetyRouter.get(
  '/safety/my-reports',
  requirePerm('safety.report'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const [incidents, hazards, ppe] = await Promise.all([
      query('SELECT id, incident_no, incident_type, occurred_at, location, severity, status FROM safety_incidents WHERE organization_id = ? AND reported_by = ? ORDER BY occurred_at DESC LIMIT 100', [orgId, req.auth!.userId]),
      query('SELECT id, title, location, risk_score, status, created_at FROM safety_hazards WHERE organization_id = ? AND reported_by = ? ORDER BY created_at DESC LIMIT 100', [orgId, req.auth!.userId]),
      req.auth!.employeeId
        ? query(`SELECT pi.*, pe.name AS equipment_name FROM protective_equipment_issues pi JOIN protective_equipment pe ON pe.id = pi.equipment_id
                   WHERE pi.employee_id = ? AND pi.returned_on IS NULL ORDER BY pi.issued_on DESC`, [req.auth!.employeeId])
        : Promise.resolve([]),
    ]);
    res.json({ incidents: camelRows(incidents), hazards: camelRows(hazards).map(withLevel), equipment: camelRows(ppe as any[]) });
  }),
);

/** People an action or inspection can be assigned to: active users with access to this organization. */
safetyRouter.get(
  '/safety/assignees',
  requirePerm('safety.manage', 'safety.investigate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const rows = await query(
      `SELECT DISTINCT u.id, u.display_name, u.username FROM users u JOIN user_scope_assignments s ON s.user_id = u.id
        WHERE u.status = 'ACTIVE' AND (s.organization_id = ? OR s.organization_id IS NULL) ORDER BY u.display_name LIMIT 1000`, [orgId]);
    res.json({ data: camelRows(rows) });
  }),
);

// ------------------------------------------------------------ corrective actions (FR-SAF-006)
safetyRouter.get(
  '/safety/actions',
  requirePerm('safety.read', 'safety.report'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [orgId];
    let where = 'WHERE ca.organization_id = ?';
    // People without safety.read see only the actions assigned to them.
    if (!can(req, 'safety.read') || req.query.mine === 'true') { where += ' AND ca.owner_user_id = ?'; params.push(req.auth!.userId); }
    if (req.query.status) { where += ' AND ca.status = ?'; params.push(String(req.query.status)); }
    if (req.query.open === 'true') where += " AND ca.status IN ('OPEN','DONE')";
    if (req.query.overdue === 'true') where += " AND ca.status = 'OPEN' AND ca.due_date < UTC_DATE()";
    const rows = await query(
      `SELECT ca.*, u.display_name AS owner_name, cu.display_name AS completed_by_name,
              CASE ca.source_type WHEN 'INCIDENT' THEN (SELECT incident_no FROM safety_incidents WHERE id = ca.source_id)
                                  WHEN 'HAZARD' THEN (SELECT title FROM safety_hazards WHERE id = ca.source_id)
                                  ELSE (SELECT CONCAT(inspection_type, ': ', location) FROM safety_inspections WHERE id = ca.source_id) END AS source_label
         FROM corrective_actions ca LEFT JOIN users u ON u.id = ca.owner_user_id LEFT JOIN users cu ON cu.id = ca.completed_by
         ${where} ORDER BY FIELD(ca.status, 'OPEN', 'DONE', 'VERIFIED', 'CANCELLED'), ca.due_date LIMIT 1000`, params);
    res.json({ data: camelRows(rows).map((r: any) => ({ ...r, overdue: r.status === 'OPEN' && r.dueDate < today() })) });
  }),
);

safetyRouter.post(
  '/safety/actions',
  requirePerm('safety.manage', 'safety.investigate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const sourceType = i.oneOf('sourceType', ['INCIDENT', 'INSPECTION', 'HAZARD'] as const);
    const sourceId = i.int('sourceId');
    const table = { INCIDENT: 'safety_incidents', INSPECTION: 'safety_inspections', HAZARD: 'safety_hazards' }[sourceType];
    const src = await queryOne<any>(`SELECT * FROM ${table} WHERE id = ? AND organization_id = ?`, [sourceId, orgId]);
    if (!src) throw notFound(sourceType.toLowerCase());
    if (sourceType === 'INCIDENT' && src.status === 'CLOSED') throw conflict('The incident is closed');
    await withTransaction(async (conn) => {
      await createActions(conn, req, orgId, sourceType, sourceId, [req.body]);
      if (sourceType === 'INCIDENT' && src.root_cause) {
        await execute("UPDATE safety_incidents SET status = 'ACTION_REQUIRED', version = version + 1, updated_at = ? WHERE id = ?", [nowSql(), sourceId], conn);
      }
    });
    res.status(201).json({ ok: true });
  }),
);

async function loadAction(orgId: number, id: number, db: Db = getPool()) {
  const a = await queryOne<any>('SELECT * FROM corrective_actions WHERE id = ? AND organization_id = ? FOR UPDATE', [id, orgId], db);
  if (!a) throw notFound('Corrective action');
  return a;
}

/** After an action changes, an incident whose actions are all verified goes back to waiting for closure. */
async function syncIncidentStatus(conn: PoolConnection, a: any) {
  if (a.source_type !== 'INCIDENT') return;
  const open = await queryOne<any>("SELECT COUNT(*) AS n FROM corrective_actions WHERE source_type = 'INCIDENT' AND source_id = ? AND status IN ('OPEN','DONE')", [a.source_id], conn);
  await execute(`UPDATE safety_incidents SET status = ?, updated_at = ? WHERE id = ? AND status IN ('ACTION_REQUIRED','UNDER_INVESTIGATION') AND root_cause IS NOT NULL`,
    [Number(open!.n) ? 'ACTION_REQUIRED' : 'UNDER_INVESTIGATION', nowSql(), a.source_id], conn);
}

safetyRouter.post(
  '/safety/actions/:id/complete',
  requirePerm('safety.read', 'safety.report'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const note = input(req.body).str('note', { max: 1000 });
    await withTransaction(async (conn) => {
      const a = await loadAction(orgId, Number(req.params.id), conn);
      if (a.owner_user_id !== req.auth!.userId && !can(req, 'safety.manage')) throw forbidden('Only the action owner or a safety officer can complete it');
      if (a.status !== 'OPEN') throw conflict(`The action is ${a.status.toLowerCase()}`);
      await execute("UPDATE corrective_actions SET status = 'DONE', completion_note = ?, completed_by = ?, completed_at = ?, updated_at = ? WHERE id = ?",
        [note, req.auth!.userId, nowSql(), nowSql(), a.id], conn);
      await audit(req, { action: 'ACTION_COMPLETED', entityType: 'corrective_action', entityId: a.id, organizationId: orgId, after: { note } }, conn);
    });
    const verifiers = (await usersWithPermission(orgId, 'safety.investigate')).filter((u) => u !== req.auth!.userId);
    await notify(verifiers, { organizationId: orgId, category: 'APPROVAL', title: 'Corrective action ready to verify', body: note.slice(0, 140), link: '/safety' });
    res.json({ ok: true });
  }),
);

/** Verification by someone other than the person who did the work; or reopening it. */
safetyRouter.post(
  '/safety/actions/:id/verify',
  requirePerm('safety.investigate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const decision = i.oneOf('decision', ['VERIFIED', 'REOPENED'] as const);
    const note = i.optStr('note', { max: 1000 }) || null;
    if (decision === 'REOPENED' && !note) throw badRequest('note: say what still needs doing');
    await withTransaction(async (conn) => {
      const a = await loadAction(orgId, Number(req.params.id), conn);
      if (a.status !== 'DONE') throw conflict('Only completed actions can be verified');
      if (a.completed_by === req.auth!.userId) throw forbidden('Someone other than the person who completed the action must verify it');
      if (decision === 'VERIFIED') {
        await execute("UPDATE corrective_actions SET status = 'VERIFIED', verified_by = ?, verified_at = ?, updated_at = ? WHERE id = ?", [req.auth!.userId, nowSql(), nowSql(), a.id], conn);
      } else {
        await execute("UPDATE corrective_actions SET status = 'OPEN', completion_note = CONCAT(COALESCE(completion_note, ''), ?), completed_by = NULL, completed_at = NULL, updated_at = ? WHERE id = ?",
          [`\nReopened: ${note}`, nowSql(), a.id], conn);
      }
      await syncIncidentStatus(conn, a);
      await audit(req, { action: `ACTION_${decision}`, entityType: 'corrective_action', entityId: a.id, organizationId: orgId, before: { status: 'DONE' }, after: { decision, note } }, conn);
    });
    res.json({ ok: true });
  }),
);

safetyRouter.post(
  '/safety/actions/:id/cancel',
  requirePerm('safety.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const reason = input(req.body).str('reason', { max: 1000 });
    await withTransaction(async (conn) => {
      const a = await loadAction(orgId, Number(req.params.id), conn);
      if (a.status === 'VERIFIED' || a.status === 'CANCELLED') throw conflict(`The action is ${a.status.toLowerCase()}`);
      await execute("UPDATE corrective_actions SET status = 'CANCELLED', completion_note = ?, updated_at = ? WHERE id = ?", [`Cancelled: ${reason}`, nowSql(), a.id], conn);
      await syncIncidentStatus(conn, a);
      await audit(req, { action: 'ACTION_CANCELLED', entityType: 'corrective_action', entityId: a.id, organizationId: orgId, after: { reason } }, conn);
    });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ protective equipment (FR-SAF-007)
orgCrud(safetyRouter, {
  path: '/safety/equipment', table: 'protective_equipment', entity: 'protective_equipment', readPerm: 'safety.read', writePerm: 'safety.manage',
  hasStatus: true, defaults: { status: 'ACTIVE', stock_quantity: 0 }, search: ['code', 'name'], defaultSort: 'name',
  fields: [
    { col: 'code', key: 'code', type: 'str', required: true, max: 32 },
    { col: 'name', key: 'name', type: 'str', required: true, max: 191 },
    { col: 'category', key: 'category', type: 'str', max: 64 },
    { col: 'replacement_months', key: 'replacementMonths', type: 'int' },
    { col: 'stock_quantity', key: 'stockQuantity', type: 'int' },
  ],
});

safetyRouter.get(
  '/safety/equipment-issues',
  requirePerm('safety.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId, 'e');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE pi.organization_id = ?${scope.sql}`;
    if (req.query.employeeId) { where += ' AND pi.employee_id = ?'; params.push(Number(req.query.employeeId)); }
    if (req.query.due === 'true') where += ' AND pi.returned_on IS NULL AND pi.replace_by <= DATE_ADD(UTC_DATE(), INTERVAL 30 DAY)';
    if (req.query.current === 'true') where += ' AND pi.returned_on IS NULL';
    const rows = await query(
      `SELECT pi.*, pe.code AS equipment_code, pe.name AS equipment_name, e.employee_no, e.first_name, e.last_name, d.name AS department_name
         FROM protective_equipment_issues pi JOIN protective_equipment pe ON pe.id = pi.equipment_id JOIN employees e ON e.id = pi.employee_id
         LEFT JOIN departments d ON d.id = e.department_id ${where} ORDER BY pi.issued_on DESC, pi.id DESC LIMIT 2000`, params);
    res.json({ data: camelRows(rows) });
  }),
);

safetyRouter.post(
  '/safety/equipment-issues',
  requirePerm('safety.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const emp = await assertEmployeeInScope(req, orgId, i.int('employeeId'));
    if (emp.status !== 'ACTIVE') throw conflict('Equipment can only be issued to active employees');
    const quantity = i.optInt('quantity', { min: 1, max: 100 }) || 1;
    const issuedOn = i.optDate('issuedOn') || today();
    if (issuedOn > today()) throw badRequest('issuedOn cannot be in the future');
    const size = i.optStr('size', { max: 16 }) || null;
    const id = await withTransaction(async (conn) => {
      const eq = await queryOne<any>("SELECT * FROM protective_equipment WHERE id = ? AND organization_id = ? AND status = 'ACTIVE' FOR UPDATE", [i.int('equipmentId'), orgId], conn);
      if (!eq) throw notFound('Active equipment item');
      if (eq.stock_quantity < quantity) throw conflict(`Only ${eq.stock_quantity} ${eq.name} in stock`);
      const replaceBy = eq.replacement_months ? addMonths(issuedOn, eq.replacement_months) : null;
      await execute('UPDATE protective_equipment SET stock_quantity = stock_quantity - ?, updated_at = ? WHERE id = ?', [quantity, nowSql(), eq.id], conn);
      const r = await execute(
        `INSERT INTO protective_equipment_issues (organization_id, equipment_id, employee_id, quantity, size, issued_on, replace_by, issued_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [orgId, eq.id, emp.id, quantity, size, issuedOn, replaceBy, req.auth!.userId, nowSql()], conn);
      await audit(req, { action: 'PPE_ISSUED', entityType: 'employee', entityId: emp.id, organizationId: orgId, after: { equipment: eq.code, quantity, size, issuedOn, replaceBy } }, conn);
      return r.insertId;
    });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM protective_equipment_issues WHERE id = ?', [id]))!));
  }),
);

safetyRouter.post(
  '/safety/equipment-issues/:id/return',
  requirePerm('safety.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const returnedOn = i.optDate('returnedOn') || today();
    const restock = i.bool('restock', false);
    await withTransaction(async (conn) => {
      const pi = await queryOne<any>('SELECT * FROM protective_equipment_issues WHERE id = ? AND organization_id = ? FOR UPDATE', [req.params.id, orgId], conn);
      if (!pi) throw notFound('Equipment issue');
      if (pi.returned_on) throw conflict('Already returned');
      if (returnedOn < pi.issued_on) throw badRequest('returnedOn cannot be before the issue date');
      await execute('UPDATE protective_equipment_issues SET returned_on = ? WHERE id = ?', [returnedOn, pi.id], conn);
      if (restock) await execute('UPDATE protective_equipment SET stock_quantity = stock_quantity + ?, updated_at = ? WHERE id = ?', [pi.quantity, nowSql(), pi.equipment_id], conn);
      await audit(req, { action: 'PPE_RETURNED', entityType: 'employee', entityId: pi.employee_id, organizationId: orgId, after: { issueId: pi.id, returnedOn, restock } }, conn);
    });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ safety training coverage (FR-SAF-008)
async function safetyTrainingCoverage(req: Request, orgId: number) {
  const scope = deptFilterSql(req.auth!, orgId, 'e');
  const rows = await query<any>(
    `SELECT e.id, e.employee_no, e.first_name, e.last_name, d.name AS department_name,
            MAX(CASE WHEN c.status = 'VALID' AND (c.expires_on IS NULL OR c.expires_on >= UTC_DATE()) THEN COALESCE(c.expires_on, '9999-12-31') END) AS valid_until
       FROM employees e LEFT JOIN departments d ON d.id = e.department_id
       LEFT JOIN certifications c ON c.employee_id = e.id AND c.course_id IN (SELECT id FROM training_courses WHERE organization_id = ? AND category = 'SAFETY')
      WHERE e.organization_id = ? AND e.status = 'ACTIVE'${scope.sql} GROUP BY e.id ORDER BY e.last_name, e.first_name`, [orgId, orgId, ...scope.params]);
  const soon = addDays(today(), 60);
  const missing = rows.filter((r) => !r.valid_until);
  const expiring = rows.filter((r) => r.valid_until && r.valid_until !== '9999-12-31' && r.valid_until <= soon);
  return {
    employees: rows.length,
    covered: rows.length - missing.length,
    coverage: rows.length ? Math.round(((rows.length - missing.length) / rows.length) * 1000) / 10 : null,
    missing: camelRows(missing.map(({ valid_until: _v, ...r }) => r)),
    expiring: camelRows(expiring),
  };
}

safetyRouter.get(
  '/safety/training-coverage',
  requirePerm('safety.read'),
  ah(async (req, res) => res.json(await safetyTrainingCoverage(req, orgOf(req)))),
);

// ------------------------------------------------------------ report (FR-SAF-010, FR-REP-010)
safetyRouter.get(
  '/safety/report',
  requirePerm('safety.read', 'report.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const from = typeof req.query.from === 'string' ? req.query.from : addDays(today(), -365);
    const to = typeof req.query.to === 'string' ? req.query.to : today();
    const scope = deptSql(req, orgId, 'i');
    const range = [orgId, `${from} 00:00:00`, `${to} 23:59:59`, ...scope.params];
    const incidents = await query<any>(
      `SELECT i.incident_type, i.severity, i.lost_days, i.occurred_at, i.status, d.name AS department_name FROM safety_incidents i
         LEFT JOIN departments d ON d.id = i.department_id WHERE i.organization_id = ? AND i.occurred_at BETWEEN ? AND ?${scope.sql}`, range);
    const empScope = deptFilterSql(req.auth!, orgId, 'e');
    const hours = await queryOne<any>(
      `SELECT COALESCE(SUM(r.worked_minutes), 0) / 60 AS hours FROM attendance_records r JOIN employees e ON e.id = r.employee_id
        WHERE r.organization_id = ? AND r.work_date BETWEEN ? AND ?${empScope.sql}`, [orgId, from, to, ...empScope.params]);
    const hz = deptSql(req, orgId, 'h');
    const hazards = await query<any>(`SELECT h.risk_score FROM safety_hazards h WHERE h.organization_id = ? AND h.status <> 'CLOSED'${hz.sql}`, [orgId, ...hz.params]);
    const actions = await queryOne<any>(
      `SELECT SUM(status = 'OPEN') AS open, SUM(status = 'OPEN' AND due_date < UTC_DATE()) AS overdue, SUM(status = 'DONE') AS awaiting_verification
         FROM corrective_actions WHERE organization_id = ?`, [orgId]);
    const ins = deptSql(req, orgId, 'i');
    const inspections = await queryOne<any>(
      `SELECT SUM(i.status = 'COMPLETED') AS completed, SUM(i.result = 'FAIL') AS failed, SUM(i.status = 'SCHEDULED' AND i.scheduled_on < UTC_DATE()) AS overdue
         FROM safety_inspections i WHERE i.organization_id = ? AND i.scheduled_on BETWEEN ? AND ?${ins.sql}`, [orgId, from, to, ...ins.params]);

    const count = (key: string) => {
      const out: Record<string, number> = {};
      for (const r of incidents) out[r[key] || 'Unassigned'] = (out[r[key] || 'Unassigned'] || 0) + 1;
      return out;
    };
    const byMonth: Record<string, { month: string; accidents: number; nearMisses: number; other: number }> = {};
    for (const r of incidents) {
      const m = String(r.occurred_at).slice(0, 7);
      const row = byMonth[m] || (byMonth[m] = { month: m, accidents: 0, nearMisses: 0, other: 0 });
      if (r.incident_type === 'ACCIDENT') row.accidents++;
      else if (r.incident_type === 'NEAR_MISS') row.nearMisses++;
      else row.other++;
    }
    const recordable = incidents.filter((r) => isRecordable(r.incident_type));
    const lostTime = recordable.filter((r) => Number(r.lost_days) > 0);
    const hoursWorked = Math.round(Number(hours!.hours || 0));
    const levels: Record<string, number> = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
    for (const h of hazards) levels[riskLevel(Number(h.risk_score))]++;
    const coverage = await safetyTrainingCoverage(req, orgId);
    res.json({
      from, to,
      incidents: { total: incidents.length, open: incidents.filter((r) => r.status !== 'CLOSED').length, byType: count('incident_type'),
        bySeverity: count('severity'), byDepartment: count('department_name'), byMonth: Object.values(byMonth).sort((a, b) => a.month.localeCompare(b.month)) },
      recordableInjuries: recordable.length, lostTimeInjuries: lostTime.length, lostDays: incidents.reduce((a, r) => a + Number(r.lost_days || 0), 0),
      hoursWorked, rates: injuryRates(lostTime.length, recordable.length, hoursWorked),
      openHazards: levels,
      actions: { open: Number(actions!.open || 0), overdue: Number(actions!.overdue || 0), awaitingVerification: Number(actions!.awaiting_verification || 0) },
      inspections: { completed: Number(inspections!.completed || 0), failed: Number(inspections!.failed || 0), overdue: Number(inspections!.overdue || 0) },
      safetyTraining: { employees: coverage.employees, covered: coverage.covered, coverage: coverage.coverage, expiringSoon: coverage.expiring.length },
    });
  }),
);
