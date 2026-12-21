import { Router, Request } from 'express';
import { PoolConnection } from 'mysql2/promise';
import { ah, input, badRequest, notFound, conflict, forbidden } from '../core/http';
import { requirePerm, orgOf, can, deptScope, deptFilterSql, assertEmployeeInScope, assertActOnEmployee } from '../core/auth';
import { orgCrud, camelRows, toCamel } from '../core/crud';
import { audit, recordWorkflowAction } from '../core/audit';
import { notify, usersWithPermission } from '../core/realtime';
import { query, queryOne, execute, nowSql, withTransaction, Db, getPool } from '../db/pool';
import { achievementPct, scoreFromAchievement, weightProblem, overallScore, ratingFor, promotionProblem, Direction, RATINGS } from '../domain/performance';
import { targetRate } from '../domain/productivity';

export const performanceRouter = Router();
const today = () => new Date().toISOString().slice(0, 10);
const n = (v: unknown) => Number(v || 0);
const SOURCES = ['MANUAL', 'ATTENDANCE_RATE', 'PUNCTUALITY', 'PRODUCTIVITY', 'QUALITY', 'TRAINING_HOURS'] as const;

// ------------------------------------------------------------ KPI and competency library (FR-PER-002/003)
orgCrud(performanceRouter, {
  path: '/performance/indicators', table: 'performance_indicators', entity: 'performance_indicator', readPerm: 'performance.read', writePerm: 'performance.manage',
  hasStatus: true, defaults: { status: 'ACTIVE' }, search: ['code', 'name'], sort: { code: 'code', name: 'name', id: 'id' }, defaultSort: 'code',
  fields: [
    { col: 'code', key: 'code', type: 'str', required: true, max: 32 },
    { col: 'name', key: 'name', type: 'str', required: true, max: 191 },
    { col: 'kind', key: 'kind', type: 'enum', required: true, values: ['KPI', 'COMPETENCY'] },
    { col: 'description', key: 'description', type: 'str', max: 1000 },
    { col: 'unit', key: 'unit', type: 'str', max: 32 },
    { col: 'direction', key: 'direction', type: 'enum', required: true, values: ['HIGHER_BETTER', 'LOWER_BETTER'] },
    { col: 'source', key: 'source', type: 'enum', required: true, values: SOURCES },
    { col: 'default_target', key: 'defaultTarget', type: 'decimal' },
    { col: 'default_weight', key: 'defaultWeight', type: 'decimal', required: true },
  ],
});

// ------------------------------------------------------------ measured actuals (FR-PER-007)

/**
 * Measures an indicator for one employee over the cycle from data already in the system.
 * Returns null for manual indicators or when there is nothing to measure.
 */
async function measure(db: Db, source: string, employeeId: number, from: string, to: string): Promise<number | null> {
  const r2 = (x: number) => Math.round(x * 100) / 100;
  if (source === 'ATTENDANCE_RATE' || source === 'PUNCTUALITY') {
    const a = (await queryOne<any>(`SELECT SUM(status IN ('PRESENT','INCOMPLETE')) AS present, SUM(status = 'ABSENT') AS absent,
        SUM(status = 'PRESENT' AND late_minutes = 0) AS on_time FROM attendance_records WHERE employee_id = ? AND work_date BETWEEN ? AND ?`, [employeeId, from, to], db))!;
    if (source === 'ATTENDANCE_RATE') return n(a.present) + n(a.absent) ? r2((n(a.present) / (n(a.present) + n(a.absent))) * 100) : null;
    return n(a.present) ? r2((n(a.on_time) / n(a.present)) * 100) : null;
  }
  if (source === 'PRODUCTIVITY' || source === 'QUALITY') {
    const rows = await query<any>(`SELECT tp.minutes, tp.quantity, tp.rejected_quantity, wo.target_quantity, wo.standard_hours FROM task_progress tp
      JOIN tasks t ON t.id = tp.task_id LEFT JOIN work_orders wo ON wo.id = t.work_order_id
      WHERE tp.employee_id = ? AND tp.status = 'VERIFIED' AND tp.work_date BETWEEN ? AND ?`, [employeeId, from, to], db);
    if (source === 'QUALITY') {
      const q = rows.reduce((s, r) => s + n(r.quantity), 0);
      return q ? r2(((q - rows.reduce((s, r) => s + n(r.rejected_quantity), 0)) / q) * 100) : null;
    }
    let earned = 0; let minutes = 0;
    for (const r of rows) {
      const rate = targetRate(r.target_quantity, r.standard_hours);
      if (rate) { earned += (n(r.quantity) - n(r.rejected_quantity)) / rate; minutes += n(r.minutes); }
    }
    return minutes ? r2((earned / (minutes / 60)) * 100) : null;
  }
  if (source === 'TRAINING_HOURS') {
    const t = (await queryOne<any>(`SELECT COALESCE(SUM(c.duration_hours), 0) AS h FROM training_enrollments en JOIN training_sessions s ON s.id = en.session_id
      JOIN training_courses c ON c.id = s.course_id WHERE en.employee_id = ? AND en.status = 'ATTENDED' AND s.start_at BETWEEN ? AND ?`,
      [employeeId, `${from} 00:00:00`, `${to} 23:59:59`], db))!;
    return r2(n(t.h));
  }
  return null;
}

