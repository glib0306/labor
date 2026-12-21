import { Router, Request } from 'express';
import { PoolConnection } from 'mysql2/promise';
import { ah, input, badRequest, notFound, conflict, forbidden } from '../core/http';
import { requirePerm, orgOf, deptFilterSql, assertEmployeeInScope, assertActOnEmployee } from '../core/auth';
import { orgCrud, camelRows, toCamel } from '../core/crud';
import { audit, recordWorkflowAction } from '../core/audit';
import { notify, usersWithPermission } from '../core/realtime';
import { query, queryOne, execute, nowSql, withTransaction, Db } from '../db/pool';
import { certificateExpiry, certificateState, hasPassed, certificateNumber } from '../domain/training';
import { addDays } from '../domain/time';

export const trainingRouter = Router();
const today = () => new Date().toISOString().slice(0, 10);
const COURSE_CATEGORIES = ['INDUCTION', 'TECHNICAL', 'SAFETY', 'COMPLIANCE', 'SOFT_SKILLS', 'OTHER'] as const;

// ------------------------------------------------------------ courses (FR-TRN-001)
orgCrud(trainingRouter, {
  path: '/training/courses', table: 'training_courses', entity: 'training_course', readPerm: 'training.read', writePerm: 'training.manage',
  hasStatus: true, defaults: { status: 'ACTIVE' }, search: ['code', 'title'], sort: { code: 'code', title: 'title', id: 'id' }, defaultSort: 'title',
  fields: [
    { col: 'code', key: 'code', type: 'str', required: true, max: 32 },
    { col: 'title', key: 'title', type: 'str', required: true, max: 191 },
    { col: 'category', key: 'category', type: 'enum', required: true, values: COURSE_CATEGORIES },
    { col: 'description', key: 'description', type: 'str', max: 2000 },
    { col: 'duration_hours', key: 'durationHours', type: 'decimal', required: true },
    { col: 'pass_score', key: 'passScore', type: 'decimal' },
    { col: 'grants_skill', key: 'grantsSkill', type: 'str', max: 64 },
    { col: 'skill_level', key: 'skillLevel', type: 'int' },
    { col: 'validity_months', key: 'validityMonths', type: 'int' },
  ],
});

// ------------------------------------------------------------ sessions (FR-TRN-002)
const SESSION_COUNTS = `SUM(en.status = 'ENROLLED') AS enrolled, SUM(en.status = 'REQUESTED') AS requested,
  SUM(en.status = 'ATTENDED') AS attended, SUM(en.status = 'ABSENT') AS absent`;

trainingRouter.get(
  '/training/sessions',
  requirePerm('training.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [orgId];
    let where = 'WHERE s.organization_id = ?';
    if (req.query.from) { where += ' AND s.start_at >= ?'; params.push(`${req.query.from} 00:00:00`); }
    if (req.query.to) { where += ' AND s.start_at <= ?'; params.push(`${req.query.to} 23:59:59`); }
    if (req.query.courseId) { where += ' AND s.course_id = ?'; params.push(Number(req.query.courseId)); }
    if (req.query.status) { where += ' AND s.status = ?'; params.push(String(req.query.status)); }
    const rows = await query(
      `SELECT s.*, c.code AS course_code, c.title AS course_title, c.category, c.pass_score, ${SESSION_COUNTS}
         FROM training_sessions s JOIN training_courses c ON c.id = s.course_id LEFT JOIN training_enrollments en ON en.session_id = s.id
         ${where} GROUP BY s.id ORDER BY s.start_at DESC LIMIT 500`, params);
    res.json({ data: camelRows(rows).map(numCounts) });
  }),
);

function numCounts(r: any) {
  for (const k of ['enrolled', 'requested', 'attended', 'absent']) r[k] = Number(r[k] || 0);
  return r;
}

async function loadSession(orgId: number, id: number, db?: Db, lock = false): Promise<any> {
  const s = await queryOne<any>(
    `SELECT s.*, c.code AS course_code, c.title AS course_title, c.category, c.pass_score, c.grants_skill, c.skill_level, c.validity_months, c.duration_hours
       FROM training_sessions s JOIN training_courses c ON c.id = s.course_id WHERE s.id = ? AND s.organization_id = ?${lock ? ' FOR UPDATE' : ''}`,
    [id, orgId], db);
  if (!s) throw notFound('Training session');
  return s;
}

