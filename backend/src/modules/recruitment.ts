import { Router, Request } from 'express';
import { PoolConnection } from 'mysql2/promise';
import { ah, input, badRequest, notFound, conflict, forbidden } from '../core/http';
import { requirePerm, orgOf, can, deptScope, deptFilterSql } from '../core/auth';
import { camelRows, toCamel } from '../core/crud';
import { audit, recordWorkflowAction } from '../core/audit';
import { notify, usersWithPermission } from '../core/realtime';
import { encryptField, decryptField, maskValue } from '../core/crypto';
import { detectDocument, cleanFileName, saveEncrypted, readEncrypted, decodeUpload } from '../core/files';
import { query, queryOne, execute, nowSql, withTransaction, Db, getPool } from '../db/pool';
import { STAGES, Stage, SYSTEM_STAGES, canMove, isClosed, selectionBlocker, summarizeEvaluations, ONBOARDING_TASKS } from '../domain/recruitment';
import { addDays } from '../domain/time';
import { CATEGORIES, insertEmployee } from './employees';

export const recruitmentRouter = Router();
const today = () => new Date().toISOString().slice(0, 10);

// ------------------------------------------------------------ helpers

/** Department restriction for recruitment records: users limited to departments see only theirs. */
function assertDeptInScope(req: Request, orgId: number, departmentId: number) {
  const depts = deptScope(req.auth!, orgId);
  if (depts !== null && !depts.includes(departmentId)) throw forbidden('Department is outside your scope');
}

async function loadApplication(req: Request, orgId: number, id: number, db: Db = getPool(), lock = false): Promise<any> {
  const a = await queryOne<any>(
    `SELECT a.*, v.department_id, v.title AS vacancy_title, v.code AS vacancy_code, v.position_id AS vacancy_position_id,
            v.employment_category AS vacancy_category, v.status AS vacancy_status
       FROM applications a JOIN vacancies v ON v.id = a.vacancy_id WHERE a.id = ? AND a.organization_id = ?${lock ? ' FOR UPDATE' : ''}`,
    [id, orgId], db);
  if (!a) throw notFound('Application');
  assertDeptInScope(req, orgId, a.department_id);
  return a;
}