/** Refreshes the measured actuals and achievement of a review's items. */
export async function refreshMeasured(db: Db, review: any, cycle: any) {
  const items = await query<any>('SELECT * FROM performance_results WHERE review_id = ?', [review.id], db);
  const end = cycle.period_end < today() ? cycle.period_end : today();
  for (const it of items) {
    let actual = it.actual === null ? null : Number(it.actual);
    if (it.source !== 'MANUAL') actual = await measure(db, it.source, review.employee_id, cycle.period_start, end);
    const ach = it.kind === 'KPI' ? achievementPct(it.target, actual, it.direction as Direction) : null;
    await execute('UPDATE performance_results SET actual = ?, achievement_pct = ? WHERE id = ?', [actual, ach, it.id], db);
  }
}

// ------------------------------------------------------------ helpers
async function loadCycle(orgId: number, id: number, db: Db = getPool()) {
  const c = await queryOne<any>('SELECT * FROM performance_cycles WHERE id = ? AND organization_id = ?', [id, orgId], db);
  if (!c) throw notFound('Evaluation cycle');
  return c;
}

/** Who may see a review: the employee, the reviewer, or performance readers with the employee in scope. */
async function loadReview(req: Request, orgId: number, id: number, db: Db = getPool(), lock = false) {
  const r = await queryOne<any>(`SELECT r.*, e.department_id, e.first_name, e.last_name, e.employee_no FROM performance_reviews r
    JOIN employees e ON e.id = r.employee_id WHERE r.id = ? AND r.organization_id = ?${lock ? ' FOR UPDATE' : ''}`, [id, orgId], db);
  if (!r) throw notFound('Review');
  const self = req.auth!.employeeId === r.employee_id;
  const reviewer = r.reviewer_user_id === req.auth!.userId;
  if (!self && !reviewer) {
    if (!can(req, 'performance.read')) throw forbidden();
    const depts = deptScope(req.auth!, orgId);
    if (depts !== null && !depts.includes(r.department_id)) throw forbidden('Employee is outside your department scope');
  }
  return { r, self, reviewer };
}

/** The supervisor's user account, used as the default reviewer. */
async function defaultReviewer(db: Db, employee: any): Promise<number | null> {
  if (!employee.supervisor_id) return null;
  const u = await queryOne<any>("SELECT id FROM users WHERE employee_id = ? AND status = 'ACTIVE'", [employee.supervisor_id], db);
  return u ? u.id : null;
}

async function reviewDetail(db: Db, reviewId: number) {
  const r = (await queryOne<any>(`SELECT r.*, c.name AS cycle_name, c.period_start, c.period_end, c.self_assessment_due, c.review_due, c.status AS cycle_status,
      e.employee_no, e.first_name, e.last_name, d.name AS department_name, p.title AS position_title, u.display_name AS reviewer_name, pu.display_name AS promotion_decided_by_name
      FROM performance_reviews r JOIN performance_cycles c ON c.id = r.cycle_id JOIN employees e ON e.id = r.employee_id
      LEFT JOIN departments d ON d.id = e.department_id LEFT JOIN positions p ON p.id = e.position_id LEFT JOIN users u ON u.id = r.reviewer_user_id
      LEFT JOIN users pu ON pu.id = r.promotion_decided_by WHERE r.id = ?`, [reviewId], db))!;
  const items = await query<any>('SELECT * FROM performance_results WHERE review_id = ? ORDER BY kind DESC, id', [reviewId], db);
  const plans = await query('SELECT * FROM improvement_plans WHERE review_id = ? ORDER BY id', [reviewId], db);
  return {
    ...toCamel(r),
    items: items.map((it) => ({ ...toCamel(it), suggestedScore: scoreFromAchievement(it.achievement_pct === null ? null : Number(it.achievement_pct)) })),
    previewScore: overallScore(items),
    plans: camelRows(plans),
  };
}

// ------------------------------------------------------------ cycles (FR-PER-001)
performanceRouter.get(
  '/performance/cycles',
  requirePerm('performance.read', 'performance.review'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId, 'e');
    const rows = await query(
      `SELECT c.*,
              (SELECT COUNT(*) FROM performance_reviews r JOIN employees e ON e.id = r.employee_id WHERE r.cycle_id = c.id AND r.status <> 'CANCELLED'${scope.sql}) AS reviews,
              (SELECT COUNT(*) FROM performance_reviews r JOIN employees e ON e.id = r.employee_id WHERE r.cycle_id = c.id AND r.status IN ('COMPLETED','ACKNOWLEDGED')${scope.sql}) AS completed
         FROM performance_cycles c WHERE c.organization_id = ? ORDER BY c.period_end DESC LIMIT 200`, [...scope.params, ...scope.params, orgId]);
    res.json({ data: camelRows(rows) });
  }),
);

performanceRouter.post(
  '/performance/cycles',
  requirePerm('performance.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const v = { name: i.str('name', { max: 191 }), start: i.date('periodStart'), end: i.date('periodEnd'),
      selfDue: i.optDate('selfAssessmentDue') || null, reviewDue: i.optDate('reviewDue') || null };
    if (v.end < v.start) throw badRequest('periodEnd must be on or after periodStart');
    if (v.selfDue && v.reviewDue && v.reviewDue < v.selfDue) throw badRequest('reviewDue must be on or after selfAssessmentDue');
    const now = nowSql();
    const r = await execute(
      `INSERT INTO performance_cycles (organization_id, name, period_start, period_end, self_assessment_due, review_due, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?)`, [orgId, v.name, v.start, v.end, v.selfDue, v.reviewDue, req.auth!.userId, now, now]);
    await audit(req, { action: 'CREATE', entityType: 'performance_cycle', entityId: r.insertId, organizationId: orgId, after: v });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM performance_cycles WHERE id = ?', [r.insertId]))!));
  }),
);