trainingRouter.post(
  '/training/sessions',
  requirePerm('training.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const courseId = i.int('courseId');
    const course = await queryOne<any>("SELECT id FROM training_courses WHERE id = ? AND organization_id = ? AND status = 'ACTIVE'", [courseId, orgId]);
    if (!course) throw notFound('Active course');
    const s = {
      startAt: i.datetime('startAt'), endAt: i.datetime('endAt'),
      location: i.optStr('location', { max: 191 }) || null, trainer: i.optStr('trainer', { max: 191 }) || null,
      capacity: i.int('capacity', { min: 1, max: 1000 }),
    };
    if (s.endAt <= s.startAt) throw badRequest('endAt must be after startAt');
    const now = nowSql();
    const r = await execute(
      `INSERT INTO training_sessions (organization_id, course_id, start_at, end_at, location, trainer, capacity, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'SCHEDULED', ?, ?, ?)`, [orgId, courseId, s.startAt, s.endAt, s.location, s.trainer, s.capacity, req.auth!.userId, now, now]);
    await audit(req, { action: 'CREATE', entityType: 'training_session', entityId: r.insertId, organizationId: orgId, after: { courseId, ...s } });
    res.status(201).json(toCamel(await loadSession(orgId, r.insertId)));
  }),
);

trainingRouter.put(
  '/training/sessions/:id',
  requirePerm('training.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await loadSession(orgId, Number(req.params.id));
    if (before.status !== 'SCHEDULED') throw conflict(`The session is ${before.status.toLowerCase()}`);
    const i = input(req.body);
    const values: Record<string, unknown> = {};
    if (i.raw('startAt') !== undefined) values.start_at = i.datetime('startAt');
    if (i.raw('endAt') !== undefined) values.end_at = i.datetime('endAt');
    for (const [col, key] of [['location', 'location'], ['trainer', 'trainer']]) { const v = i.optStr(key, { max: 191 }); if (v !== undefined) values[col] = v; }
    const cap = i.optInt('capacity', { min: 1, max: 1000 });
    if (cap) {
      const taken = await queryOne<any>("SELECT COUNT(*) AS n FROM training_enrollments WHERE session_id = ? AND status = 'ENROLLED'", [before.id]);
      if (cap < Number(taken!.n)) throw conflict(`${taken!.n} people are already enrolled`);
      values.capacity = cap;
    }
    if (i.raw('status') !== undefined) values.status = i.oneOf('status', ['CANCELLED'] as const);
    const start = (values.start_at as string) || before.start_at;
    const end = (values.end_at as string) || before.end_at;
    if (end <= start) throw badRequest('endAt must be after startAt');
    values.updated_at = nowSql();
    const cols = Object.keys(values);
    await execute(`UPDATE training_sessions SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => values[c]), before.id]);
    if (values.status === 'CANCELLED') {
      const affected = await query<any>(`SELECT u.id FROM training_enrollments en JOIN users u ON u.employee_id = en.employee_id
                                           WHERE en.session_id = ? AND en.status IN ('ENROLLED','REQUESTED')`, [before.id]);
      await execute("UPDATE training_enrollments SET status = 'CANCELLED' WHERE session_id = ? AND status IN ('ENROLLED','REQUESTED')", [before.id]);
      await notify(affected.map((u) => u.id), { organizationId: orgId, category: 'INFO', title: 'Training session cancelled',
        body: `${before.course_title} on ${String(before.start_at).slice(0, 16)} UTC`, link: '/self-service' });
    }
    const after = await loadSession(orgId, before.id);
    await audit(req, { action: 'UPDATE', entityType: 'training_session', entityId: before.id, organizationId: orgId, before, after });
    res.json(toCamel(after));
  }),
);

trainingRouter.get(
  '/training/sessions/:id',
  requirePerm('training.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const s = await loadSession(orgId, Number(req.params.id));
    const scope = deptFilterSql(req.auth!, orgId, 'e');
    const rows = await query(
      `SELECT en.*, e.employee_no, e.first_name, e.last_name, d.name AS department_name, r.score, r.passed, r.exam_date, c.id AS certificate_id, c.certificate_no
         FROM training_enrollments en JOIN employees e ON e.id = en.employee_id LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN training_results r ON r.enrollment_id = en.id LEFT JOIN certifications c ON c.enrollment_id = en.id
        WHERE en.session_id = ?${scope.sql} ORDER BY e.last_name, e.first_name`, [s.id, ...scope.params]);
    res.json({ ...toCamel(s), enrollments: camelRows(rows) });
  }),
);

// ------------------------------------------------------------ enrollment and requests (FR-TRN-003, SRS 4.15)
trainingRouter.post(
  '/training/sessions/:id/enrollments',
  requirePerm('training.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const ids = Array.from(new Set(input(req.body).intList('employeeIds')));
    if (!ids.length) throw badRequest('employeeIds: choose at least one employee');
    const out = await withTransaction(async (conn) => {
      const s = await loadSession(orgId, Number(req.params.id), conn, true);
      if (s.status !== 'SCHEDULED') throw conflict(`The session is ${s.status.toLowerCase()}`);
      const added: number[] = [];
      const skipped: { employeeId: number; reason: string }[] = [];
      let taken = Number((await queryOne<any>("SELECT COUNT(*) AS n FROM training_enrollments WHERE session_id = ? AND status = 'ENROLLED'", [s.id], conn))!.n);
      for (const empId of ids) {
        const emp = await assertEmployeeInScope(req, orgId, empId);
        if (emp.status !== 'ACTIVE') { skipped.push({ employeeId: empId, reason: 'not active' }); continue; }
        const ex = await queryOne<any>('SELECT * FROM training_enrollments WHERE session_id = ? AND employee_id = ?', [s.id, empId], conn);
        if (ex && ex.status !== 'CANCELLED' && ex.status !== 'REJECTED' && ex.status !== 'REQUESTED') { skipped.push({ employeeId: empId, reason: 'already enrolled' }); continue; }
        if (taken >= s.capacity) { skipped.push({ employeeId: empId, reason: 'session is full' }); continue; }
        if (ex) {
          await execute("UPDATE training_enrollments SET status = 'ENROLLED', decided_by = ?, decided_at = ?, version = version + 1 WHERE id = ?", [req.auth!.userId, nowSql(), ex.id], conn);
        } else {
          await execute(`INSERT INTO training_enrollments (session_id, employee_id, status, requested_by, decided_by, decided_at, version, created_at)
                         VALUES (?, ?, 'ENROLLED', ?, ?, ?, 1, ?)`, [s.id, empId, req.auth!.userId, req.auth!.userId, nowSql(), nowSql()], conn);
        }
        taken++;
        added.push(empId);
      }
      await audit(req, { action: 'TRAINING_ENROLL', entityType: 'training_session', entityId: s.id, organizationId: orgId, after: { added, skipped } }, conn);
      return { added, skipped, course: s.course_title, startAt: s.start_at };
    });
    const users = out.added.length ? await query<any>(`SELECT id FROM users WHERE employee_id IN (${out.added.map(() => '?').join(',')})`, out.added) : [];
    await notify(users.map((u) => u.id), { organizationId: orgId, category: 'INFO', title: 'You are enrolled in training',
      body: `${out.course} on ${String(out.startAt).slice(0, 16)} UTC`, link: '/self-service' });
    res.json({ added: out.added.length, skipped: out.skipped });
  }),
);

/** Training request: an employee asks for a place (self-service), or a training manager raises it for someone. */
trainingRouter.post(
  '/training/sessions/:id/request',
  requirePerm('self.service', 'training.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const employeeId = i.optInt('employeeId') || req.auth!.employeeId;
    if (!employeeId) throw badRequest('employeeId is required');
    const emp = await assertActOnEmployee(req, orgId, employeeId, 'training.manage');
    const id = await withTransaction(async (conn) => {
      const s = await loadSession(orgId, Number(req.params.id), conn, true);
      if (s.status !== 'SCHEDULED' || s.start_at <= nowSql()) throw conflict('This session is no longer open for requests');
      const ex = await queryOne<any>('SELECT * FROM training_enrollments WHERE session_id = ? AND employee_id = ?', [s.id, emp.id], conn);
      if (ex && !['CANCELLED', 'REJECTED'].includes(ex.status)) throw conflict(`Already ${ex.status.toLowerCase()} for this session`);
      if (ex) {
        await execute("UPDATE training_enrollments SET status = 'REQUESTED', requested_by = ?, decided_by = NULL, decided_at = NULL, version = version + 1 WHERE id = ?",
          [req.auth!.userId, ex.id], conn);
        return ex.id;
      }
      const r = await execute(`INSERT INTO training_enrollments (session_id, employee_id, status, requested_by, version, created_at) VALUES (?, ?, 'REQUESTED', ?, 1, ?)`,
        [s.id, emp.id, req.auth!.userId, nowSql()], conn);
      await audit(req, { action: 'TRAINING_REQUEST', entityType: 'training_session', entityId: s.id, organizationId: orgId, after: { employeeId: emp.id } }, conn);
      return r.insertId;
    });
    const managers = (await usersWithPermission(orgId, 'training.manage')).filter((u) => u !== req.auth!.userId);
    await notify(managers, { organizationId: orgId, category: 'APPROVAL', title: 'Training request to review', body: `${emp.first_name} ${emp.last_name}`, link: '/training' });
    res.status(201).json({ id, status: 'REQUESTED' });
  }),
);

trainingRouter.post(
  '/training/enrollments/:id/decide',
  requirePerm('training.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const decision = i.oneOf('decision', ['APPROVED', 'REJECTED'] as const);
    const comment = i.optStr('comment', { max: 500 }) || null;
    const result = await withTransaction(async (conn) => {
      const en = await queryOne<any>('SELECT * FROM training_enrollments WHERE id = ? FOR UPDATE', [req.params.id], conn);
      if (!en) throw notFound('Training request');
      const s = await loadSession(orgId, en.session_id, conn, true);
      await assertEmployeeInScope(req, orgId, en.employee_id);
      if (en.status !== 'REQUESTED') throw conflict(`The request is already ${en.status.toLowerCase()}`);
      if (en.requested_by === req.auth!.userId || req.auth!.employeeId === en.employee_id) throw forbidden('You cannot decide your own training request');
      if (decision === 'APPROVED') {
        if (s.status !== 'SCHEDULED') throw conflict(`The session is ${s.status.toLowerCase()}`);
        const taken = await queryOne<any>("SELECT COUNT(*) AS n FROM training_enrollments WHERE session_id = ? AND status = 'ENROLLED'", [s.id], conn);
        if (Number(taken!.n) >= s.capacity) throw conflict('The session is full');
      }
      const status = decision === 'APPROVED' ? 'ENROLLED' : 'REJECTED';
      await execute('UPDATE training_enrollments SET status = ?, decided_by = ?, decided_at = ?, version = version + 1 WHERE id = ?', [status, req.auth!.userId, nowSql(), en.id], conn);
      await recordWorkflowAction(conn, { organizationId: orgId, entityType: 'training_request', entityId: en.id, requesterId: en.requested_by,
        approverId: req.auth!.userId, decision, comments: comment, recordVersion: en.version + 1, workflowStatus: status });
      await audit(req, { action: `TRAINING_REQUEST_${decision}`, entityType: 'training_enrollment', entityId: en.id, organizationId: orgId,
        before: { status: 'REQUESTED' }, after: { status, comment } }, conn);
      return { en, s, status };
    });
    const u = await queryOne<any>('SELECT id FROM users WHERE employee_id = ?', [result.en.employee_id]);
    await notify([result.en.requested_by, u ? u.id : 0].filter((x, k, arr) => x && arr.indexOf(x) === k), { organizationId: orgId, category: 'APPROVAL',
      title: `Training request ${decision.toLowerCase()}`, body: `${result.s.course_title}${comment ? `: ${comment}` : ''}`, link: '/self-service' });
    res.json({ id: result.en.id, status: result.status });
  }),
);

trainingRouter.post(
  '/training/enrollments/:id/cancel',
  requirePerm('self.service', 'training.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const en = await queryOne<any>('SELECT * FROM training_enrollments WHERE id = ?', [req.params.id]);
    if (!en) throw notFound('Enrollment');
    const s = await loadSession(orgId, en.session_id);
    await assertActOnEmployee(req, orgId, en.employee_id, 'training.manage');
    if (!['REQUESTED', 'ENROLLED'].includes(en.status)) throw conflict(`The enrollment is ${en.status.toLowerCase()}`);
    if (s.start_at <= nowSql()) throw conflict('The session has already started');
    await execute("UPDATE training_enrollments SET status = 'CANCELLED', version = version + 1 WHERE id = ?", [en.id]);
    await audit(req, { action: 'TRAINING_CANCEL', entityType: 'training_enrollment', entityId: en.id, organizationId: orgId, before: { status: en.status } });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ attendance and results (FR-TRN-004..007)
trainingRouter.post(
  '/training/sessions/:id/attendance',
  requirePerm('training.record'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const records = input(req.body).raw('records');
    if (!Array.isArray(records) || !records.length) throw badRequest('records: give at least one { enrollmentId, attended }');
    const n = await withTransaction(async (conn) => {
      const s = await loadSession(orgId, Number(req.params.id), conn, true);
      if (s.status === 'CANCELLED') throw conflict('The session was cancelled');
      if (s.start_at > nowSql()) throw conflict('Attendance can be recorded once the session has started');
      let count = 0;
      for (const rec of records) {
        const r = input(rec);
        const enrollmentId = r.int('enrollmentId');
        const attended = r.bool('attended');
        const en = await queryOne<any>('SELECT * FROM training_enrollments WHERE id = ? AND session_id = ? FOR UPDATE', [enrollmentId, s.id], conn);
        if (!en) throw notFound(`Enrollment ${enrollmentId}`);
        if (!['ENROLLED', 'ATTENDED', 'ABSENT'].includes(en.status)) throw conflict(`Enrollment ${enrollmentId} is ${en.status.toLowerCase()}`);
        const hasResult = await queryOne('SELECT id FROM training_results WHERE enrollment_id = ?', [en.id], conn);
        if (hasResult && !attended) throw conflict(`Enrollment ${enrollmentId} already has an examination result`);
        await execute('UPDATE training_enrollments SET status = ?, attendance_marked_by = ?, attendance_marked_at = ?, version = version + 1 WHERE id = ?',
          [attended ? 'ATTENDED' : 'ABSENT', req.auth!.userId, nowSql(), en.id], conn);
        count++;
      }
      await audit(req, { action: 'TRAINING_ATTENDANCE', entityType: 'training_session', entityId: s.id, organizationId: orgId, after: { records } }, conn);
      return count;
    });
    res.json({ updated: n });
  }),
);

/** Issues a certificate and, when the course grants a skill, renews that skill until the certificate expires. */
async function issueCertificate(conn: PoolConnection, req: Request, orgId: number, c: {
  employeeId: number; courseId: number | null; enrollmentId: number | null; courseCode: string; title: string; issuer: string | null;
  issuedOn: string; expiresOn: string | null; skillCode: string | null; skillLevel: number | null;
}): Promise<number> {
  const r = await execute(
    `INSERT INTO certifications (organization_id, employee_id, course_id, enrollment_id, certificate_no, title, issuer, issued_on, expires_on, skill_code, status, issued_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'VALID', ?, ?)`,
    [orgId, c.employeeId, c.courseId, c.enrollmentId, `TMP-${c.employeeId}-${Date.now()}-${Math.random()}`.slice(0, 48), c.title, c.issuer, c.issuedOn, c.expiresOn,
      c.skillCode, req.auth!.userId, nowSql()], conn);
  const no = certificateNumber(c.courseCode, c.issuedOn, r.insertId);
  await execute('UPDATE certifications SET certificate_no = ? WHERE id = ?', [no, r.insertId], conn);
  if (c.skillCode) await refreshSkill(conn, c.employeeId, c.skillCode, c.skillLevel || 1);
  await audit(req, { action: 'CERTIFICATE_ISSUED', entityType: 'employee', entityId: c.employeeId, organizationId: orgId,
    after: { certificateNo: no, title: c.title, expiresOn: c.expiresOn, skill: c.skillCode } }, conn);
  return r.insertId;
}

/**
 * Sets an employee's skill validity from their valid certificates for it (FR-TRN-009).
 * No valid certificate left means the skill lapses (certified until yesterday), which
 * the scheduler and roster optimizer already enforce.
 */
async function refreshSkill(conn: PoolConnection, employeeId: number, skill: string, level: number | null) {
  const certs = await query<any>("SELECT expires_on FROM certifications WHERE employee_id = ? AND skill_code = ? AND status = 'VALID'", [employeeId, skill], conn);
  let until: string | null;
  if (!certs.length) until = addDays(today(), -1);
  else if (certs.some((c) => !c.expires_on)) until = null;
  else until = certs.map((c) => c.expires_on as string).sort().pop()!;
  await execute(
    `INSERT INTO employee_skills (employee_id, skill_code, level, certified_until) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE level = GREATEST(level, VALUES(level)), certified_until = VALUES(certified_until)`,
    [employeeId, skill, level || 1, until], conn);
}

trainingRouter.post(
  '/training/enrollments/:id/result',
  requirePerm('training.record'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const examDate = i.optDate('examDate') || today();
    const score = i.optDecimal('score', { scale: 2, min: 0 }) || null;
    if (score !== null && Number(score) > 100) throw badRequest('score: must be between 0 and 100');
    const notes = i.optStr('notes', { max: 500 }) || null;
    const out = await withTransaction(async (conn) => {
      const en = await queryOne<any>('SELECT * FROM training_enrollments WHERE id = ? FOR UPDATE', [req.params.id], conn);
      if (!en) throw notFound('Enrollment');
      const s = await loadSession(orgId, en.session_id, conn);
      await assertEmployeeInScope(req, orgId, en.employee_id);
      if (en.status !== 'ATTENDED') throw conflict('Record attendance first: results are only for people who attended');
      if (s.pass_score !== null && score === null) throw badRequest(`score is required: ${s.course_title} has a pass score of ${s.pass_score}`);
      if (await queryOne('SELECT id FROM training_results WHERE enrollment_id = ?', [en.id], conn)) throw conflict('A result is already recorded for this enrollment');
      const passed = hasPassed(score, s.pass_score);
      await execute('INSERT INTO training_results (enrollment_id, exam_date, score, passed, notes, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [en.id, examDate, score, passed ? 1 : 0, notes, req.auth!.userId, nowSql()], conn);
      await audit(req, { action: 'TRAINING_RESULT', entityType: 'training_enrollment', entityId: en.id, organizationId: orgId, after: { examDate, score, passed } }, conn);
      let certificateId: number | null = null;
      if (passed) {
        certificateId = await issueCertificate(conn, req, orgId, {
          employeeId: en.employee_id, courseId: s.course_id, enrollmentId: en.id, courseCode: s.course_code, title: s.course_title, issuer: null,
          issuedOn: examDate, expiresOn: certificateExpiry(examDate, s.validity_months), skillCode: s.grants_skill, skillLevel: s.skill_level,
        });
      }
      return { passed, certificateId, employeeId: en.employee_id, course: s.course_title };
    });
    const u = await queryOne<any>('SELECT id FROM users WHERE employee_id = ?', [out.employeeId]);
    if (u) await notify([u.id], { organizationId: orgId, category: 'INFO', title: out.passed ? 'Training passed: certificate issued' : 'Training result recorded',
      body: out.course, link: '/self-service' });
    res.status(201).json(out);
  }),
);

trainingRouter.post(
  '/training/sessions/:id/complete',
  requirePerm('training.record'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const s = await loadSession(orgId, Number(req.params.id));
    if (s.status !== 'SCHEDULED') throw conflict(`The session is ${s.status.toLowerCase()}`);
    if (s.end_at > nowSql()) throw conflict('The session has not ended yet');
    const unmarked = await queryOne<any>("SELECT COUNT(*) AS n FROM training_enrollments WHERE session_id = ? AND status = 'ENROLLED'", [s.id]);
    if (Number(unmarked!.n)) throw conflict(`Mark attendance for the ${unmarked!.n} enrolled participant(s) first`);
    await execute("UPDATE training_enrollments SET status = 'REJECTED', decided_by = ?, decided_at = ? WHERE session_id = ? AND status = 'REQUESTED'",
      [req.auth!.userId, nowSql(), s.id]);
    await execute("UPDATE training_sessions SET status = 'COMPLETED', updated_at = ? WHERE id = ?", [nowSql(), s.id]);
    await audit(req, { action: 'TRAINING_SESSION_COMPLETE', entityType: 'training_session', entityId: s.id, organizationId: orgId });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ certificates (FR-TRN-007/008)
trainingRouter.get(
  '/training/certificates',
  requirePerm('training.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId, 'e');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE c.organization_id = ?${scope.sql}`;
    if (req.query.employeeId) { where += ' AND c.employee_id = ?'; params.push(Number(req.query.employeeId)); }
    if (req.query.skill) { where += ' AND c.skill_code = ?'; params.push(String(req.query.skill)); }
    const rows = await query<any>(
      `SELECT c.*, e.employee_no, e.first_name, e.last_name, e.status AS employee_status, d.name AS department_name
         FROM certifications c JOIN employees e ON e.id = c.employee_id LEFT JOIN departments d ON d.id = e.department_id
         ${where} ORDER BY c.expires_on IS NULL, c.expires_on, c.id DESC LIMIT 2000`, params);
    const t = today();
    let data = rows.map((r) => ({ ...toCamel(r), state: certificateState(r, t) }));
    if (typeof req.query.state === 'string' && req.query.state) data = data.filter((r) => r.state === req.query.state);
    res.json({ data });
  }),
);