async function addEvent(db: Db, applicationId: number, from: string | null, to: string, note: string | null, userId: number) {
  await execute('INSERT INTO application_events (application_id, from_stage, to_stage, note, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [applicationId, from, to, note, userId, nowSql()], db);
}

/** Moves an application to a new stage with an optimistic version check and a history event. */
async function moveStage(db: Db, req: Request, app: any, to: Stage, note: string | null, extra: Record<string, unknown> = {}) {
  if (!canMove(app.stage, to)) throw conflict(`An application cannot move from ${app.stage} to ${to}`);
  const cols = Object.keys(extra);
  const r = await execute(
    `UPDATE applications SET stage = ?, version = version + 1, updated_at = ?${cols.map((c) => `, ${c} = ?`).join('')} WHERE id = ? AND version = ?`,
    [to, nowSql(), ...cols.map((c) => extra[c]), app.id, app.version], db);
  if (!r.affectedRows) throw conflict('The application changed in the meantime; reload and try again');
  await addEvent(db, app.id, app.stage, to, note, req.auth!.userId);
  await audit(req, { action: 'APPLICATION_STAGE', entityType: 'application', entityId: app.id, organizationId: app.organization_id,
    before: { stage: app.stage }, after: { stage: to, note, ...extra } }, db);
  app.stage = to;
  app.version += 1;
}

function presentApplicant(req: Request, row: any) {
  const out: any = toCamel(row);
  delete out.nationalIdEnc;
  const clear = row.national_id_enc ? decryptField(row.national_id_enc) : null;
  out.nationalId = clear && can(req, 'employee.sensitive.read') ? clear : clear ? maskValue(clear) : null;
  return out;
}

// ------------------------------------------------------------ recruitment requests (FR-REC-001/002)
recruitmentRouter.get(
  '/recruitment/requests',
  requirePerm('recruitment.read', 'recruitment.request'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId, 'r');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE r.organization_id = ?${scope.sql}`;
    if (req.query.status) { where += ' AND r.status = ?'; params.push(String(req.query.status)); }
    const rows = await query(
      `SELECT r.*, d.name AS department_name, p.title AS position_title, u.display_name AS requested_by_name, du.display_name AS decided_by_name,
              (SELECT COUNT(*) FROM vacancies v WHERE v.request_id = r.id) AS vacancies
         FROM recruitment_requests r JOIN departments d ON d.id = r.department_id LEFT JOIN positions p ON p.id = r.position_id
         JOIN users u ON u.id = r.requested_by LEFT JOIN users du ON du.id = r.decided_by
         ${where} ORDER BY r.created_at DESC LIMIT 500`, params);
    res.json({ data: camelRows(rows) });
  }),
);

recruitmentRouter.post(
  '/recruitment/requests',
  requirePerm('recruitment.request'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const departmentId = i.int('departmentId');
    assertDeptInScope(req, orgId, departmentId);
    const dept = await queryOne<any>('SELECT id, name FROM departments WHERE id = ? AND organization_id = ?', [departmentId, orgId]);
    if (!dept) throw badRequest('departmentId does not exist in this organization');
    const positionId = i.optInt('positionId') || null;
    if (positionId && !(await queryOne('SELECT id FROM positions WHERE id = ? AND organization_id = ?', [positionId, orgId]))) {
      throw badRequest('positionId does not exist in this organization');
    }
    const v = {
      title: i.str('title', { max: 191 }),
      headcount: i.int('headcount', { min: 1, max: 500 }),
      category: i.oneOf('employmentCategory', CATEGORIES),
      justification: i.optStr('justification', { max: 2000 }) || null,
      neededBy: i.optDate('neededBy') || null,
    };
    const now = nowSql();
    const r = await execute(
      `INSERT INTO recruitment_requests (organization_id, department_id, position_id, title, headcount, employment_category, justification, needed_by,
         status, requested_by, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, 1, ?, ?)`,
      [orgId, departmentId, positionId, v.title, v.headcount, v.category, v.justification, v.neededBy, req.auth!.userId, now, now]);
    await audit(req, { action: 'CREATE', entityType: 'recruitment_request', entityId: r.insertId, organizationId: orgId, after: { departmentId, positionId, ...v } });
    const approvers = (await usersWithPermission(orgId, 'recruitment.approve')).filter((u) => u !== req.auth!.userId);
    await notify(approvers, { organizationId: orgId, category: 'APPROVAL', title: 'Recruitment request to review',
      body: `${dept.name}: ${v.headcount} x ${v.title}`, link: '/recruitment' });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM recruitment_requests WHERE id = ?', [r.insertId]))!));
  }),
);

recruitmentRouter.post(
  '/recruitment/requests/:id/decide',
  requirePerm('recruitment.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const decision = i.oneOf('decision', ['APPROVED', 'REJECTED'] as const);
    const comment = i.optStr('comment', { max: 500 }) || null;
    if (decision === 'REJECTED' && !comment) throw badRequest('comment: give a reason when rejecting');
    const r = await queryOne<any>('SELECT * FROM recruitment_requests WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!r) throw notFound('Recruitment request');
    assertDeptInScope(req, orgId, r.department_id);
    if (r.status !== 'PENDING') throw conflict(`Request is already ${r.status.toLowerCase()}`);
    if (r.requested_by === req.auth!.userId) throw forbidden('You cannot decide a request you raised');
    await withTransaction(async (conn) => {
      const u = await execute(
        "UPDATE recruitment_requests SET status = ?, decided_by = ?, decided_at = ?, decision_comment = ?, version = version + 1, updated_at = ? WHERE id = ? AND status = 'PENDING'",
        [decision, req.auth!.userId, nowSql(), comment, nowSql(), r.id], conn);
      if (!u.affectedRows) throw conflict('Request was already decided');
      await recordWorkflowAction(conn, { organizationId: orgId, entityType: 'recruitment_request', entityId: r.id, requesterId: r.requested_by,
        approverId: req.auth!.userId, decision, comments: comment, recordVersion: r.version + 1, workflowStatus: decision });
      await audit(req, { action: `RECRUITMENT_REQUEST_${decision}`, entityType: 'recruitment_request', entityId: r.id, organizationId: orgId,
        before: { status: 'PENDING' }, after: { status: decision, comment } }, conn);
    });
    await notify([r.requested_by], { organizationId: orgId, category: 'APPROVAL', title: `Recruitment request ${decision.toLowerCase()}`,
      body: `${r.title}${comment ? `: ${comment}` : ''}`, link: '/recruitment' });
    res.json(toCamel((await queryOne('SELECT * FROM recruitment_requests WHERE id = ?', [r.id]))!));
  }),
);

recruitmentRouter.post(
  '/recruitment/requests/:id/cancel',
  requirePerm('recruitment.request', 'recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const r = await queryOne<any>('SELECT * FROM recruitment_requests WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!r) throw notFound('Recruitment request');
    if (r.requested_by !== req.auth!.userId && !can(req, 'recruitment.manage')) throw forbidden('Only the requester or recruitment can cancel this request');
    if (r.status !== 'PENDING' && r.status !== 'APPROVED') throw conflict(`Request is already ${r.status.toLowerCase()}`);
    const open = await queryOne<any>("SELECT id FROM vacancies WHERE request_id = ? AND status = 'OPEN' LIMIT 1", [r.id]);
    if (open) throw conflict('Close or cancel the vacancies opened for this request first');
    await execute("UPDATE recruitment_requests SET status = 'CANCELLED', version = version + 1, updated_at = ? WHERE id = ?", [nowSql(), r.id]);
    await audit(req, { action: 'RECRUITMENT_REQUEST_CANCEL', entityType: 'recruitment_request', entityId: r.id, organizationId: orgId, before: { status: r.status } });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ vacancies (FR-REC-003)
const STAGE_COUNTS = STAGES.map((s) => `SUM(a.stage = '${s}') AS n_${s.toLowerCase()}`).join(', ');

recruitmentRouter.get(
  '/recruitment/vacancies',
  requirePerm('recruitment.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId, 'v');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE v.organization_id = ?${scope.sql}`;
    if (req.query.status) { where += ' AND v.status = ?'; params.push(String(req.query.status)); }
    const rows = await query<any>(
      `SELECT v.*, d.name AS department_name, p.title AS position_title, COUNT(a.id) AS applications, ${STAGE_COUNTS}
         FROM vacancies v JOIN departments d ON d.id = v.department_id LEFT JOIN positions p ON p.id = v.position_id
         LEFT JOIN applications a ON a.vacancy_id = v.id ${where} GROUP BY v.id ORDER BY v.status = 'OPEN' DESC, v.created_at DESC LIMIT 500`, params);
    res.json({
      data: rows.map((r) => {
        const stages: Record<string, number> = {};
        const plain: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(r)) {
          if (k.startsWith('n_')) stages[k.slice(2).toUpperCase()] = Number(v || 0);
          else plain[k] = v;
        }
        return { ...toCamel(plain), applications: Number(r.applications), stages };
      }),
    });
  }),
);