performanceRouter.put(
  '/performance/cycles/:id',
  requirePerm('performance.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await loadCycle(orgId, Number(req.params.id));
    if (before.status === 'CLOSED') throw conflict('The cycle is closed');
    const i = input(req.body);
    const v: Record<string, unknown> = {};
    const set = (col: string, val: unknown) => { if (val !== undefined) v[col] = val; };
    set('name', i.optStr('name', { max: 191 }));
    set('period_start', i.optDate('periodStart'));
    set('period_end', i.optDate('periodEnd'));
    set('self_assessment_due', i.optDate('selfAssessmentDue'));
    set('review_due', i.optDate('reviewDue'));
    const status = i.optOneOf('status', ['OPEN', 'CLOSED'] as const);
    if (status === 'CLOSED') {
      if (!can(req, 'performance.approve')) throw forbidden('Closing a cycle needs performance approval rights');
      const open = await queryOne<any>("SELECT COUNT(*) AS n FROM performance_reviews WHERE cycle_id = ? AND status IN ('SELF_ASSESSMENT','SUPERVISOR_REVIEW')", [before.id]);
      if (n(open!.n)) throw conflict(`${open!.n} review(s) in this cycle are not completed; complete or cancel them first`);
      const promo = await queryOne<any>("SELECT COUNT(*) AS n FROM performance_reviews WHERE cycle_id = ? AND promotion_decision = 'PENDING'", [before.id]);
      if (n(promo!.n)) throw conflict(`${promo!.n} promotion recommendation(s) are waiting for a decision`);
    }
    if (status) v.status = status;
    if (v.name === null) throw badRequest('name cannot be empty');
    const start = (v.period_start as string) || before.period_start;
    const end = (v.period_end as string) || before.period_end;
    if (end < start) throw badRequest('periodEnd must be on or after periodStart');
    v.updated_at = nowSql();
    const cols = Object.keys(v);
    await execute(`UPDATE performance_cycles SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => v[c]), before.id]);
    const after = await queryOne('SELECT * FROM performance_cycles WHERE id = ?', [before.id]);
    await audit(req, { action: 'UPDATE', entityType: 'performance_cycle', entityId: before.id, organizationId: orgId, before, after });
    if (status === 'OPEN' && before.status === 'DRAFT') {
      const people = await query<any>(`SELECT u.id FROM performance_reviews r JOIN users u ON u.employee_id = r.employee_id WHERE r.cycle_id = ? AND r.status = 'SELF_ASSESSMENT'`, [before.id]);
      await notify(people.map((p) => p.id), { organizationId: orgId, category: 'TASK', title: 'Your performance self-assessment is open',
        body: `${before.name}${before.self_assessment_due ? `, due ${before.self_assessment_due}` : ''}`, link: '/self-service' });
    }
    res.json(toCamel(after!));
  }),
);

/** Starts reviews in a cycle for chosen employees, a department, or everyone active in scope. */
performanceRouter.post(
  '/performance/cycles/:id/reviews',
  requirePerm('performance.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const cycle = await loadCycle(orgId, Number(req.params.id));
    if (cycle.status === 'CLOSED') throw conflict('The cycle is closed');
    // Items: given explicitly, or every active indicator with a default weight.
    const rawItems = i.raw('items');
    let items: { indicator: any; weight: number; target: number | null }[];
    if (Array.isArray(rawItems) && rawItems.length) {
      items = [];
      for (const raw of rawItems) {
        const x = input(raw);
        const ind = await queryOne<any>("SELECT * FROM performance_indicators WHERE id = ? AND organization_id = ? AND status = 'ACTIVE'", [x.int('indicatorId'), orgId]);
        if (!ind) throw badRequest('items: indicatorId does not exist or is inactive');
        const t = x.optDecimal('target');
        items.push({ indicator: ind, weight: Number(x.decimal('weight', { min: 0 })), target: t === undefined || t === null ? (ind.default_target === null ? null : Number(ind.default_target)) : Number(t) });
      }
    } else {
      const inds = await query<any>("SELECT * FROM performance_indicators WHERE organization_id = ? AND status = 'ACTIVE' AND default_weight > 0 ORDER BY kind DESC, code", [orgId]);
      items = inds.map((ind) => ({ indicator: ind, weight: Number(ind.default_weight), target: ind.default_target === null ? null : Number(ind.default_target) }));
    }
    const wp = weightProblem(items);
    if (wp) throw badRequest(`${wp}. Adjust the default weights of the KPIs and competencies, or list the items with their weights.`);
    if (items.some((x) => x.indicator.kind === 'KPI' && x.target === null)) throw badRequest('Every KPI needs a target');

    let employeeIds: number[] = i.raw('employeeIds') ? i.intList('employeeIds') : [];
    const departmentId = i.optInt('departmentId') || null;
    if (!employeeIds.length) {
      const scope = deptFilterSql(req.auth!, orgId, 'e');
      const params: any[] = [orgId, ...scope.params];
      let where = `WHERE e.organization_id = ? AND e.status = 'ACTIVE'${scope.sql}`;
      if (departmentId) { where += ' AND e.department_id = ?'; params.push(departmentId); }
      // Only employees hired before the period ends can be reviewed for it.
      where += ' AND e.hire_date <= ?';
      params.push(cycle.period_end);
      employeeIds = (await query<any>(`SELECT e.id FROM employees e ${where}`, params)).map((r) => r.id);
    }
    if (!employeeIds.length) throw badRequest('No active employees match');
    const reviewerOverride = i.optInt('reviewerUserId') || null;
    const out = await withTransaction(async (conn) => {
      let created = 0; const skipped: string[] = []; const noReviewer: string[] = [];
      for (const empId of employeeIds) {
        const emp = await assertEmployeeInScope(req, orgId, empId);
        if (await queryOne('SELECT id FROM performance_reviews WHERE cycle_id = ? AND employee_id = ?', [cycle.id, empId], conn)) { skipped.push(emp.employee_no); continue; }
        let reviewer = reviewerOverride || (await defaultReviewer(conn, emp));
        const selfUser = await queryOne<any>('SELECT id FROM users WHERE employee_id = ?', [empId], conn);
        if (reviewer && selfUser && reviewer === selfUser.id) reviewer = null;
        if (!reviewer) noReviewer.push(emp.employee_no);
        const now = nowSql();
        const r = await execute(
          `INSERT INTO performance_reviews (organization_id, cycle_id, employee_id, reviewer_user_id, status, promotion_recommendation, version, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'SELF_ASSESSMENT', 'NONE', 1, ?, ?, ?)`, [orgId, cycle.id, empId, reviewer, req.auth!.userId, now, now], conn);
        for (const it of items) {
          await execute(`INSERT INTO performance_results (review_id, indicator_id, kind, name, unit, direction, source, weight, target) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [r.insertId, it.indicator.id, it.indicator.kind, it.indicator.name, it.indicator.unit, it.indicator.direction, it.indicator.source, it.weight,
              it.indicator.kind === 'KPI' ? it.target : null], conn);
        }
        await refreshMeasured(conn, { id: r.insertId, employee_id: empId }, cycle);
        created++;
      }
      await audit(req, { action: 'REVIEWS_STARTED', entityType: 'performance_cycle', entityId: cycle.id, organizationId: orgId, after: { created, skipped, noReviewer } }, conn);
      return { created, skipped, noReviewer };
    });
    res.status(201).json(out);
  }),
);