/** External certificates (licences, outside courses) recorded by hand. */
trainingRouter.post(
  '/training/certificates',
  requirePerm('training.record'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const emp = await assertEmployeeInScope(req, orgId, i.int('employeeId'));
    const c = {
      title: i.str('title', { max: 191 }), issuer: i.optStr('issuer', { max: 191 }) || null,
      issuedOn: i.date('issuedOn'), expiresOn: i.optDate('expiresOn') || null,
      skillCode: (i.optStr('skillCode', { max: 64 }) || '').toUpperCase() || null, skillLevel: i.optInt('skillLevel', { min: 1, max: 5 }) || 1,
    };
    if (c.issuedOn > today()) throw badRequest('issuedOn cannot be in the future');
    if (c.expiresOn && c.expiresOn < c.issuedOn) throw badRequest('expiresOn must be on or after issuedOn');
    const id = await withTransaction((conn) => issueCertificate(conn, req, orgId, { employeeId: emp.id, courseId: null, enrollmentId: null, courseCode: 'EXT', ...c }));
    res.status(201).json(toCamel((await queryOne('SELECT * FROM certifications WHERE id = ?', [id]))!));
  }),
);

trainingRouter.post(
  '/training/certificates/:id/revoke',
  requirePerm('training.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const reason = input(req.body).str('reason', { max: 500 });
    await withTransaction(async (conn) => {
      const c = await queryOne<any>('SELECT * FROM certifications WHERE id = ? AND organization_id = ? FOR UPDATE', [req.params.id, orgId], conn);
      if (!c) throw notFound('Certificate');
      await assertEmployeeInScope(req, orgId, c.employee_id);
      if (c.status === 'REVOKED') throw conflict('The certificate is already revoked');
      await execute("UPDATE certifications SET status = 'REVOKED', revoked_reason = ? WHERE id = ?", [reason, c.id], conn);
      if (c.skill_code) await refreshSkill(conn, c.employee_id, c.skill_code, null);
      await audit(req, { action: 'CERTIFICATE_REVOKED', entityType: 'employee', entityId: c.employee_id, organizationId: orgId,
        before: { certificateNo: c.certificate_no, status: 'VALID' }, after: { status: 'REVOKED', reason } }, conn);
    });
    res.json({ ok: true });
  }),
);