recruitmentRouter.post(
  '/recruitment/vacancies',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const requestId = i.optInt('requestId') || null;
    let base: any = {};
    if (requestId) {
      base = await queryOne<any>('SELECT * FROM recruitment_requests WHERE id = ? AND organization_id = ?', [requestId, orgId]);
      if (!base) throw notFound('Recruitment request');
      if (base.status !== 'APPROVED') throw conflict('A vacancy can only be opened from an approved recruitment request');
    }
    const departmentId = i.optInt('departmentId') || base.department_id;
    if (!departmentId) throw badRequest('departmentId is required');
    if (!(await queryOne('SELECT id FROM departments WHERE id = ? AND organization_id = ?', [departmentId, orgId]))) throw badRequest('departmentId does not exist in this organization');
    assertDeptInScope(req, orgId, departmentId);
    const positionId = i.optInt('positionId') || base.position_id || null;
    if (positionId && !(await queryOne('SELECT id FROM positions WHERE id = ? AND organization_id = ?', [positionId, orgId]))) throw badRequest('positionId does not exist in this organization');
    const v = {
      title: i.optStr('title', { max: 191 }) || base.title,
      category: i.optOneOf('employmentCategory', CATEGORIES) || base.employment_category,
      openings: i.optInt('openings', { min: 1, max: 500 }) || base.headcount || 1,
      description: i.optStr('description', { max: 5000 }) || null,
      requirements: i.optStr('requirements', { max: 5000 }) || null,
      closingDate: i.optDate('closingDate') || null,
    };
    if (!v.title) throw badRequest('title is required');
    if (!v.category) throw badRequest('employmentCategory is required');
    if (v.closingDate && v.closingDate < today()) throw badRequest('closingDate cannot be in the past');
    const id = await withTransaction(async (conn) => {
      const now = nowSql();
      const tmp = `TMP-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
      const code = i.optStr('code', { max: 32 }) || tmp;
      const r = await execute(
        `INSERT INTO vacancies (organization_id, request_id, code, title, department_id, position_id, employment_category, openings, description, requirements,
           closing_date, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`,
        [orgId, requestId, code, v.title, departmentId, positionId, v.category, v.openings, v.description, v.requirements, v.closingDate, req.auth!.userId, now, now], conn);
      if (code === tmp) await execute('UPDATE vacancies SET code = ? WHERE id = ?', [`VAC-${today().slice(0, 4)}-${String(r.insertId).padStart(4, '0')}`, r.insertId], conn);
      await audit(req, { action: 'CREATE', entityType: 'vacancy', entityId: r.insertId, organizationId: orgId, after: { requestId, departmentId, positionId, ...v } }, conn);
      return r.insertId;
    });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM vacancies WHERE id = ?', [id]))!));
  }),
);

recruitmentRouter.put(
  '/recruitment/vacancies/:id',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await queryOne<any>('SELECT * FROM vacancies WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!before) throw notFound('Vacancy');
    assertDeptInScope(req, orgId, before.department_id);
    if (before.status === 'FILLED' || before.status === 'CANCELLED') throw conflict(`The vacancy is ${before.status.toLowerCase()}`);
    const i = input(req.body);
    const values: Record<string, unknown> = {};
    const set = (col: string, v: unknown) => { if (v !== undefined) values[col] = v; };
    set('title', i.optStr('title', { max: 191 }));
    set('openings', i.optInt('openings', { min: 1, max: 500 }));
    set('description', i.optStr('description', { max: 5000 }));
    set('requirements', i.optStr('requirements', { max: 5000 }));
    set('closing_date', i.optDate('closingDate'));
    set('status', i.optOneOf('status', ['OPEN', 'CLOSED', 'CANCELLED'] as const));
    if (values.status === 'CANCELLED') {
      const active = await queryOne<any>("SELECT COUNT(*) AS n FROM applications WHERE vacancy_id = ? AND stage IN ('OFFERED')", [before.id]);
      if (Number(active!.n)) throw conflict('Withdraw open offers before cancelling the vacancy');
    }
    values.updated_at = nowSql();
    const cols = Object.keys(values);
    await execute(`UPDATE vacancies SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => values[c]), before.id]);
    const after = await queryOne('SELECT * FROM vacancies WHERE id = ?', [before.id]);
    await audit(req, { action: 'UPDATE', entityType: 'vacancy', entityId: before.id, organizationId: orgId, before, after });
    res.json(toCamel(after!));
  }),
);

// ------------------------------------------------------------ applicants and documents (FR-REC-004/005)
recruitmentRouter.get(
  '/recruitment/applicants',
  requirePerm('recruitment.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [orgId];
    let where = 'WHERE ap.organization_id = ?';
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q) {
      where += ' AND (ap.first_name LIKE ? OR ap.last_name LIKE ? OR CONCAT(ap.first_name, " ", ap.last_name) LIKE ? OR ap.email LIKE ? OR ap.phone LIKE ?)';
      params.push(`${q}%`, `${q}%`, `%${q}%`, `${q}%`, `%${q}%`);
    }
    const depts = deptScope(req.auth!, orgId);
    if (depts !== null) {
      // Department-limited users see applicants who applied to their departments only.
      where += ` AND EXISTS (SELECT 1 FROM applications a JOIN vacancies v ON v.id = a.vacancy_id WHERE a.applicant_id = ap.id
                  AND v.department_id IN (${depts.length ? depts.map(() => '?').join(',') : 'NULL'}))`;
      params.push(...depts);
    }
    const rows = await query<any>(
      `SELECT ap.id, ap.first_name, ap.last_name, ap.email, ap.phone, ap.source, ap.created_at,
              (SELECT COUNT(*) FROM applications a WHERE a.applicant_id = ap.id) AS applications,
              (SELECT COUNT(*) FROM applicant_documents d WHERE d.applicant_id = ap.id) AS documents
         FROM applicants ap ${where} ORDER BY ap.created_at DESC LIMIT 500`, params);
    res.json({ data: camelRows(rows) });
  }),
);