// ------------------------------------------------------------ reviews (FR-PER-004..008)
performanceRouter.get(
  '/performance/reviews',
  requirePerm('performance.read', 'performance.review'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [orgId];
    let where = 'WHERE r.organization_id = ?';
    if (!can(req, 'performance.read') || req.query.mine === 'true') { where += ' AND r.reviewer_user_id = ?'; params.push(req.auth!.userId); }
    else { const scope = deptFilterSql(req.auth!, orgId, 'e'); where += scope.sql; params.push(...scope.params); }
    if (req.query.cycleId) { where += ' AND r.cycle_id = ?'; params.push(Number(req.query.cycleId)); }
    if (req.query.status) { where += ' AND r.status = ?'; params.push(String(req.query.status)); }
    if (req.query.promotion === 'PENDING') where += " AND r.promotion_decision = 'PENDING'";
    const rows = await query(
      `SELECT r.id, r.cycle_id, r.employee_id, r.status, r.overall_score, r.rating, r.promotion_recommendation, r.promotion_decision, r.reviewer_user_id,
              r.self_submitted_at, r.reviewed_at, c.name AS cycle_name, c.review_due, e.employee_no, e.first_name, e.last_name, d.name AS department_name,
              u.display_name AS reviewer_name
         FROM performance_reviews r JOIN performance_cycles c ON c.id = r.cycle_id JOIN employees e ON e.id = r.employee_id
         LEFT JOIN departments d ON d.id = e.department_id LEFT JOIN users u ON u.id = r.reviewer_user_id
         ${where} ORDER BY FIELD(r.status, 'SUPERVISOR_REVIEW', 'SELF_ASSESSMENT', 'COMPLETED', 'ACKNOWLEDGED', 'CANCELLED'), e.last_name, e.first_name LIMIT 2000`, params);
    res.json({ data: camelRows(rows) });
  }),
);

performanceRouter.get(
  '/performance/reviews/:id',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const { r, self } = await loadReview(req, orgId, Number(req.params.id));
    const d: any = await reviewDetail(getPool(), r.id);
    // The employee sees the reviewer's scores and comments once the review is completed.
    if (self && !['COMPLETED', 'ACKNOWLEDGED'].includes(r.status) && r.reviewer_user_id !== req.auth!.userId) {
      d.items = d.items.map((it: any) => ({ ...it, reviewerScore: null }));
      for (const k of ['reviewerComment', 'strengths', 'developmentAreas', 'promotionRecommendation', 'promotionNote']) d[k] = null;
    }
    // Promotion recommendations are confidential to HR and the reviewer.
    if (self && !can(req, 'performance.approve')) { d.promotionRecommendation = null; d.promotionNote = null; d.promotionDecision = null; d.promotionDecisionNote = null; }
    res.json({ ...d, viewer: { self, reviewer: r.reviewer_user_id === req.auth!.userId } });
  }),
);

performanceRouter.post(
  '/performance/reviews/:id/reviewer',
  requirePerm('performance.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const reviewerUserId = input(req.body).int('reviewerUserId');
    const { r } = await loadReview(req, orgId, Number(req.params.id));
    if (!['SELF_ASSESSMENT', 'SUPERVISOR_REVIEW'].includes(r.status)) throw conflict(`The review is ${r.status.toLowerCase()}`);
    const u = await queryOne<any>("SELECT id, employee_id FROM users WHERE id = ? AND status = 'ACTIVE'", [reviewerUserId]);
    if (!u) throw badRequest('reviewerUserId does not exist');
    if (u.employee_id === r.employee_id) throw badRequest('Employees cannot review themselves');
    await execute('UPDATE performance_reviews SET reviewer_user_id = ?, version = version + 1, updated_at = ? WHERE id = ?', [u.id, nowSql(), r.id]);
    await audit(req, { action: 'REVIEWER_CHANGED', entityType: 'performance_review', entityId: r.id, organizationId: orgId, before: { reviewer: r.reviewer_user_id }, after: { reviewer: u.id } });
    res.json({ ok: true });
  }),
);