/** Data for the printable certificate. */
trainingRouter.get(
  '/training/certificates/:id/print',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const c = await queryOne<any>(
      `SELECT c.*, e.first_name, e.last_name, e.employee_no, o.name AS organization_name, co.duration_hours, r.score, u.display_name AS issued_by_name
         FROM certifications c JOIN employees e ON e.id = c.employee_id JOIN organizations o ON o.id = c.organization_id
         LEFT JOIN training_courses co ON co.id = c.course_id LEFT JOIN training_results r ON r.enrollment_id = c.enrollment_id
         JOIN users u ON u.id = c.issued_by WHERE c.id = ? AND c.organization_id = ?`, [req.params.id, orgId]);
    if (!c) throw notFound('Certificate');
    await assertActOnEmployee(req, orgId, c.employee_id, 'training.read');
    res.json({ ...toCamel(c), state: certificateState(c, today()) });
  }),
);

// ------------------------------------------------------------ employee view and self-service
async function employeeTraining(employeeId: number) {
  const [enrollments, certificates] = await Promise.all([
    query(`SELECT en.id, en.status, s.id AS session_id, s.start_at, s.end_at, s.location, c.code AS course_code, c.title AS course_title,
                  r.score, r.passed FROM training_enrollments en JOIN training_sessions s ON s.id = en.session_id
             JOIN training_courses c ON c.id = s.course_id LEFT JOIN training_results r ON r.enrollment_id = en.id
            WHERE en.employee_id = ? ORDER BY s.start_at DESC LIMIT 200`, [employeeId]),
    query<any>('SELECT * FROM certifications WHERE employee_id = ? ORDER BY issued_on DESC', [employeeId]),
  ]);
  const t = today();
  return { enrollments: camelRows(enrollments), certificates: certificates.map((c) => ({ ...toCamel(c), state: certificateState(c, t) })) };
}