recruitmentRouter.post(
  '/recruitment/applicants',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const a = {
      firstName: i.str('firstName', { max: 96 }),
      lastName: i.str('lastName', { max: 96 }),
      email: i.optStr('email', { max: 191, pattern: /^[^\s@]+@[^\s@]+$/ }) || null,
      phone: i.optStr('phone', { max: 48 }) || null,
      nationalId: i.optStr('nationalId', { max: 64 }) || null,
      dateOfBirth: i.optDate('dateOfBirth') || null,
      gender: i.optStr('gender', { max: 16 }) || null,
      address: i.optStr('address', { max: 255 }) || null,
      source: i.optStr('source', { max: 64 }) || null,
      notes: i.optStr('notes', { max: 2000 }) || null,
    };
    const vacancyId = i.optInt('vacancyId') || null;
    if (a.email && !i.bool('allowDuplicate', false)) {
      const dup = await queryOne<any>('SELECT id FROM applicants WHERE organization_id = ? AND email = ?', [orgId, a.email]);
      if (dup) throw conflict('An applicant with this email already exists', { applicantId: dup.id });
    }
    const id = await withTransaction(async (conn) => {
      const now = nowSql();
      const r = await execute(
        `INSERT INTO applicants (organization_id, first_name, last_name, email, phone, national_id_enc, date_of_birth, gender, address, source, notes,
           created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [orgId, a.firstName, a.lastName, a.email, a.phone, encryptField(a.nationalId), a.dateOfBirth, a.gender, a.address, a.source, a.notes,
          req.auth!.userId, now, now], conn);
      await audit(req, { action: 'CREATE', entityType: 'applicant', entityId: r.insertId, organizationId: orgId, after: { ...a, national_id: a.nationalId } }, conn);
      if (vacancyId) await createApplication(conn, req, orgId, vacancyId, r.insertId);
      return r.insertId;
    });
    res.status(201).json(presentApplicant(req, (await queryOne('SELECT * FROM applicants WHERE id = ?', [id]))!));
  }),
);

async function loadApplicant(req: Request, orgId: number, id: number): Promise<any> {
  const ap = await queryOne<any>('SELECT * FROM applicants WHERE id = ? AND organization_id = ?', [id, orgId]);
  if (!ap) throw notFound('Applicant');
  const depts = deptScope(req.auth!, orgId);
  if (depts !== null) {
    const ok = await queryOne(`SELECT 1 AS ok FROM applications a JOIN vacancies v ON v.id = a.vacancy_id WHERE a.applicant_id = ?
      AND v.department_id IN (${depts.length ? depts.map(() => '?').join(',') : 'NULL'}) LIMIT 1`, [id, ...depts]);
    if (!ok) throw forbidden('Applicant is outside your department scope');
  }
  return ap;
}

recruitmentRouter.get(
  '/recruitment/applicants/:id',
  requirePerm('recruitment.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const ap = await loadApplicant(req, orgId, Number(req.params.id));
    if (ap.national_id_enc && can(req, 'employee.sensitive.read')) {
      await audit(req, { action: 'SENSITIVE_READ', entityType: 'applicant', entityId: ap.id, organizationId: orgId });
    }
    const [docs, apps] = await Promise.all([
      query(`SELECT d.id, d.doc_type, d.file_name, d.mime_type, d.size_bytes, d.created_at, u.display_name AS uploaded_by_name
               FROM applicant_documents d JOIN users u ON u.id = d.uploaded_by WHERE d.applicant_id = ? ORDER BY d.id DESC`, [ap.id]),
      query(`SELECT a.id, a.stage, a.created_at, a.employee_id, v.code AS vacancy_code, v.title AS vacancy_title FROM applications a
               JOIN vacancies v ON v.id = a.vacancy_id WHERE a.applicant_id = ? ORDER BY a.id DESC`, [ap.id]),
    ]);
    res.json({ ...presentApplicant(req, ap), documents: camelRows(docs), applications: camelRows(apps) });
  }),
);

recruitmentRouter.put(
  '/recruitment/applicants/:id',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await loadApplicant(req, orgId, Number(req.params.id));
    const i = input(req.body);
    const values: Record<string, unknown> = {};
    const set = (col: string, v: unknown) => { if (v !== undefined) values[col] = v; };
    set('first_name', i.optStr('firstName', { max: 96 }));
    set('last_name', i.optStr('lastName', { max: 96 }));
    set('email', i.optStr('email', { max: 191, pattern: /^[^\s@]+@[^\s@]+$/ }));
    set('phone', i.optStr('phone', { max: 48 }));
    set('date_of_birth', i.optDate('dateOfBirth'));
    set('gender', i.optStr('gender', { max: 16 }));
    set('address', i.optStr('address', { max: 255 }));
    set('source', i.optStr('source', { max: 64 }));
    set('notes', i.optStr('notes', { max: 2000 }));
    const nid = i.optStr('nationalId', { max: 64 });
    if (nid !== undefined) values.national_id_enc = encryptField(nid);
    if (values.first_name === null || values.last_name === null) throw badRequest('Names cannot be empty');
    values.updated_at = nowSql();
    const cols = Object.keys(values);
    await execute(`UPDATE applicants SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => values[c]), before.id]);
    const after = await queryOne<any>('SELECT * FROM applicants WHERE id = ?', [before.id]);
    await audit(req, { action: 'UPDATE', entityType: 'applicant', entityId: before.id, organizationId: orgId, before, after });
    res.json(presentApplicant(req, after));
  }),
);

const DOC_TYPES = ['CV', 'COVER_LETTER', 'ID', 'CERTIFICATE', 'REFERENCE', 'OTHER'] as const;

recruitmentRouter.post(
  '/recruitment/applicants/:id/documents',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const ap = await loadApplicant(req, orgId, Number(req.params.id));
    const i = input(req.body);
    const docType = i.oneOf('docType', DOC_TYPES);
    const fileName = cleanFileName(i.str('fileName', { max: 255 }));
    const data = decodeUpload(i.raw('content'));
    const { mime } = detectDocument(fileName, data);
    const stored = saveEncrypted(`applicants/${orgId}`, data);
    const r = await execute(
      `INSERT INTO applicant_documents (applicant_id, doc_type, file_name, mime_type, size_bytes, sha256, storage_path, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [ap.id, docType, fileName, mime, data.length, stored.sha256, stored.storagePath, req.auth!.userId, nowSql()]);
    await audit(req, { action: 'DOCUMENT_UPLOAD', entityType: 'applicant', entityId: ap.id, organizationId: orgId,
      after: { documentId: r.insertId, docType, fileName, size: data.length, sha256: stored.sha256 } });
    res.status(201).json({ id: r.insertId, docType, fileName, mimeType: mime, sizeBytes: data.length });
  }),
);

recruitmentRouter.get(
  '/recruitment/documents/:id/download',
  requirePerm('recruitment.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const doc = await queryOne<any>('SELECT d.* FROM applicant_documents d JOIN applicants ap ON ap.id = d.applicant_id WHERE d.id = ? AND ap.organization_id = ?',
      [req.params.id, orgId]);
    if (!doc) throw notFound('Document');
    await loadApplicant(req, orgId, doc.applicant_id);
    const data = readEncrypted(doc.storage_path, doc.sha256);
    await audit(req, { action: 'DOCUMENT_DOWNLOAD', entityType: 'applicant', entityId: doc.applicant_id, organizationId: orgId, after: { documentId: doc.id } });
    res.setHeader('Content-Type', doc.mime_type);
    res.setHeader('Content-Disposition', `attachment; filename="${doc.file_name.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(doc.file_name)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(data);
  }),
);

// ------------------------------------------------------------ applications (FR-REC-006)
async function createApplication(conn: PoolConnection, req: Request, orgId: number, vacancyId: number, applicantId: number): Promise<number> {
  const v = await queryOne<any>('SELECT * FROM vacancies WHERE id = ? AND organization_id = ?', [vacancyId, orgId], conn);
  if (!v) throw notFound('Vacancy');
  assertDeptInScope(req, orgId, v.department_id);
  if (v.status !== 'OPEN') throw conflict('The vacancy is not open for applications');
  if (v.closing_date && v.closing_date < today()) throw conflict('The vacancy closed on ' + v.closing_date);
  const dup = await queryOne<any>('SELECT id FROM applications WHERE vacancy_id = ? AND applicant_id = ?', [vacancyId, applicantId], conn);
  if (dup) throw conflict('This applicant has already applied to this vacancy', { applicationId: dup.id });
  const now = nowSql();
  const r = await execute(
    `INSERT INTO applications (organization_id, vacancy_id, applicant_id, stage, version, created_at, updated_at) VALUES (?, ?, ?, 'APPLIED', 1, ?, ?)`,
    [orgId, vacancyId, applicantId, now, now], conn);
  await addEvent(conn, r.insertId, null, 'APPLIED', null, req.auth!.userId);
  await audit(req, { action: 'CREATE', entityType: 'application', entityId: r.insertId, organizationId: orgId, after: { vacancyId, applicantId } }, conn);
  return r.insertId;
}