performanceRouter.post(
  '/performance/reviews/:id/measure',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const { r, reviewer } = await loadReview(req, orgId, Number(req.params.id));
    if (!reviewer && !can(req, 'performance.manage')) throw forbidden();
    if (!['SELF_ASSESSMENT', 'SUPERVISOR_REVIEW'].includes(r.status)) throw conflict(`The review is ${r.status.toLowerCase()}`);
    await refreshMeasured(getPool(), r, await loadCycle(orgId, r.cycle_id));
    res.json(await reviewDetail(getPool(), r.id));
  }),
);

/** Employee self-assessment (FR-PER-004): own scores and comments; submitting passes it to the reviewer. */
performanceRouter.post(
  '/performance/reviews/:id/self',
  requirePerm('self.service'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const submit = i.bool('submit', false);
    const out = await withTransaction(async (conn) => {
      const { r, self } = await loadReview(req, orgId, Number(req.params.id), conn, true);
      if (!self) throw forbidden('Only the employee can complete their own self-assessment');
      if (r.status !== 'SELF_ASSESSMENT') throw conflict('The self-assessment has already been submitted');
      const cycle = await loadCycle(orgId, r.cycle_id, conn);
      if (cycle.status !== 'OPEN') throw conflict('The evaluation cycle is not open yet');
      await saveScores(conn, r.id, i.raw('items'), 'self_score');
      const comment = i.optStr('comment', { max: 4000 });
      if (submit) {
        const missing = await queryOne<any>('SELECT COUNT(*) AS n FROM performance_results WHERE review_id = ? AND self_score IS NULL', [r.id], conn);
        if (n(missing!.n)) throw badRequest(`Score all items before submitting (${missing!.n} left)`);
      }
      await execute(`UPDATE performance_reviews SET self_comment = COALESCE(?, self_comment), status = ?, self_submitted_at = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        [comment === undefined ? null : comment, submit ? 'SUPERVISOR_REVIEW' : 'SELF_ASSESSMENT', submit ? nowSql() : null, nowSql(), r.id], conn);
      if (submit) await audit(req, { action: 'SELF_ASSESSMENT_SUBMITTED', entityType: 'performance_review', entityId: r.id, organizationId: orgId }, conn);
      return r;
    });
    if (submit && out.reviewer_user_id) {
      await notify([out.reviewer_user_id], { organizationId: orgId, category: 'TASK', title: 'Performance review ready for you',
        body: `${out.first_name} ${out.last_name} submitted their self-assessment`, link: '/performance' });
    }
    res.json(await reviewDetail(getPool(), out.id));
  }),
);

/** Saves 1-5 scores and comments for review items; `col` is self_score or reviewer_score. */
async function saveScores(conn: PoolConnection, reviewId: number, raw: unknown, col: 'self_score' | 'reviewer_score', extra = false) {
  if (raw === undefined || raw === null) return;
  if (!Array.isArray(raw)) throw badRequest('items: must be a list');
  for (const x of raw) {
    const it = input(x);
    const id = it.int('id');
    const row = await queryOne<any>('SELECT * FROM performance_results WHERE id = ? AND review_id = ?', [id, reviewId], conn);
    if (!row) throw badRequest(`items: ${id} is not part of this review`);
    const score = it.optInt('score', { min: 1, max: 5 });
    const values: Record<string, unknown> = {};
    if (score !== undefined) values[col] = score;
    if (col === 'reviewer_score') {
      const comment = it.optStr('comment', { max: 1000 });
      if (comment !== undefined) values.comment = comment;
    }
    if (extra) {
      // The reviewer may adjust targets and weights, and enter actuals for manual KPIs.
      const target = it.optDecimal('target');
      const weight = it.optDecimal('weight', { min: 0 });
      const actual = it.optDecimal('actual');
      if (target !== undefined && row.kind === 'KPI') values.target = target;
      if (weight !== undefined && weight !== null) values.weight = weight;
      if (actual !== undefined && row.source === 'MANUAL' && row.kind === 'KPI') values.actual = actual;
      const t = values.target !== undefined ? values.target : row.target;
      const a = values.actual !== undefined ? values.actual : row.actual;
      if (row.kind === 'KPI') values.achievement_pct = achievementPct(t as any, a as any, row.direction);
    }
    const cols = Object.keys(values);
    if (cols.length) await execute(`UPDATE performance_results SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => values[c]), id], conn);
  }
}