trainingRouter.get(
  '/training/employees/:id',
  requirePerm('training.read', 'self.service'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const emp = await assertActOnEmployee(req, orgId, Number(req.params.id), 'training.read');
    res.json(await employeeTraining(emp.id));
  }),
);

/** Upcoming sessions an employee can ask to join, with their own status for each. */
trainingRouter.get(
  '/training/catalog',
  requirePerm('self.service', 'training.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const rows = await query(
      `SELECT s.id, s.start_at, s.end_at, s.location, s.trainer, s.capacity, c.code AS course_code, c.title AS course_title, c.category, c.duration_hours,
              (SELECT COUNT(*) FROM training_enrollments x WHERE x.session_id = s.id AND x.status = 'ENROLLED') AS enrolled,
              (SELECT x.status FROM training_enrollments x WHERE x.session_id = s.id AND x.employee_id = ?) AS my_status,
              (SELECT x.id FROM training_enrollments x WHERE x.session_id = s.id AND x.employee_id = ?) AS my_enrollment_id
         FROM training_sessions s JOIN training_courses c ON c.id = s.course_id
        WHERE s.organization_id = ? AND s.status = 'SCHEDULED' AND s.start_at > UTC_TIMESTAMP() ORDER BY s.start_at LIMIT 100`,
      [req.auth!.employeeId || 0, req.auth!.employeeId || 0, orgId]);
    res.json({ data: camelRows(rows) });
  }),
);