recruitmentRouter.post(
  '/recruitment/applications',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const applicantId = i.int('applicantId');
    if (!(await queryOne('SELECT id FROM applicants WHERE id = ? AND organization_id = ?', [applicantId, orgId]))) throw notFound('Applicant');
    const id = await withTransaction((conn) => createApplication(conn, req, orgId, i.int('vacancyId'), applicantId));
    res.status(201).json(toCamel((await queryOne('SELECT * FROM applications WHERE id = ?', [id]))!));
  }),
);

recruitmentRouter.get(
  '/recruitment/applications',
  requirePerm('recruitment.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId, 'v');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE a.organization_id = ?${scope.sql}`;
    if (req.query.vacancyId) { where += ' AND a.vacancy_id = ?'; params.push(Number(req.query.vacancyId)); }
    if (req.query.stage) { where += ' AND a.stage = ?'; params.push(String(req.query.stage)); }
    if (req.query.open === 'true') where += " AND a.stage NOT IN ('HIRED','REJECTED','WITHDRAWN')";
    const rows = await query(
      `SELECT a.id, a.vacancy_id, a.applicant_id, a.stage, a.exam_score, a.employee_id, a.created_at, a.updated_at, v.code AS vacancy_code,
              v.title AS vacancy_title, ap.first_name, ap.last_name, ap.email,
              (SELECT ROUND(AVG(ev.score), 1) FROM interviews iv JOIN interview_evaluations ev ON ev.interview_id = iv.id WHERE iv.application_id = a.id) AS avg_score,
              (SELECT MIN(iv.scheduled_at) FROM interviews iv WHERE iv.application_id = a.id AND iv.status = 'SCHEDULED' AND iv.scheduled_at >= UTC_TIMESTAMP()) AS next_interview
         FROM applications a JOIN vacancies v ON v.id = a.vacancy_id JOIN applicants ap ON ap.id = a.applicant_id
         ${where} ORDER BY a.updated_at DESC LIMIT 1000`, params);
    res.json({ data: camelRows(rows) });
  }),
);

recruitmentRouter.get(
  '/recruitment/applications/:id',
  requirePerm('recruitment.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const a = await loadApplication(req, orgId, Number(req.params.id));
    const [applicant, events, interviews, evaluations, offers] = await Promise.all([
      queryOne<any>('SELECT * FROM applicants WHERE id = ?', [a.applicant_id]),
      query(`SELECT e.*, u.display_name AS user_name FROM application_events e JOIN users u ON u.id = e.user_id WHERE e.application_id = ? ORDER BY e.id`, [a.id]),
      query('SELECT * FROM interviews WHERE application_id = ? ORDER BY scheduled_at', [a.id]),
      query<any>(`SELECT ev.*, u.display_name AS evaluator_name FROM interview_evaluations ev JOIN interviews iv ON iv.id = ev.interview_id
                    JOIN users u ON u.id = ev.evaluator_id WHERE iv.application_id = ? ORDER BY ev.id`, [a.id]),
      query('SELECT * FROM job_offers WHERE application_id = ? ORDER BY id DESC', [a.id]),
    ]);
    const ivs = camelRows(interviews).map((iv: any) => ({ ...iv, evaluations: camelRows(evaluations.filter((e) => e.interview_id === iv.id)) }));
    res.json({
      ...toCamel(a),
      applicant: presentApplicant(req, applicant),
      events: camelRows(events),
      interviews: ivs,
      evaluationSummary: summarizeEvaluations(evaluations),
      offers: camelRows(offers),
      allowedMoves: STAGES.filter((s) => canMove(a.stage, s) && !SYSTEM_STAGES.includes(s)),
    });
  }),
);

/** Manual stage moves: screening, interview, examination, selection (FR-REC-010), rejection, withdrawal. */
recruitmentRouter.post(
  '/recruitment/applications/:id/stage',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const to = i.oneOf('stage', STAGES);
    if (SYSTEM_STAGES.includes(to)) throw badRequest(`${to} is reached through the offer and hire actions`);
    const note = i.optStr('note', { max: 1000 }) || null;
    if (to === 'REJECTED' && !note) throw badRequest('note: give the reason for rejection');
    await withTransaction(async (conn) => {
      const a = await loadApplication(req, orgId, Number(req.params.id), conn, true);
      if (to === 'SELECTED') {
        const ev = await queryOne<any>('SELECT COUNT(*) AS n FROM interview_evaluations ev JOIN interviews iv ON iv.id = ev.interview_id WHERE iv.application_id = ?', [a.id], conn);
        const block = selectionBlocker(Number(ev!.n), a.exam_score);
        if (block) throw conflict(block);
        await moveStage(conn, req, a, to, note, { selection_note: note, selected_by: req.auth!.userId, selected_at: nowSql() });
      } else if (to === 'REJECTED') {
        await moveStage(conn, req, a, to, note, { rejection_reason: note });
      } else {
        await moveStage(conn, req, a, to, note);
      }
    });
    res.json(toCamel(await loadApplication(req, orgId, Number(req.params.id))));
  }),
);

/** Candidate examinations (FR-REC-009). */
recruitmentRouter.post(
  '/recruitment/applications/:id/exam',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const examDate = i.date('examDate');
    const score = i.decimal('score', { scale: 2, min: 0 });
    if (Number(score) > 100) throw badRequest('score: must be between 0 and 100');
    const notes = i.optStr('notes', { max: 1000 }) || null;
    await withTransaction(async (conn) => {
      const a = await loadApplication(req, orgId, Number(req.params.id), conn, true);
      if (isClosed(a.stage) || a.stage === 'OFFERED') throw conflict(`The application is ${a.stage.toLowerCase()}`);
      await execute('UPDATE applications SET exam_date = ?, exam_score = ?, exam_notes = ?, updated_at = ? WHERE id = ?', [examDate, score, notes, nowSql(), a.id], conn);
      if (a.stage === 'APPLIED' || a.stage === 'SCREENING' || a.stage === 'INTERVIEW') {
        await moveStage(conn, req, a, 'EXAMINATION', `Examination recorded: ${score}`);
      } else {
        await addEvent(conn, a.id, a.stage, a.stage, `Examination recorded: ${score}`, req.auth!.userId);
      }
      await audit(req, { action: 'EXAM_RECORDED', entityType: 'application', entityId: a.id, organizationId: orgId, after: { examDate, score, notes } }, conn);
    });
    res.json(toCamel(await loadApplication(req, orgId, Number(req.params.id))));
  }),
);