/** Supervisor evaluation (FR-PER-005/006/011): scores, comments, overall rating and any promotion recommendation. */
performanceRouter.post(
  '/performance/reviews/:id/evaluate',
  requirePerm('performance.review'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const submit = i.bool('submit', false);
    const out = await withTransaction(async (conn) => {
      const { r, self, reviewer } = await loadReview(req, orgId, Number(req.params.id), conn, true);
      if (self) throw forbidden('Employees cannot evaluate themselves');
      if (!reviewer) throw forbidden('Only the assigned reviewer can evaluate this review');
      const cycle = await loadCycle(orgId, r.cycle_id, conn);
      if (cycle.status !== 'OPEN') throw conflict('The evaluation cycle is not open');
      // The reviewer waits for the self-assessment until its due date has passed.
      if (r.status === 'SELF_ASSESSMENT' && !(cycle.self_assessment_due && cycle.self_assessment_due < today())) {
        throw conflict('The employee has not submitted their self-assessment yet');
      }
      if (!['SELF_ASSESSMENT', 'SUPERVISOR_REVIEW'].includes(r.status)) throw conflict(`The review is ${r.status.toLowerCase()}`);
      await saveScores(conn, r.id, i.raw('items'), 'reviewer_score', true);
      const v = {
        reviewer_comment: i.optStr('reviewerComment', { max: 4000 }), strengths: i.optStr('strengths', { max: 2000 }),
        development_areas: i.optStr('developmentAreas', { max: 2000 }),
        promotion_recommendation: i.optOneOf('promotionRecommendation', ['NONE', 'CONSIDER', 'RECOMMEND'] as const),
        promotion_note: i.optStr('promotionNote', { max: 1000 }),
      };
      const values: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v)) if (val !== undefined) values[k] = val;
      if (submit) {
        const items = await query<any>('SELECT * FROM performance_results WHERE review_id = ?', [r.id], conn);
        const wp = weightProblem(items);
        if (wp) throw badRequest(wp);
        const score = overallScore(items);
        if (score === null) throw badRequest('Score every item (KPIs without a measured result need a score)');
        const rating = ratingFor(score);
        const rec = (values.promotion_recommendation as string) || r.promotion_recommendation;
        const note = values.promotion_note !== undefined ? (values.promotion_note as string | null) : r.promotion_note;
        const pp = promotionProblem(rec, rating, note);
        if (pp) throw badRequest(pp);
        const comment = values.reviewer_comment !== undefined ? values.reviewer_comment : r.reviewer_comment;
        if (!comment) throw badRequest('reviewerComment: add an overall comment');
        Object.assign(values, { overall_score: score, rating, reviewed_at: nowSql(), status: 'COMPLETED', promotion_decision: rec === 'NONE' ? null : 'PENDING' });
      }
      values.version = r.version + 1;
      values.updated_at = nowSql();
      const cols = Object.keys(values);
      const u = await execute(`UPDATE performance_reviews SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND version = ?`, [...cols.map((c) => values[c]), r.id, r.version], conn);
      if (!u.affectedRows) throw conflict('The review changed in the meantime; reload and try again');
      if (submit) {
        await audit(req, { action: 'REVIEW_COMPLETED', entityType: 'performance_review', entityId: r.id, organizationId: orgId,
          after: { score: values.overall_score, rating: values.rating, promotion: values.promotion_recommendation || r.promotion_recommendation } }, conn);
      }
      return { r, promotion: submit && values.promotion_decision === 'PENDING' };
    });
    if (submit) {
      const u = await queryOne<any>('SELECT id FROM users WHERE employee_id = ?', [out.r.employee_id]);
      if (u) await notify([u.id], { organizationId: orgId, category: 'INFO', title: 'Your performance review is complete', body: 'Read it and acknowledge it in self-service', link: '/self-service' });
      if (out.promotion) {
        const hr = (await usersWithPermission(orgId, 'performance.approve')).filter((x) => x !== req.auth!.userId);
        await notify(hr, { organizationId: orgId, category: 'APPROVAL', title: 'Promotion recommendation to review', body: `${out.r.first_name} ${out.r.last_name}`, link: '/performance' });
      }
    }
    res.json(await reviewDetail(getPool(), out.r.id));
  }),
);

performanceRouter.post(
  '/performance/reviews/:id/acknowledge',
  requirePerm('self.service'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const comment = input(req.body).optStr('comment', { max: 2000 }) || null;
    const { r, self } = await loadReview(req, orgId, Number(req.params.id));
    if (!self) throw forbidden('Only the employee can acknowledge their review');
    if (r.status !== 'COMPLETED') throw conflict('Only a completed review can be acknowledged');
    await execute("UPDATE performance_reviews SET status = 'ACKNOWLEDGED', employee_comment = ?, acknowledged_at = ?, version = version + 1, updated_at = ? WHERE id = ?",
      [comment, nowSql(), nowSql(), r.id]);
    await audit(req, { action: 'REVIEW_ACKNOWLEDGED', entityType: 'performance_review', entityId: r.id, organizationId: orgId, after: { comment } });
    res.json({ ok: true });
  }),
);

/** Promotion decision (FR-PER-011): a person decides; the system only records the recommendation and decision. */
performanceRouter.post(
  '/performance/reviews/:id/promotion',
  requirePerm('performance.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const decision = i.oneOf('decision', ['ACCEPTED', 'REJECTED'] as const);
    const note = i.optStr('note', { max: 1000 }) || null;
    if (decision === 'REJECTED' && !note) throw badRequest('note: give the reason');
    await withTransaction(async (conn) => {
      const { r, self, reviewer } = await loadReview(req, orgId, Number(req.params.id), conn, true);
      if (self || reviewer) throw forbidden('The employee and the reviewer cannot decide this recommendation');
      if (r.promotion_decision !== 'PENDING') throw conflict('There is no pending promotion recommendation');
      await execute('UPDATE performance_reviews SET promotion_decision = ?, promotion_decided_by = ?, promotion_decided_at = ?, promotion_decision_note = ?, version = version + 1 WHERE id = ?',
        [decision, req.auth!.userId, nowSql(), note, r.id], conn);
      await recordWorkflowAction(conn, { organizationId: orgId, entityType: 'promotion_recommendation', entityId: r.id, requesterId: r.reviewer_user_id || r.created_by,
        approverId: req.auth!.userId, decision: decision === 'ACCEPTED' ? 'APPROVED' : 'REJECTED', comments: note, recordVersion: r.version + 1, workflowStatus: decision });
      await audit(req, { action: `PROMOTION_${decision}`, entityType: 'performance_review', entityId: r.id, organizationId: orgId, after: { note } }, conn);
    });
    res.json({ ok: true });
  }),
);