// ------------------------------------------------------------ report (FR-TRN-010, FR-REP-009)
trainingRouter.get(
  '/training/report',
  requirePerm('training.read', 'report.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const from = typeof req.query.from === 'string' ? req.query.from : addDays(today(), -365);
    const to = typeof req.query.to === 'string' ? req.query.to : today();
    const scope = deptFilterSql(req.auth!, orgId, 'e');
    const p = [orgId, `${from} 00:00:00`, `${to} 23:59:59`, ...scope.params];
    const byCourse = await query<any>(
      `SELECT c.code, c.title, c.category, COUNT(DISTINCT s.id) AS sessions, SUM(en.status IN ('ATTENDED','ABSENT')) AS marked,
              SUM(en.status = 'ATTENDED') AS attended, SUM(r.passed = 1) AS passed, SUM(r.id IS NOT NULL) AS examined,
              SUM(CASE WHEN en.status = 'ATTENDED' THEN c.duration_hours ELSE 0 END) AS hours
         FROM training_sessions s JOIN training_courses c ON c.id = s.course_id
         JOIN training_enrollments en ON en.session_id = s.id JOIN employees e ON e.id = en.employee_id
         LEFT JOIN training_results r ON r.enrollment_id = en.id
        WHERE s.organization_id = ? AND s.start_at BETWEEN ? AND ? AND s.status <> 'CANCELLED'${scope.sql}
        GROUP BY c.id ORDER BY c.title`, p);
    const certs = await query<any>(
      `SELECT c.status, c.expires_on FROM certifications c JOIN employees e ON e.id = c.employee_id
        WHERE c.organization_id = ? AND e.status = 'ACTIVE'${scope.sql}`, [orgId, ...scope.params]);
    const t = today();
    const states: Record<string, number> = { VALID: 0, EXPIRING: 0, EXPIRED: 0, REVOKED: 0 };
    for (const c of certs) states[certificateState(c, t)]++;
    const pending = await queryOne<any>(
      `SELECT COUNT(*) AS n FROM training_enrollments en JOIN training_sessions s ON s.id = en.session_id JOIN employees e ON e.id = en.employee_id
        WHERE s.organization_id = ? AND en.status = 'REQUESTED'${scope.sql}`, [orgId, ...scope.params]);
    const sum = (k: string) => byCourse.reduce((a, r) => a + Number(r[k] || 0), 0);
    const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
    res.json({
      from, to,
      courses: byCourse.map((r) => ({ code: r.code, title: r.title, category: r.category, sessions: Number(r.sessions), attended: Number(r.attended),
        attendanceRate: pct(Number(r.attended), Number(r.marked)), passRate: pct(Number(r.passed), Number(r.examined)), hours: Number(r.hours || 0) })),
      totals: { sessions: sum('sessions'), attended: sum('attended'), hours: Math.round(sum('hours') * 10) / 10,
        attendanceRate: pct(sum('attended'), sum('marked')), passRate: pct(sum('passed'), sum('examined')) },
      certificates: states,
      pendingRequests: Number(pending!.n),
    });
  }),
);