// ------------------------------------------------------------ interviews and evaluations (FR-REC-007/008)
recruitmentRouter.post(
  '/recruitment/applications/:id/interviews',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const scheduledAt = i.datetime('scheduledAt');
    const v = {
      duration: i.optInt('durationMinutes', { min: 10, max: 480 }) || 45,
      mode: i.optOneOf('mode', ['IN_PERSON', 'PHONE', 'VIDEO'] as const) || 'IN_PERSON',
      location: i.optStr('location', { max: 191 }) || null,
      panel: i.optStr('panel', { max: 500 }) || null,
    };
    const id = await withTransaction(async (conn) => {
      const a = await loadApplication(req, orgId, Number(req.params.id), conn, true);
      if (!['APPLIED', 'SCREENING', 'INTERVIEW', 'EXAMINATION'].includes(a.stage)) throw conflict(`Interviews cannot be scheduled for an application that is ${a.stage.toLowerCase()}`);
      const r = await execute(
        `INSERT INTO interviews (application_id, scheduled_at, duration_minutes, mode, location, panel, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'SCHEDULED', ?, ?)`, [a.id, scheduledAt, v.duration, v.mode, v.location, v.panel, req.auth!.userId, nowSql()], conn);
      if (a.stage === 'APPLIED' || a.stage === 'SCREENING') await moveStage(conn, req, a, 'INTERVIEW', `Interview scheduled for ${scheduledAt} UTC`);
      else await addEvent(conn, a.id, a.stage, a.stage, `Interview scheduled for ${scheduledAt} UTC`, req.auth!.userId);
      return r.insertId;
    });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM interviews WHERE id = ?', [id]))!));
  }),
);

async function loadInterview(req: Request, orgId: number, id: number) {
  const iv = await queryOne<any>('SELECT * FROM interviews WHERE id = ?', [id]);
  if (!iv) throw notFound('Interview');
  const a = await loadApplication(req, orgId, iv.application_id);
  return { iv, a };
}

recruitmentRouter.post(
  '/recruitment/interviews/:id/status',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const status = input(req.body).oneOf('status', ['COMPLETED', 'CANCELLED', 'NO_SHOW'] as const);
    const { iv, a } = await loadInterview(req, orgId, Number(req.params.id));
    if (iv.status !== 'SCHEDULED') throw conflict(`The interview is already ${iv.status.toLowerCase()}`);
    await execute('UPDATE interviews SET status = ? WHERE id = ?', [status, iv.id]);
    await addEvent(getPool(), a.id, a.stage, a.stage, `Interview ${status.toLowerCase().replace('_', ' ')}`, req.auth!.userId);
    await audit(req, { action: 'INTERVIEW_STATUS', entityType: 'interview', entityId: iv.id, organizationId: orgId, after: { status } });
    res.json({ ok: true });
  }),
);

/** Panel members record their own evaluation; department managers can sit on panels. */
recruitmentRouter.post(
  '/recruitment/interviews/:id/evaluations',
  requirePerm('recruitment.manage', 'recruitment.request'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const score = i.int('score', { min: 1, max: 5 });
    const recommendation = i.oneOf('recommendation', ['HIRE', 'MAYBE', 'NO_HIRE'] as const);
    const strengths = i.optStr('strengths', { max: 1000 }) || null;
    const concerns = i.optStr('concerns', { max: 1000 }) || null;
    const { iv, a } = await loadInterview(req, orgId, Number(req.params.id));
    if (iv.status === 'CANCELLED' || iv.status === 'NO_SHOW') throw conflict(`The interview was ${iv.status.toLowerCase().replace('_', ' ')}`);
    if (isClosed(a.stage)) throw conflict(`The application is ${a.stage.toLowerCase()}`);
    await withTransaction(async (conn) => {
      await execute(
        `INSERT INTO interview_evaluations (interview_id, evaluator_id, score, recommendation, strengths, concerns, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [iv.id, req.auth!.userId, score, recommendation, strengths, concerns, nowSql()], conn);
      if (iv.status === 'SCHEDULED') await execute("UPDATE interviews SET status = 'COMPLETED' WHERE id = ?", [iv.id], conn);
      await audit(req, { action: 'INTERVIEW_EVALUATION', entityType: 'interview', entityId: iv.id, organizationId: orgId, after: { score, recommendation } }, conn);
    });
    res.status(201).json({ ok: true });
  }),
);

// ------------------------------------------------------------ offers (FR-REC-011)
recruitmentRouter.post(
  '/recruitment/applications/:id/offers',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const o = {
      startDate: i.date('startDate'),
      payBasis: i.oneOf('payBasis', ['MONTHLY', 'DAILY', 'HOURLY'] as const),
      baseRate: i.decimal('baseRate', { min: 0 }),
      hoursPerWeek: i.optDecimal('hoursPerWeek', { min: 0 }) || '40',
      contractEndDate: i.optDate('contractEndDate') || null,
      expiresOn: i.optDate('expiresOn') || addDays(today(), 14),
      terms: i.optStr('terms', { max: 2000 }) || null,
    };
    if (Number(o.baseRate) <= 0) throw badRequest('baseRate: must be greater than zero');
    if (o.expiresOn < today()) throw badRequest('expiresOn cannot be in the past');
    if (o.contractEndDate && o.contractEndDate < o.startDate) throw badRequest('contractEndDate must be on or after startDate');
    const id = await withTransaction(async (conn) => {
      const a = await loadApplication(req, orgId, Number(req.params.id), conn, true);
      if (a.stage !== 'SELECTED') throw conflict('Only a selected candidate can receive an offer');
      const org = (await queryOne<any>('SELECT currency FROM organizations WHERE id = ?', [orgId], conn))!;
      const positionId = i.optInt('positionId') || a.vacancy_position_id || null;
      const departmentId = i.optInt('departmentId') || a.department_id;
      const category = i.optOneOf('employmentCategory', CATEGORIES) || a.vacancy_category;
      if (positionId && !(await queryOne('SELECT id FROM positions WHERE id = ? AND organization_id = ?', [positionId, orgId], conn))) throw badRequest('positionId does not exist in this organization');
      const r = await execute(
        `INSERT INTO job_offers (organization_id, application_id, offer_no, position_id, department_id, employment_category, start_date, pay_basis, base_rate,
           currency, hours_per_week, contract_end_date, expires_on, terms, status, issued_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ISSUED', ?, ?)`,
        [orgId, a.id, `TMP-${a.id}-${Date.now()}`, positionId, departmentId, category, o.startDate, o.payBasis, o.baseRate, org.currency, o.hoursPerWeek,
          o.contractEndDate, o.expiresOn, o.terms, req.auth!.userId, nowSql()], conn);
      await execute('UPDATE job_offers SET offer_no = ? WHERE id = ?', [`OFR-${today().slice(0, 4)}-${String(r.insertId).padStart(5, '0')}`, r.insertId], conn);
      await moveStage(conn, req, a, 'OFFERED', `Offer issued, starting ${o.startDate}`);
      await audit(req, { action: 'OFFER_ISSUED', entityType: 'job_offer', entityId: r.insertId, organizationId: orgId, after: { applicationId: a.id, ...o } }, conn);
      return r.insertId;
    });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM job_offers WHERE id = ?', [id]))!));
  }),
);