performanceRouter.post(
  '/performance/reviews/:id/cancel',
  requirePerm('performance.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const reason = input(req.body).str('reason', { max: 500 });
    const { r } = await loadReview(req, orgId, Number(req.params.id));
    if (!['SELF_ASSESSMENT', 'SUPERVISOR_REVIEW'].includes(r.status)) throw conflict(`The review is ${r.status.toLowerCase()}`);
    await execute("UPDATE performance_reviews SET status = 'CANCELLED', reviewer_comment = ?, version = version + 1, updated_at = ? WHERE id = ?", [`Cancelled: ${reason}`, nowSql(), r.id]);
    await audit(req, { action: 'REVIEW_CANCELLED', entityType: 'performance_review', entityId: r.id, organizationId: orgId, after: { reason } });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ improvement plans (FR-PER-010)
performanceRouter.get(
  '/performance/plans',
  requirePerm('performance.read', 'performance.review'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId, 'e');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE ip.organization_id = ?${scope.sql}`;
    if (!can(req, 'performance.read')) { where += ' AND ip.created_by = ?'; params.push(req.auth!.userId); }
    if (req.query.status) { where += ' AND ip.status = ?'; params.push(String(req.query.status)); }
    const rows = await query(
      `SELECT ip.*, e.employee_no, e.first_name, e.last_name, d.name AS department_name, u.display_name AS created_by_name
         FROM improvement_plans ip JOIN employees e ON e.id = ip.employee_id LEFT JOIN departments d ON d.id = e.department_id
         JOIN users u ON u.id = ip.created_by ${where} ORDER BY ip.status = 'ACTIVE' DESC, ip.review_date LIMIT 1000`, params);
    const t = today();
    res.json({ data: camelRows(rows).map((r: any) => ({ ...r, overdue: r.status === 'ACTIVE' && r.reviewDate < t })) });
  }),
);

performanceRouter.post(
  '/performance/plans',
  requirePerm('performance.review', 'performance.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const employeeId = i.int('employeeId');
    const reviewId = i.optInt('reviewId') || null;
    if (reviewId) {
      const { r, self } = await loadReview(req, orgId, reviewId);
      if (self) throw forbidden();
      if (r.employee_id !== employeeId) throw badRequest('reviewId belongs to another employee');
    } else {
      await assertEmployeeInScope(req, orgId, employeeId);
    }
    if (req.auth!.employeeId === employeeId) throw forbidden('You cannot create your own improvement plan');
    const v = { objective: i.str('objective', { max: 2000 }), actions: i.str('actions', { max: 4000 }), support: i.optStr('support', { max: 2000 }) || null,
      start: i.optDate('startDate') || today(), reviewDate: i.date('reviewDate') };
    if (v.reviewDate <= v.start) throw badRequest('reviewDate must be after startDate');
    const now = nowSql();
    const r = await execute(
      `INSERT INTO improvement_plans (organization_id, employee_id, review_id, objective, actions, support, start_date, review_date, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`, [orgId, employeeId, reviewId, v.objective, v.actions, v.support, v.start, v.reviewDate, req.auth!.userId, now, now]);
    await audit(req, { action: 'IMPROVEMENT_PLAN', entityType: 'employee', entityId: employeeId, organizationId: orgId, after: { planId: r.insertId, ...v } });
    const u = await queryOne<any>('SELECT id FROM users WHERE employee_id = ?', [employeeId]);
    if (u) await notify([u.id], { organizationId: orgId, category: 'INFO', title: 'An improvement plan was agreed with you', body: `Review on ${v.reviewDate}`, link: '/self-service' });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM improvement_plans WHERE id = ?', [r.insertId]))!));
  }),
);

performanceRouter.post(
  '/performance/plans/:id/close',
  requirePerm('performance.review', 'performance.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const status = i.oneOf('status', ['COMPLETED', 'CANCELLED'] as const);
    const outcome = i.str('outcome', { max: 2000 });
    const p = await queryOne<any>('SELECT * FROM improvement_plans WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!p) throw notFound('Improvement plan');
    await assertEmployeeInScope(req, orgId, p.employee_id);
    if (req.auth!.employeeId === p.employee_id) throw forbidden('You cannot close your own improvement plan');
    if (p.status !== 'ACTIVE') throw conflict(`The plan is ${p.status.toLowerCase()}`);
    await execute('UPDATE improvement_plans SET status = ?, outcome = ?, closed_by = ?, updated_at = ? WHERE id = ?', [status, outcome, req.auth!.userId, nowSql(), p.id]);
    await audit(req, { action: 'IMPROVEMENT_PLAN_CLOSED', entityType: 'employee', entityId: p.employee_id, organizationId: orgId, after: { planId: p.id, status, outcome } });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ history and self-service (FR-PER-008)
performanceRouter.get(
  '/performance/employees/:id',
  requirePerm('performance.read', 'self.service'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const emp = await assertActOnEmployee(req, orgId, Number(req.params.id), 'performance.read');
    const self = req.auth!.employeeId === emp.id;
    const [reviews, plans] = await Promise.all([
      query(`SELECT r.id, r.status, r.overall_score, r.rating, r.reviewed_at, r.acknowledged_at, ${self && !can(req, 'performance.approve') ? 'NULL' : 'r.promotion_recommendation'} AS promotion_recommendation,
                    ${self && !can(req, 'performance.approve') ? 'NULL' : 'r.promotion_decision'} AS promotion_decision,
                    c.name AS cycle_name, c.period_start, c.period_end, c.status AS cycle_status, u.display_name AS reviewer_name
               FROM performance_reviews r JOIN performance_cycles c ON c.id = r.cycle_id LEFT JOIN users u ON u.id = r.reviewer_user_id
              WHERE r.employee_id = ? AND r.status <> 'CANCELLED' ORDER BY c.period_end DESC`, [emp.id]),
      query('SELECT * FROM improvement_plans WHERE employee_id = ? ORDER BY start_date DESC', [emp.id]),
    ]);
    res.json({ reviews: camelRows(reviews).map((r: any) => (self && !['COMPLETED', 'ACKNOWLEDGED'].includes(r.status) ? { ...r, overallScore: null, rating: null } : r)),
      plans: camelRows(plans) });
  }),
);

/** For the signed-in user: reviews to self-assess or acknowledge, and reviews to evaluate as reviewer. */
performanceRouter.get(
  '/performance/my',
  requirePerm('self.service'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const [own, toReview] = await Promise.all([
      req.auth!.employeeId ? query(`SELECT r.id, r.status, r.overall_score, r.rating, c.name AS cycle_name, c.status AS cycle_status, c.self_assessment_due, c.period_end
          FROM performance_reviews r JOIN performance_cycles c ON c.id = r.cycle_id WHERE r.employee_id = ? AND r.organization_id = ? AND r.status <> 'CANCELLED'
         ORDER BY c.period_end DESC LIMIT 20`, [req.auth!.employeeId, orgId]) : Promise.resolve([]),
      query(`SELECT r.id, r.status, e.first_name, e.last_name, e.employee_no, c.name AS cycle_name, c.review_due FROM performance_reviews r
          JOIN performance_cycles c ON c.id = r.cycle_id JOIN employees e ON e.id = r.employee_id
         WHERE r.reviewer_user_id = ? AND r.organization_id = ? AND r.status IN ('SELF_ASSESSMENT','SUPERVISOR_REVIEW') AND c.status = 'OPEN' ORDER BY c.review_due, e.last_name`,
      [req.auth!.userId, orgId]),
    ]);
    res.json({
      own: camelRows(own as any[]).map((r: any) => (['COMPLETED', 'ACKNOWLEDGED'].includes(r.status) ? r : { ...r, overallScore: null, rating: null })),
      toReview: camelRows(toReview),
    });
  }),
);

// ------------------------------------------------------------ report (FR-PER-009)
performanceRouter.get(
  '/performance/report',
  requirePerm('performance.read', 'report.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId, 'e');
    let cycleId = Number(req.query.cycleId) || 0;
    if (!cycleId) {
      const latest = await queryOne<any>("SELECT id FROM performance_cycles WHERE organization_id = ? AND status <> 'DRAFT' ORDER BY period_end DESC LIMIT 1", [orgId]);
      if (!latest) return res.json({ cycle: null });
      cycleId = latest.id;
    }
    const cycle = await loadCycle(orgId, cycleId);
    const rows = await query<any>(`SELECT r.status, r.overall_score, r.rating, r.promotion_recommendation, r.promotion_decision, d.name AS department_name
      FROM performance_reviews r JOIN employees e ON e.id = r.employee_id LEFT JOIN departments d ON d.id = e.department_id
      WHERE r.cycle_id = ? AND r.status <> 'CANCELLED'${scope.sql}`, [cycleId, ...scope.params]);
    const kpis = await query<any>(`SELECT pr.name, AVG(pr.achievement_pct) AS achievement, COUNT(pr.achievement_pct) AS measured FROM performance_results pr
      JOIN performance_reviews r ON r.id = pr.review_id JOIN employees e ON e.id = r.employee_id
      WHERE r.cycle_id = ? AND r.status <> 'CANCELLED' AND pr.kind = 'KPI'${scope.sql} GROUP BY pr.name ORDER BY pr.name`, [cycleId, ...scope.params]);
    const done = rows.filter((r) => ['COMPLETED', 'ACKNOWLEDGED'].includes(r.status));
    const ratings: Record<string, number> = {};
    for (const k of RATINGS) ratings[k] = 0;
    for (const r of done) if (r.rating) ratings[r.rating]++;
    const depts: Record<string, number[]> = {};
    for (const r of done) (depts[r.department_name || 'Unassigned'] = depts[r.department_name || 'Unassigned'] || []).push(n(r.overall_score));
    const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null);
    res.json({
      cycle: toCamel(cycle),
      reviews: rows.length,
      byStatus: rows.reduce((o: Record<string, number>, r) => { o[r.status] = (o[r.status] || 0) + 1; return o; }, {}),
      completionPct: rows.length ? Math.round((done.length / rows.length) * 1000) / 10 : null,
      averageScore: avg(done.map((r) => n(r.overall_score))),
      ratings,
      byDepartment: Object.entries(depts).map(([name, xs]) => ({ name, reviews: xs.length, averageScore: avg(xs) })).sort((a, b) => a.name.localeCompare(b.name)),
      kpis: kpis.map((k) => ({ name: k.name, measured: n(k.measured), averageAchievementPct: k.achievement === null ? null : Math.round(Number(k.achievement) * 10) / 10 })),
      promotions: {
        recommended: rows.filter((r) => r.promotion_recommendation === 'RECOMMEND').length,
        considered: rows.filter((r) => r.promotion_recommendation === 'CONSIDER').length,
        pending: rows.filter((r) => r.promotion_decision === 'PENDING').length,
        accepted: rows.filter((r) => r.promotion_decision === 'ACCEPTED').length,
      },
    });
  }),
);