recruitmentRouter.post(
  '/recruitment/offers/:id/respond',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const response = i.oneOf('response', ['ACCEPTED', 'DECLINED', 'WITHDRAWN'] as const);
    const note = i.optStr('note', { max: 1000 }) || null;
    await withTransaction(async (conn) => {
      const offer = await queryOne<any>('SELECT * FROM job_offers WHERE id = ? AND organization_id = ? FOR UPDATE', [req.params.id, orgId], conn);
      if (!offer) throw notFound('Offer');
      const a = await loadApplication(req, orgId, offer.application_id, conn, true);
      if (offer.status !== 'ISSUED') throw conflict(`The offer is already ${offer.status.toLowerCase()}`);
      if (response === 'ACCEPTED' && offer.expires_on < today()) throw conflict(`The offer expired on ${offer.expires_on}; withdraw it and issue a new one`);
      await execute('UPDATE job_offers SET status = ?, responded_at = ? WHERE id = ?', [response, nowSql(), offer.id], conn);
      if (response === 'ACCEPTED') {
        await addEvent(conn, a.id, a.stage, a.stage, `Offer ${offer.offer_no} accepted${note ? `: ${note}` : ''}`, req.auth!.userId);
      } else {
        await moveStage(conn, req, a, 'SELECTED', `Offer ${offer.offer_no} ${response.toLowerCase()}${note ? `: ${note}` : ''}`);
      }
      await audit(req, { action: `OFFER_${response}`, entityType: 'job_offer', entityId: offer.id, organizationId: orgId, before: { status: 'ISSUED' }, after: { status: response, note } }, conn);
    });
    res.json(toCamel((await queryOne('SELECT * FROM job_offers WHERE id = ?', [req.params.id]))!));
  }),
);

/** Data for the printable offer letter; the page renders and prints it. */
recruitmentRouter.get(
  '/recruitment/offers/:id/letter',
  requirePerm('recruitment.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const offer = await queryOne<any>(
      `SELECT o.*, d.name AS department_name, p.title AS position_title, org.name AS organization_name, org.legal_name, u.display_name AS issued_by_name
         FROM job_offers o JOIN departments d ON d.id = o.department_id LEFT JOIN positions p ON p.id = o.position_id
         JOIN organizations org ON org.id = o.organization_id JOIN users u ON u.id = o.issued_by WHERE o.id = ? AND o.organization_id = ?`, [req.params.id, orgId]);
    if (!offer) throw notFound('Offer');
    const a = await loadApplication(req, orgId, offer.application_id);
    const ap = (await queryOne<any>('SELECT first_name, last_name, address, email FROM applicants WHERE id = ?', [a.applicant_id]))!;
    res.json({ ...toCamel(offer), applicant: toCamel(ap), vacancyTitle: a.vacancy_title });
  }),
);

// ------------------------------------------------------------ hire and onboarding (FR-REC-012/013)
recruitmentRouter.post(
  '/recruitment/applications/:id/hire',
  requirePerm('recruitment.hire'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const result = await withTransaction(async (conn) => {
      const a = await loadApplication(req, orgId, Number(req.params.id), conn, true);
      if (a.stage !== 'OFFERED') throw conflict('Only a candidate with an accepted offer can be hired');
      const offer = await queryOne<any>("SELECT * FROM job_offers WHERE application_id = ? AND status = 'ACCEPTED' ORDER BY id DESC LIMIT 1", [a.id], conn);
      if (!offer) throw conflict('Record the candidate\'s acceptance of the offer first');
      const ap = (await queryOne<any>('SELECT * FROM applicants WHERE id = ? FOR UPDATE', [a.applicant_id], conn))!;
      const dept = (await queryOne<any>('SELECT branch_id FROM departments WHERE id = ?', [offer.department_id], conn))!;
      const emp = await insertEmployee(conn, req, orgId, {
        firstName: ap.first_name, lastName: ap.last_name, gender: ap.gender, dateOfBirth: ap.date_of_birth,
        nationalId: ap.national_id_enc ? decryptField(ap.national_id_enc) : null, email: ap.email, phone: ap.phone, address: ap.address,
        branchId: dept.branch_id, departmentId: offer.department_id, positionId: offer.position_id, supervisorId: null,
        category: offer.employment_category, hireDate: offer.start_date,
      }, { payBasis: offer.pay_basis, baseRate: offer.base_rate, hoursPerWeek: offer.hours_per_week, endDate: offer.contract_end_date, contractNo: offer.offer_no }, null);
      await moveStage(conn, req, a, 'HIRED', `Hired as ${emp.employee_no}, starting ${offer.start_date}`, { employee_id: emp.id });
      for (const [task, offset] of ONBOARDING_TASKS) {
        await execute(`INSERT INTO onboarding_records (organization_id, employee_id, application_id, task, due_date, status, created_at) VALUES (?, ?, ?, ?, ?, 'PENDING', ?)`,
          [orgId, emp.id, a.id, task, addDays(offer.start_date, offset), nowSql()], conn);
      }
      // The vacancy is filled when hires reach its openings; the request when all its vacancies are filled.
      const v = (await queryOne<any>(`SELECT v.*, (SELECT COUNT(*) FROM applications x WHERE x.vacancy_id = v.id AND x.stage = 'HIRED') AS hired
                                        FROM vacancies v WHERE v.id = ? FOR UPDATE`, [a.vacancy_id], conn))!;
      if (Number(v.hired) >= v.openings && v.status === 'OPEN') {
        await execute("UPDATE vacancies SET status = 'FILLED', updated_at = ? WHERE id = ?", [nowSql(), v.id], conn);
        if (v.request_id) {
          const left = await queryOne<any>("SELECT COUNT(*) AS n FROM vacancies WHERE request_id = ? AND status = 'OPEN'", [v.request_id], conn);
          if (!Number(left!.n)) await execute("UPDATE recruitment_requests SET status = 'FILLED', updated_at = ? WHERE id = ? AND status = 'APPROVED'", [nowSql(), v.request_id], conn);
        }
      }
      return { employeeId: emp.id, employeeNo: emp.employee_no, startDate: offer.start_date, name: `${ap.first_name} ${ap.last_name}`, departmentId: offer.department_id };
    });
    const managers = await usersWithPermission(orgId, 'recruitment.request', result.departmentId);
    await notify(managers.filter((u) => u !== req.auth!.userId), { organizationId: orgId, category: 'INFO', title: 'New hire',
      body: `${result.name} (${result.employeeNo}) starts on ${result.startDate}`, link: `/employee?id=${result.employeeId}` });
    res.status(201).json(result);
  }),
);

recruitmentRouter.get(
  '/recruitment/onboarding',
  requirePerm('recruitment.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId, 'e');
    const params: any[] = [orgId, ...scope.params];
    let where = `WHERE o.organization_id = ?${scope.sql}`;
    if (req.query.status) { where += ' AND o.status = ?'; params.push(String(req.query.status)); }
    if (req.query.employeeId) { where += ' AND o.employee_id = ?'; params.push(Number(req.query.employeeId)); }
    const rows = await query(
      `SELECT o.*, e.employee_no, e.first_name, e.last_name, e.hire_date, d.name AS department_name, u.display_name AS completed_by_name
         FROM onboarding_records o JOIN employees e ON e.id = o.employee_id LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN users u ON u.id = o.completed_by ${where} ORDER BY e.hire_date DESC, o.employee_id, o.due_date, o.id LIMIT 1000`, params);
    res.json({ data: camelRows(rows) });
  }),
);

recruitmentRouter.post(
  '/recruitment/onboarding/:id',
  requirePerm('recruitment.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const status = i.oneOf('status', ['DONE', 'WAIVED', 'PENDING'] as const);
    const note = i.optStr('note', { max: 500 }) || null;
    if (status === 'WAIVED' && !note) throw badRequest('note: say why the task is waived');
    const o = await queryOne<any>('SELECT * FROM onboarding_records WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!o) throw notFound('Onboarding task');
    const done = status !== 'PENDING';
    await execute('UPDATE onboarding_records SET status = ?, note = ?, completed_by = ?, completed_at = ? WHERE id = ?',
      [status, note, done ? req.auth!.userId : null, done ? nowSql() : null, o.id]);
    await audit(req, { action: 'ONBOARDING_TASK', entityType: 'employee', entityId: o.employee_id, organizationId: orgId,
      before: { task: o.task, status: o.status }, after: { status, note } });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ report (FR-REP-008)
recruitmentRouter.get(
  '/recruitment/report',
  requirePerm('recruitment.read', 'report.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const from = typeof req.query.from === 'string' ? req.query.from : addDays(today(), -365);
    const to = typeof req.query.to === 'string' ? req.query.to : today();
    const scope = deptFilterSql(req.auth!, orgId, 'v');
    const p = [orgId, `${from} 00:00:00`, `${to} 23:59:59`, ...scope.params];
    const range = `a.organization_id = ? AND a.created_at BETWEEN ? AND ?${scope.sql}`;
    const [funnel, byVacancy, timeToHire, offers, open] = await Promise.all([
      query<any>(`SELECT a.stage, COUNT(*) AS n FROM applications a JOIN vacancies v ON v.id = a.vacancy_id WHERE ${range} GROUP BY a.stage`, p),
      query(`SELECT v.code, v.title, v.status, v.openings, COUNT(a.id) AS applications, SUM(a.stage = 'HIRED') AS hired
               FROM vacancies v LEFT JOIN applications a ON a.vacancy_id = v.id AND a.created_at BETWEEN ? AND ?
              WHERE v.organization_id = ?${scope.sql} GROUP BY v.id ORDER BY v.created_at DESC LIMIT 50`, [`${from} 00:00:00`, `${to} 23:59:59`, orgId, ...scope.params]),
      queryOne<any>(`SELECT AVG(DATEDIFF(e.created_at, a.created_at)) AS days, COUNT(*) AS hires FROM applications a JOIN vacancies v ON v.id = a.vacancy_id
                      JOIN application_events e ON e.application_id = a.id AND e.to_stage = 'HIRED' WHERE ${range}`, p),
      queryOne<any>(`SELECT SUM(o.status = 'ACCEPTED') AS accepted, SUM(o.status = 'DECLINED') AS declined, SUM(o.status = 'ISSUED') AS pending, COUNT(*) AS total
                       FROM job_offers o JOIN applications a ON a.id = o.application_id JOIN vacancies v ON v.id = a.vacancy_id WHERE ${range}`, p),
      queryOne<any>(`SELECT (SELECT COUNT(*) FROM vacancies v WHERE v.organization_id = ? AND v.status = 'OPEN'${scope.sql}) AS open_vacancies,
                            (SELECT COUNT(*) FROM recruitment_requests r WHERE r.organization_id = ? AND r.status = 'PENDING'${scope.sql.replace(/v\./g, 'r.')}) AS pending_requests,
                            (SELECT COUNT(*) FROM onboarding_records o WHERE o.organization_id = ? AND o.status = 'PENDING') AS onboarding_pending`,
      [orgId, ...scope.params, orgId, ...scope.params, orgId]),
    ]);
    const stages: Record<string, number> = {};
    for (const s of STAGES) stages[s] = 0;
    for (const f of funnel) stages[f.stage] = Number(f.n);
    const decided = Number(offers!.accepted || 0) + Number(offers!.declined || 0);
    res.json({
      from, to, stages,
      vacancies: camelRows(byVacancy),
      hires: Number(timeToHire!.hires || 0),
      averageDaysToHire: timeToHire!.days === null ? null : Math.round(Number(timeToHire!.days) * 10) / 10,
      offers: { total: Number(offers!.total || 0), accepted: Number(offers!.accepted || 0), declined: Number(offers!.declined || 0), pending: Number(offers!.pending || 0),
        acceptanceRate: decided ? Math.round((Number(offers!.accepted) / decided) * 1000) / 10 : null },
      openVacancies: Number(open!.open_vacancies), pendingRequests: Number(open!.pending_requests), onboardingPending: Number(open!.onboarding_pending),
    });
  }),
);
