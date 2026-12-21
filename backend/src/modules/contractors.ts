import { Router, Request } from 'express';
import { ah, input, badRequest, notFound, conflict, forbidden } from '../core/http';
import { requirePerm, orgOf, can } from '../core/auth';
import { camelRows, toCamel } from '../core/crud';
import { audit, recordWorkflowAction } from '../core/audit';
import { notify, usersWithPermission } from '../core/realtime';
import { encryptField, decryptField, maskValue } from '../core/crypto';
import { query, queryOne, execute, nowSql, withTransaction, Db, getPool } from '../db/pool';
import { agreementState, gateBlocker, coveredMonths, paymentAmount, evaluationScore } from '../domain/contractors';
import { addDays } from '../domain/time';

export const contractorRouter = Router();
const today = () => new Date().toISOString().slice(0, 10);
const n = (v: unknown) => Number(v || 0);
const RATE_BASES = ['DAILY', 'HOURLY', 'UNIT', 'FIXED_MONTHLY'] as const;

// ------------------------------------------------------------ helpers
async function loadContractor(orgId: number, id: number, db: Db = getPool()) {
  const c = await queryOne<any>('SELECT * FROM contractors WHERE id = ? AND organization_id = ?', [id, orgId], db);
  if (!c) throw notFound('Contractor');
  return c;
}

async function loadAgreement(orgId: number, id: number, db: Db = getPool(), lock = false) {
  const a = await queryOne<any>(`SELECT * FROM contractor_agreements WHERE id = ? AND organization_id = ?${lock ? ' FOR UPDATE' : ''}`, [id, orgId], db);
  if (!a) throw notFound('Agreement');
  return a;
}

/** The agreement of a contractor in force on a date, if any. */
async function agreementOn(contractorId: number, date: string, db: Db = getPool()) {
  return queryOne<any>(`SELECT * FROM contractor_agreements WHERE contractor_id = ? AND status = 'ACTIVE' AND start_date <= ? AND end_date >= ?
    ORDER BY start_date DESC LIMIT 1`, [contractorId, date, date], db);
}

function presentWorker(req: Request, row: any) {
  const out: any = toCamel(row);
  delete out.nationalIdEnc;
  const clear = row.national_id_enc ? decryptField(row.national_id_enc) : null;
  out.nationalId = clear && can(req, 'employee.sensitive.read') ? clear : clear ? maskValue(clear) : null;
  return out;
}

async function findWorker(orgId: number, i: ReturnType<typeof input>, db: Db = getPool()) {
  const id = i.optInt('workerId');
  const no = i.optStr('workerNo', { max: 32 });
  if (!id && !no) throw badRequest('workerId or workerNo is required');
  const w = await queryOne<any>(`SELECT w.*, c.status AS contractor_status, c.name AS contractor_name FROM contractor_workers w JOIN contractors c ON c.id = w.contractor_id
    WHERE w.organization_id = ? AND ${id ? 'w.id = ?' : 'w.worker_no = ?'}`, [orgId, id || String(no).toUpperCase()], db);
  if (!w) throw notFound('Contractor worker');
  return w;
}

// ------------------------------------------------------------ contractors (FR-CON-001)
contractorRouter.get(
  '/contractors',
  requirePerm('contractor.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [today(), today(), today(), orgId];
    let where = 'WHERE c.organization_id = ?';
    if (req.query.status) { where += ' AND c.status = ?'; params.push(String(req.query.status)); }
    if (typeof req.query.q === 'string' && req.query.q.trim()) { where += ' AND (c.name LIKE ? OR c.code LIKE ?)'; params.push(`%${req.query.q.trim()}%`, `%${req.query.q.trim()}%`); }
    const rows = await query(
      `SELECT c.*,
              (SELECT COUNT(*) FROM contractor_workers w WHERE w.contractor_id = c.id AND w.status = 'ACTIVE') AS workers,
              (SELECT COUNT(*) FROM contractor_workers w WHERE w.contractor_id = c.id AND w.status = 'ACTIVE' AND w.site_access = 'GRANTED') AS workers_with_access,
              (SELECT MIN(a.end_date) FROM contractor_agreements a WHERE a.contractor_id = c.id AND a.status = 'ACTIVE' AND a.start_date <= ? AND a.end_date >= ?) AS agreement_ends,
              (SELECT COUNT(*) FROM contractor_attendance ca JOIN contractor_workers w ON w.id = ca.worker_id WHERE w.contractor_id = c.id AND ca.work_date = ? AND ca.check_out IS NULL) AS on_site,
              (SELECT ev.overall FROM contractor_evaluations ev WHERE ev.contractor_id = c.id ORDER BY ev.period_end DESC, ev.id DESC LIMIT 1) AS last_score
         FROM contractors c ${where} ORDER BY c.status = 'ACTIVE' DESC, c.name LIMIT 500`, params);
    res.json({ data: camelRows(rows) });
  }),
);

function contractorValues(i: ReturnType<typeof input>, partial: boolean) {
  const v: Record<string, unknown> = {};
  const set = (col: string, val: unknown) => { if (val !== undefined) v[col] = val; };
  set('code', partial ? i.optStr('code', { max: 32 }) : i.str('code', { max: 32 }));
  set('name', partial ? i.optStr('name', { max: 191 }) : i.str('name', { max: 191 }));
  set('registration_no', i.optStr('registrationNo', { max: 64 }));
  set('tax_no', i.optStr('taxNo', { max: 64 }));
  set('contact_name', i.optStr('contactName', { max: 128 }));
  set('phone', i.optStr('phone', { max: 48 }));
  set('email', i.optStr('email', { max: 191, pattern: /^[^\s@]+@[^\s@]+$/ }));
  set('address', i.optStr('address', { max: 255 }));
  set('trade', i.optStr('trade', { max: 128 }));
  if (typeof v.code === 'string') v.code = (v.code as string).toUpperCase();
  return v;
}

contractorRouter.post(
  '/contractors',
  requirePerm('contractor.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const v = contractorValues(input(req.body), false);
    if (await queryOne('SELECT id FROM contractors WHERE organization_id = ? AND code = ?', [orgId, v.code])) throw conflict(`Contractor code ${v.code} is already used`);
    const now = nowSql();
    const cols = Object.keys(v);
    const r = await execute(`INSERT INTO contractors (organization_id, ${cols.join(', ')}, status, created_by, created_at, updated_at)
      VALUES (?, ${cols.map(() => '?').join(', ')}, 'ACTIVE', ?, ?, ?)`, [orgId, ...cols.map((c) => v[c]), req.auth!.userId, now, now]);
    await audit(req, { action: 'CREATE', entityType: 'contractor', entityId: r.insertId, organizationId: orgId, after: v });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM contractors WHERE id = ?', [r.insertId]))!));
  }),
);

contractorRouter.put(
  '/contractors/:id',
  requirePerm('contractor.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await loadContractor(orgId, Number(req.params.id));
    const i = input(req.body);
    const v = contractorValues(i, true);
    const status = i.optOneOf('status', ['ACTIVE', 'SUSPENDED', 'INACTIVE'] as const);
    const reason = i.optStr('reason', { max: 500 }) || null;
    if (status && status !== 'ACTIVE' && status !== before.status && !reason) throw badRequest('reason: say why the contractor is suspended or deactivated');
    if (v.code === null || v.name === null) throw badRequest('code and name cannot be empty');
    if (v.code && v.code !== before.code && (await queryOne('SELECT id FROM contractors WHERE organization_id = ? AND code = ?', [orgId, v.code]))) {
      throw conflict(`Contractor code ${v.code} is already used`);
    }
    if (status) v.status = status;
    v.updated_at = nowSql();
    const cols = Object.keys(v);
    await execute(`UPDATE contractors SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => v[c]), before.id]);
    const after = await queryOne('SELECT * FROM contractors WHERE id = ?', [before.id]);
    await audit(req, { action: status && status !== before.status ? `CONTRACTOR_${status}` : 'UPDATE', entityType: 'contractor', entityId: before.id,
      organizationId: orgId, before, after: { ...after, reason } });
    res.json(toCamel(after!));
  }),
);

contractorRouter.get(
  '/contractors/:id',
  requirePerm('contractor.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const c = await loadContractor(orgId, Number(req.params.id));
    const t = today();
    const [agreements, workers, evaluations, payments] = await Promise.all([
      query<any>(`SELECT a.*, d.name AS department_name, (SELECT COALESCE(SUM(p.net_amount), 0) FROM contractor_payments p WHERE p.agreement_id = a.id AND p.status <> 'CANCELLED') AS paid
                   FROM contractor_agreements a LEFT JOIN departments d ON d.id = a.department_id WHERE a.contractor_id = ? ORDER BY a.end_date DESC`, [c.id]),
      query<any>('SELECT * FROM contractor_workers WHERE contractor_id = ? ORDER BY status, last_name, first_name', [c.id]),
      query(`SELECT ev.*, u.display_name AS evaluated_by_name FROM contractor_evaluations ev JOIN users u ON u.id = ev.evaluated_by WHERE ev.contractor_id = ? ORDER BY ev.period_end DESC`, [c.id]),
      query('SELECT * FROM contractor_payments WHERE contractor_id = ? ORDER BY period_end DESC, id DESC LIMIT 50', [c.id]),
    ]);
    res.json({
      ...toCamel(c),
      agreements: agreements.map((a) => ({ ...toCamel(a), state: agreementState(a, t), paid: n(a.paid) })),
      workers: workers.map((w) => presentWorker(req, w)),
      evaluations: camelRows(evaluations),
      payments: camelRows(payments),
    });
  }),
);

// ------------------------------------------------------------ agreements (FR-CON-003/004/010)
contractorRouter.get(
  '/contractor-agreements',
  requirePerm('contractor.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const rows = await query<any>(`SELECT a.*, c.name AS contractor_name, c.code AS contractor_code, d.name AS department_name,
        (SELECT COALESCE(SUM(p.net_amount), 0) FROM contractor_payments p WHERE p.agreement_id = a.id AND p.status <> 'CANCELLED') AS paid
      FROM contractor_agreements a JOIN contractors c ON c.id = a.contractor_id LEFT JOIN departments d ON d.id = a.department_id
      WHERE a.organization_id = ? ORDER BY a.end_date LIMIT 1000`, [orgId]);
    const t = today();
    let data = rows.map((a) => ({ ...toCamel(a), state: agreementState(a, t), paid: n(a.paid) }));
    if (typeof req.query.state === 'string' && req.query.state) data = data.filter((a) => a.state === req.query.state);
    res.json({ data });
  }),
);

contractorRouter.post(
  '/contractor-agreements',
  requirePerm('contractor.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const c = await loadContractor(orgId, i.int('contractorId'));
    if (c.status !== 'ACTIVE') throw conflict(`The contractor is ${c.status.toLowerCase()}`);
    const departmentId = i.optInt('departmentId') || null;
    if (departmentId && !(await queryOne('SELECT id FROM departments WHERE id = ? AND organization_id = ?', [departmentId, orgId]))) throw badRequest('departmentId does not exist');
    const v = {
      title: i.str('title', { max: 191 }), start: i.date('startDate'), end: i.date('endDate'), basis: i.oneOf('rateBasis', RATE_BASES),
      rate: i.decimal('rate', { min: 0 }), unit: i.optStr('unit', { max: 32 }) || null, maxWorkers: i.optInt('maxWorkers', { min: 1, max: 10000 }) || null,
      cap: i.optDecimal('valueCap', { min: 0 }) || null, terms: i.optStr('terms', { max: 4000 }) || null,
      status: i.optOneOf('status', ['DRAFT', 'ACTIVE'] as const) || 'DRAFT',
    };
    if (v.end < v.start) throw badRequest('endDate must be on or after startDate');
    if (Number(v.rate) <= 0) throw badRequest('rate: must be greater than zero');
    if (v.basis === 'UNIT' && !v.unit) throw badRequest('unit: say what one unit is (for example m2, piece, trip)');
    const org = (await queryOne<any>('SELECT currency FROM organizations WHERE id = ?', [orgId]))!;
    const id = await withTransaction(async (conn) => {
      const now = nowSql();
      const r = await execute(
        `INSERT INTO contractor_agreements (organization_id, contractor_id, agreement_no, title, department_id, start_date, end_date, rate_basis, rate, unit, currency,
           max_workers, value_cap, status, terms, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [orgId, c.id, `TMP-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, v.title, departmentId, v.start, v.end, v.basis, v.rate, v.unit, org.currency,
          v.maxWorkers, v.cap, v.status, v.terms, req.auth!.userId, now, now], conn);
      await execute('UPDATE contractor_agreements SET agreement_no = ? WHERE id = ?', [`CA-${v.start.slice(0, 4)}-${String(r.insertId).padStart(4, '0')}`, r.insertId], conn);
      await audit(req, { action: 'CREATE', entityType: 'contractor_agreement', entityId: r.insertId, organizationId: orgId, after: { contractorId: c.id, departmentId, ...v } }, conn);
      return r.insertId;
    });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM contractor_agreements WHERE id = ?', [id]))!));
  }),
);

contractorRouter.put(
  '/contractor-agreements/:id',
  requirePerm('contractor.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await loadAgreement(orgId, Number(req.params.id));
    if (before.status === 'TERMINATED') throw conflict('The agreement is terminated');
    const i = input(req.body);
    const v: Record<string, unknown> = {};
    const set = (col: string, val: unknown) => { if (val !== undefined) v[col] = val; };
    set('title', i.optStr('title', { max: 191 }));
    set('end_date', i.optDate('endDate'));
    set('terms', i.optStr('terms', { max: 4000 }));
    set('max_workers', i.optInt('maxWorkers', { min: 1, max: 10000 }));
    set('value_cap', i.optDecimal('valueCap', { min: 0 }));
    // Rates and start dates are fixed once an agreement is active; change them with a new agreement.
    if (before.status === 'DRAFT') {
      set('start_date', i.optDate('startDate'));
      set('rate_basis', i.optOneOf('rateBasis', RATE_BASES));
      set('rate', i.optDecimal('rate', { min: 0 }));
      set('unit', i.optStr('unit', { max: 32 }));
    } else if (['startDate', 'rateBasis', 'rate', 'unit'].some((k) => i.raw(k) !== undefined)) {
      throw conflict('The rate and start date of an active agreement cannot change; terminate it and create a new one');
    }
    const status = i.optOneOf('status', ['ACTIVE', 'TERMINATED'] as const);
    const reason = i.optStr('reason', { max: 500 }) || null;
    if (status === 'TERMINATED') {
      if (!reason) throw badRequest('reason: say why the agreement is terminated');
      v.terminated_reason = reason;
      // Terminating ends it today unless it already ends earlier.
      if (before.end_date > today()) v.end_date = today();
    }
    if (status) v.status = status;
    if (v.title === null) throw badRequest('title cannot be empty');
    const start = (v.start_date as string) || before.start_date;
    const end = (v.end_date as string) || before.end_date;
    if (end < start) throw badRequest('endDate must be on or after startDate');
    v.updated_at = nowSql();
    const cols = Object.keys(v);
    await execute(`UPDATE contractor_agreements SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => v[c]), before.id]);
    const after = await queryOne('SELECT * FROM contractor_agreements WHERE id = ?', [before.id]);
    await audit(req, { action: status ? `AGREEMENT_${status}` : 'UPDATE', entityType: 'contractor_agreement', entityId: before.id, organizationId: orgId, before, after });
    res.json(toCamel(after!));
  }),
);

// ------------------------------------------------------------ workers and site access (FR-CON-002/005)
contractorRouter.get(
  '/contractor-workers',
  requirePerm('contractor.read', 'productivity.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [today(), orgId];
    let where = 'WHERE w.organization_id = ?';
    if (req.query.contractorId) { where += ' AND w.contractor_id = ?'; params.push(Number(req.query.contractorId)); }
    if (req.query.access) { where += ' AND w.site_access = ?'; params.push(String(req.query.access)); }
    if (req.query.active === 'true') where += " AND w.status = 'ACTIVE' AND c.status = 'ACTIVE'";
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      where += ' AND (w.worker_no LIKE ? OR w.first_name LIKE ? OR w.last_name LIKE ?)';
      const q = `${req.query.q.trim()}%`; params.push(q, q, q);
    }
    const rows = await query<any>(`SELECT w.*, c.name AS contractor_name, c.code AS contractor_code,
        (SELECT ca.check_in FROM contractor_attendance ca WHERE ca.worker_id = w.id AND ca.work_date = ? AND ca.check_out IS NULL LIMIT 1) AS on_site_since
      FROM contractor_workers w JOIN contractors c ON c.id = w.contractor_id ${where} ORDER BY c.name, w.last_name, w.first_name LIMIT 2000`, params);
    res.json({ data: rows.map((w) => presentWorker(req, w)) });
  }),
);

contractorRouter.post(
  '/contractor-workers',
  requirePerm('contractor.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const c = await loadContractor(orgId, i.int('contractorId'));
    const v = {
      firstName: i.str('firstName', { max: 96 }), lastName: i.str('lastName', { max: 96 }), phone: i.optStr('phone', { max: 48 }) || null,
      trade: i.optStr('trade', { max: 128 }) || null, nationalId: i.optStr('nationalId', { max: 64 }) || null,
    };
    const id = await withTransaction(async (conn) => {
      const now = nowSql();
      const r = await execute(
        `INSERT INTO contractor_workers (organization_id, contractor_id, worker_no, first_name, last_name, national_id_enc, phone, trade, site_access, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'ACTIVE', ?, ?, ?)`,
        [orgId, c.id, `TMP-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, v.firstName, v.lastName, encryptField(v.nationalId), v.phone, v.trade, req.auth!.userId, now, now], conn);
      await execute('UPDATE contractor_workers SET worker_no = ? WHERE id = ?', [`CW${String(r.insertId).padStart(5, '0')}`, r.insertId], conn);
      await audit(req, { action: 'CREATE', entityType: 'contractor_worker', entityId: r.insertId, organizationId: orgId, after: { contractorId: c.id, ...v } }, conn);
      return r.insertId;
    });
    res.status(201).json(presentWorker(req, (await queryOne('SELECT * FROM contractor_workers WHERE id = ?', [id]))!));
  }),
);

contractorRouter.put(
  '/contractor-workers/:id',
  requirePerm('contractor.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await queryOne<any>('SELECT * FROM contractor_workers WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!before) throw notFound('Contractor worker');
    const i = input(req.body);
    const v: Record<string, unknown> = {};
    const set = (col: string, val: unknown) => { if (val !== undefined) v[col] = val; };
    set('first_name', i.optStr('firstName', { max: 96 }));
    set('last_name', i.optStr('lastName', { max: 96 }));
    set('phone', i.optStr('phone', { max: 48 }));
    set('trade', i.optStr('trade', { max: 128 }));
    set('status', i.optOneOf('status', ['ACTIVE', 'INACTIVE'] as const));
    const nid = i.optStr('nationalId', { max: 64 });
    if (nid !== undefined) v.national_id_enc = encryptField(nid);
    if (v.first_name === null || v.last_name === null) throw badRequest('Names cannot be empty');
    if (v.status === 'INACTIVE') v.site_access = 'REVOKED';
    v.updated_at = nowSql();
    const cols = Object.keys(v);
    await execute(`UPDATE contractor_workers SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => v[c]), before.id]);
    const after = await queryOne<any>('SELECT * FROM contractor_workers WHERE id = ?', [before.id]);
    await audit(req, { action: 'UPDATE', entityType: 'contractor_worker', entityId: before.id, organizationId: orgId, before, after });
    res.json(presentWorker(req, after));
  }),
);

/** Grants, suspends or revokes site access; granting needs a safety induction and room under the agreement's worker limit. */
contractorRouter.post(
  '/contractor-workers/:id/access',
  requirePerm('contractor.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const access = i.oneOf('siteAccess', ['GRANTED', 'SUSPENDED', 'REVOKED'] as const);
    const validUntil = i.optDate('validUntil');
    const inductionDate = i.optDate('inductionDate');
    const note = i.optStr('note', { max: 500 }) || null;
    if (access !== 'GRANTED' && !note) throw badRequest('note: say why access is suspended or revoked');
    await withTransaction(async (conn) => {
      const w = await queryOne<any>(`SELECT w.*, c.status AS contractor_status FROM contractor_workers w JOIN contractors c ON c.id = w.contractor_id
        WHERE w.id = ? AND w.organization_id = ? FOR UPDATE`, [req.params.id, orgId], conn);
      if (!w) throw notFound('Contractor worker');
      const values: Record<string, unknown> = { site_access: access, access_note: note, updated_at: nowSql() };
      if (inductionDate !== undefined) values.induction_date = inductionDate;
      if (access === 'GRANTED') {
        if (w.status !== 'ACTIVE') throw conflict('The worker record is inactive');
        if (w.contractor_status !== 'ACTIVE') throw conflict(`The contractor is ${w.contractor_status.toLowerCase()}`);
        const induction = inductionDate !== undefined ? inductionDate : w.induction_date;
        if (!induction) throw badRequest('inductionDate: site access needs a completed safety induction');
        if (induction > today()) throw badRequest('inductionDate cannot be in the future');
        const ag = await agreementOn(w.contractor_id, today(), conn);
        if (!ag) throw conflict('The contractor has no active agreement covering today');
        const until = validUntil || ag.end_date;
        if (until > ag.end_date) throw badRequest(`validUntil cannot be after the agreement ends (${ag.end_date})`);
        if (until < today()) throw badRequest('validUntil cannot be in the past');
        values.access_valid_until = until;
        if (ag.max_workers && w.site_access !== 'GRANTED') {
          const granted = await queryOne<any>("SELECT COUNT(*) AS n FROM contractor_workers WHERE contractor_id = ? AND site_access = 'GRANTED' AND status = 'ACTIVE'", [w.contractor_id], conn);
          if (n(granted!.n) >= ag.max_workers) throw conflict(`The agreement allows ${ag.max_workers} workers on site and all places are taken`);
        }
      }
      const cols = Object.keys(values);
      await execute(`UPDATE contractor_workers SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => values[c]), w.id], conn);
      // A worker whose access is withdrawn while on site is checked out now.
      if (access !== 'GRANTED') {
        await execute(`UPDATE contractor_attendance SET check_out = ?, minutes = TIMESTAMPDIFF(MINUTE, check_in, ?) WHERE worker_id = ? AND check_out IS NULL`, [nowSql(), nowSql(), w.id], conn);
      }
      await audit(req, { action: `SITE_ACCESS_${access}`, entityType: 'contractor_worker', entityId: w.id, organizationId: orgId,
        before: { siteAccess: w.site_access, validUntil: w.access_valid_until }, after: { siteAccess: access, validUntil: values.access_valid_until, inductionDate, note } }, conn);
    });
    res.json(presentWorker(req, (await queryOne('SELECT * FROM contractor_workers WHERE id = ?', [req.params.id]))!));
  }),
);

// ------------------------------------------------------------ gate: site attendance (FR-CON-006)
contractorRouter.post(
  '/contractor-attendance/check-in',
  requirePerm('contractor.gate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const gate = i.optStr('gate', { max: 64 }) || null;
    const out = await withTransaction(async (conn) => {
      const w = await findWorker(orgId, i, conn);
      const t = today();
      const ag = await agreementOn(w.contractor_id, t, conn);
      const block = gateBlocker(w, w.contractor_status, ag, t);
      if (block) {
        await audit(req, { action: 'GATE_REFUSED', entityType: 'contractor_worker', entityId: w.id, organizationId: orgId, after: { reason: block, gate } }, conn);
        return { refused: block, w };
      }
      if (await queryOne('SELECT id FROM contractor_attendance WHERE worker_id = ? AND check_out IS NULL FOR UPDATE', [w.id], conn)) {
        throw conflict(`${w.first_name} ${w.last_name} is already checked in`);
      }
      const now = nowSql();
      const r = await execute(`INSERT INTO contractor_attendance (organization_id, worker_id, agreement_id, work_date, check_in, gate, recorded_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [orgId, w.id, ag!.id, t, now, gate, req.auth!.userId, now], conn);
      return { id: r.insertId, w, at: now };
    });
    // A refusal is recorded (outside the rolled-back work) and reported as a conflict.
    if ('refused' in out && out.refused) {
      const managers = (await usersWithPermission(orgId, 'contractor.manage')).filter((u) => u !== req.auth!.userId);
      await notify(managers, { organizationId: orgId, category: 'ALERT', title: 'Contractor refused at the gate', body: `${out.w.first_name} ${out.w.last_name} (${out.w.contractor_name}): ${out.refused}`, link: '/contractors' });
      throw conflict(`Entry refused: ${out.refused}`);
    }
    res.status(201).json({ id: (out as any).id, worker: `${out.w.first_name} ${out.w.last_name}`, contractor: out.w.contractor_name, checkIn: (out as any).at });
  }),
);

contractorRouter.post(
  '/contractor-attendance/check-out',
  requirePerm('contractor.gate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const out = await withTransaction(async (conn) => {
      const w = await findWorker(orgId, i, conn);
      const visit = await queryOne<any>('SELECT * FROM contractor_attendance WHERE worker_id = ? AND check_out IS NULL FOR UPDATE', [w.id], conn);
      if (!visit) throw conflict(`${w.first_name} ${w.last_name} is not checked in`);
      const now = nowSql();
      await execute('UPDATE contractor_attendance SET check_out = ?, minutes = TIMESTAMPDIFF(MINUTE, check_in, ?) WHERE id = ?', [now, now, visit.id], conn);
      return { w, visit, now };
    });
    const minutes = Math.round((Date.parse(`${out.now.replace(' ', 'T')}Z`) - Date.parse(`${String(out.visit.check_in).replace(' ', 'T')}Z`)) / 60000);
    res.json({ worker: `${out.w.first_name} ${out.w.last_name}`, checkOut: out.now, minutes });
  }),
);

contractorRouter.get(
  '/contractor-attendance',
  requirePerm('contractor.read', 'contractor.gate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [orgId];
    let where = 'WHERE ca.organization_id = ?';
    if (req.query.onSite === 'true') where += ' AND ca.check_out IS NULL';
    else {
      const from = typeof req.query.from === 'string' ? req.query.from : today();
      const to = typeof req.query.to === 'string' ? req.query.to : from;
      where += ' AND ca.work_date BETWEEN ? AND ?'; params.push(from, to);
    }
    if (req.query.contractorId) { where += ' AND w.contractor_id = ?'; params.push(Number(req.query.contractorId)); }
    const rows = await query(`SELECT ca.*, w.worker_no, w.first_name, w.last_name, w.trade, c.name AS contractor_name, a.agreement_no, u.display_name AS recorded_by_name
      FROM contractor_attendance ca JOIN contractor_workers w ON w.id = ca.worker_id JOIN contractors c ON c.id = w.contractor_id
      JOIN contractor_agreements a ON a.id = ca.agreement_id JOIN users u ON u.id = ca.recorded_by ${where} ORDER BY ca.check_in DESC LIMIT 2000`, params);
    res.json({ data: camelRows(rows) });
  }),
);

// ------------------------------------------------------------ payments (FR-CON-008)

/** Quantities an agreement is paid on over a period, from the gate log and verified work. */
async function paymentBasis(db: Db, agreement: any, from: string, to: string) {
  const att = (await queryOne<any>(`SELECT COUNT(DISTINCT ca.worker_id, ca.work_date) AS worker_days, COALESCE(SUM(ca.minutes), 0) AS minutes,
      SUM(ca.check_out IS NULL) AS open_visits FROM contractor_attendance ca WHERE ca.agreement_id = ? AND ca.work_date BETWEEN ? AND ?`, [agreement.id, from, to], db))!;
  const units = (await queryOne<any>(`SELECT COALESCE(SUM(tp.quantity - tp.rejected_quantity), 0) AS good FROM task_progress tp
      JOIN contractor_workers w ON w.id = tp.contractor_worker_id WHERE w.contractor_id = ? AND tp.status = 'VERIFIED' AND tp.work_date BETWEEN ? AND ?`,
    [agreement.contractor_id, from, to], db))!;
  const unverified = (await queryOne<any>(`SELECT COUNT(*) AS n FROM task_progress tp JOIN contractor_workers w ON w.id = tp.contractor_worker_id
      WHERE w.contractor_id = ? AND tp.status = 'SUBMITTED' AND tp.work_date BETWEEN ? AND ?`, [agreement.contractor_id, from, to], db))!;
  return {
    workerDays: n(att.worker_days), hours: Math.round((n(att.minutes) / 60) * 100) / 100, units: n(units.good),
    months: coveredMonths(from, to, agreement.start_date, agreement.end_date), openVisits: n(att.open_visits), unverifiedWork: n(unverified.n),
  };
}

contractorRouter.post(
  '/contractor-payments/preview',
  requirePerm('contractor.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const a = await loadAgreement(orgId, i.int('agreementId'));
    const from = i.date('periodStart');
    const to = i.date('periodEnd');
    const b = await paymentBasis(getPool(), a, from, to);
    const paid = await queryOne<any>("SELECT COALESCE(SUM(amount), 0) AS s FROM contractor_payments WHERE agreement_id = ? AND status <> 'CANCELLED'", [a.id]);
    res.json({ ...b, ...paymentAmount(a.rate_basis, n(a.rate), b, a.value_cap === null ? null : n(a.value_cap), n(paid!.s)), rateBasis: a.rate_basis, rate: n(a.rate), currency: a.currency });
  }),
);

contractorRouter.post(
  '/contractor-payments',
  requirePerm('contractor.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const from = i.date('periodStart');
    const to = i.date('periodEnd');
    const deductions = Number(i.optDecimal('deductions', { min: 0 }) || 0);
    const note = i.optStr('note', { max: 1000 }) || null;
    if (to < from) throw badRequest('periodEnd must be on or after periodStart');
    if (to >= today()) throw badRequest('periodEnd must be before today: pay only for completed days');
    if (deductions > 0 && !note) throw badRequest('note: explain the deductions');
    const id = await withTransaction(async (conn) => {
      const a = await loadAgreement(orgId, i.int('agreementId'), conn, true);
      if (a.status === 'DRAFT') throw conflict('The agreement is still a draft');
      if (from > a.end_date || to < a.start_date) throw conflict('The period is outside the agreement dates');
      const overlap = await queryOne<any>(`SELECT payment_no FROM contractor_payments WHERE agreement_id = ? AND status <> 'CANCELLED' AND period_start <= ? AND period_end >= ? LIMIT 1`,
        [a.id, to, from], conn);
      if (overlap) throw conflict(`Payment ${overlap.payment_no} already covers part of this period`);
      const b = await paymentBasis(conn, a, from, to);
      if (b.openVisits) throw conflict(`${b.openVisits} site visit(s) in the period have no check-out; close them first`);
      if (a.rate_basis === 'UNIT' && b.unverifiedWork) throw conflict(`${b.unverifiedWork} work log entr${b.unverifiedWork === 1 ? 'y is' : 'ies are'} not verified yet`);
      const paid = await queryOne<any>("SELECT COALESCE(SUM(amount), 0) AS s FROM contractor_payments WHERE agreement_id = ? AND status <> 'CANCELLED'", [a.id], conn);
      const p = paymentAmount(a.rate_basis, n(a.rate), b, a.value_cap === null ? null : n(a.value_cap), n(paid!.s));
      if (deductions > p.amount) throw badRequest('deductions cannot exceed the amount');
      const basisNote = [`${p.quantity} ${a.rate_basis === 'DAILY' ? 'worker-days' : a.rate_basis === 'HOURLY' ? 'hours' : a.rate_basis === 'UNIT' ? a.unit || 'units' : 'months'} x ${a.rate}`,
        p.capped ? 'limited by the agreement value cap' : '', note].filter(Boolean).join('; ');
      const r = await execute(
        `INSERT INTO contractor_payments (organization_id, contractor_id, agreement_id, payment_no, period_start, period_end, worker_days, hours, units, rate, amount, deductions,
           net_amount, currency, basis_note, status, calculated_by, calculated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CALCULATED', ?, ?, 1)`,
        [orgId, a.contractor_id, a.id, `TMP-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, from, to, b.workerDays, b.hours, b.units, a.rate, p.amount, deductions,
          Math.round((p.amount - deductions) * 100) / 100, a.currency, basisNote, req.auth!.userId, nowSql()], conn);
      await execute('UPDATE contractor_payments SET payment_no = ? WHERE id = ?', [`CP-${to.slice(0, 7)}-${String(r.insertId).padStart(4, '0')}`, r.insertId], conn);
      await audit(req, { action: 'CONTRACTOR_PAYMENT_CALCULATED', entityType: 'contractor_payment', entityId: r.insertId, organizationId: orgId,
        after: { agreement: a.agreement_no, from, to, ...b, amount: p.amount, deductions } }, conn);
      return r.insertId;
    });
    const approvers = (await usersWithPermission(orgId, 'contractor.pay.approve')).filter((u) => u !== req.auth!.userId);
    await notify(approvers, { organizationId: orgId, category: 'APPROVAL', title: 'Contractor payment to approve', body: `${from} to ${to}`, link: '/contractors' });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM contractor_payments WHERE id = ?', [id]))!));
  }),
);

contractorRouter.get(
  '/contractor-payments',
  requirePerm('contractor.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [orgId];
    let where = 'WHERE p.organization_id = ?';
    if (req.query.status) { where += ' AND p.status = ?'; params.push(String(req.query.status)); }
    const rows = await query(`SELECT p.*, c.name AS contractor_name, a.agreement_no, a.rate_basis, a.unit, cu.display_name AS calculated_by_name, au.display_name AS approved_by_name
      FROM contractor_payments p JOIN contractors c ON c.id = p.contractor_id JOIN contractor_agreements a ON a.id = p.agreement_id
      JOIN users cu ON cu.id = p.calculated_by LEFT JOIN users au ON au.id = p.approved_by ${where}
      ORDER BY FIELD(p.status, 'CALCULATED', 'APPROVED', 'PAID', 'CANCELLED'), p.period_end DESC LIMIT 1000`, params);
    res.json({ data: camelRows(rows) });
  }),
);

contractorRouter.post(
  '/contractor-payments/:id/approve',
  requirePerm('contractor.pay.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const comment = input(req.body).optStr('comment', { max: 500 }) || null;
    await withTransaction(async (conn) => {
      const p = await queryOne<any>('SELECT * FROM contractor_payments WHERE id = ? AND organization_id = ? FOR UPDATE', [req.params.id, orgId], conn);
      if (!p) throw notFound('Payment');
      if (p.status !== 'CALCULATED') throw conflict(`The payment is ${p.status.toLowerCase()}`);
      if (p.calculated_by === req.auth!.userId) throw forbidden('The person who calculated a payment cannot approve it');
      await execute("UPDATE contractor_payments SET status = 'APPROVED', approved_by = ?, approved_at = ?, version = version + 1 WHERE id = ?", [req.auth!.userId, nowSql(), p.id], conn);
      await recordWorkflowAction(conn, { organizationId: orgId, entityType: 'contractor_payment', entityId: p.id, requesterId: p.calculated_by, approverId: req.auth!.userId,
        decision: 'APPROVED', comments: comment, recordVersion: p.version + 1, workflowStatus: 'APPROVED' });
      await audit(req, { action: 'CONTRACTOR_PAYMENT_APPROVED', entityType: 'contractor_payment', entityId: p.id, organizationId: orgId, after: { amount: p.net_amount, comment } }, conn);
    });
    res.json({ ok: true });
  }),
);

contractorRouter.post(
  '/contractor-payments/:id/paid',
  requirePerm('contractor.pay.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const reference = input(req.body).str('reference', { max: 128 });
    const p = await queryOne<any>('SELECT * FROM contractor_payments WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!p) throw notFound('Payment');
    if (p.status !== 'APPROVED') throw conflict('Only an approved payment can be marked paid');
    await execute("UPDATE contractor_payments SET status = 'PAID', paid_at = ?, payment_reference = ?, version = version + 1 WHERE id = ?", [nowSql(), reference, p.id]);
    await audit(req, { action: 'CONTRACTOR_PAYMENT_PAID', entityType: 'contractor_payment', entityId: p.id, organizationId: orgId, after: { reference } });
    res.json({ ok: true });
  }),
);

contractorRouter.post(
  '/contractor-payments/:id/cancel',
  requirePerm('contractor.manage', 'contractor.pay.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const reason = input(req.body).str('reason', { max: 500 });
    const p = await queryOne<any>('SELECT * FROM contractor_payments WHERE id = ? AND organization_id = ?', [req.params.id, orgId]);
    if (!p) throw notFound('Payment');
    if (p.status === 'PAID' || p.status === 'CANCELLED') throw conflict(`The payment is ${p.status.toLowerCase()}`);
    await execute("UPDATE contractor_payments SET status = 'CANCELLED', basis_note = CONCAT(COALESCE(basis_note, ''), ?), version = version + 1 WHERE id = ?",
      [`; cancelled: ${reason}`, p.id]);
    await audit(req, { action: 'CONTRACTOR_PAYMENT_CANCELLED', entityType: 'contractor_payment', entityId: p.id, organizationId: orgId, after: { reason } });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ evaluations (FR-CON-009)
contractorRouter.post(
  '/contractors/:id/evaluations',
  requirePerm('contractor.manage'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const c = await loadContractor(orgId, Number(req.params.id));
    const i = input(req.body);
    const s = { quality: i.int('quality', { min: 1, max: 5 }), safety: i.int('safety', { min: 1, max: 5 }),
      timeliness: i.int('timeliness', { min: 1, max: 5 }), compliance: i.int('compliance', { min: 1, max: 5 }) };
    const v = { from: i.date('periodStart'), to: i.date('periodEnd'), agreementId: i.optInt('agreementId') || null, comment: i.optStr('comment', { max: 2000 }) || null };
    if (v.to < v.from) throw badRequest('periodEnd must be on or after periodStart');
    if (v.to > today()) throw badRequest('periodEnd cannot be in the future');
    if (Object.values(s).some((x) => x <= 2) && !v.comment) throw badRequest('comment: explain low scores');
    if (v.agreementId) {
      const a = await loadAgreement(orgId, v.agreementId);
      if (a.contractor_id !== c.id) throw badRequest('agreementId belongs to another contractor');
    }
    const overall = evaluationScore(s);
    const r = await execute(`INSERT INTO contractor_evaluations (organization_id, contractor_id, agreement_id, period_start, period_end, quality, safety, timeliness, compliance,
      overall, comment, evaluated_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [orgId, c.id, v.agreementId, v.from, v.to, s.quality, s.safety, s.timeliness, s.compliance, overall, v.comment, req.auth!.userId, nowSql()]);
    await audit(req, { action: 'CONTRACTOR_EVALUATED', entityType: 'contractor', entityId: c.id, organizationId: orgId, after: { ...s, overall, ...v } });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM contractor_evaluations WHERE id = ?', [r.insertId]))!));
  }),
);

// ------------------------------------------------------------ report and expiry tracking (FR-CON-010)
contractorRouter.get(
  '/contractors-report',
  requirePerm('contractor.read', 'report.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const t = today();
    const from = typeof req.query.from === 'string' ? req.query.from : addDays(t, -90);
    const to = typeof req.query.to === 'string' ? req.query.to : t;
    const [counts, agreements, accessExpiring, byContractor, evals] = await Promise.all([
      queryOne<any>(`SELECT (SELECT COUNT(*) FROM contractors WHERE organization_id = ? AND status = 'ACTIVE') AS active_contractors,
          (SELECT COUNT(*) FROM contractor_workers WHERE organization_id = ? AND status = 'ACTIVE' AND site_access = 'GRANTED') AS workers_with_access,
          (SELECT COUNT(*) FROM contractor_attendance WHERE organization_id = ? AND check_out IS NULL) AS on_site,
          (SELECT COUNT(*) FROM contractor_payments WHERE organization_id = ? AND status = 'CALCULATED') AS payments_to_approve`, [orgId, orgId, orgId, orgId]),
      query<any>(`SELECT a.*, c.name AS contractor_name FROM contractor_agreements a JOIN contractors c ON c.id = a.contractor_id
          WHERE a.organization_id = ? AND a.status = 'ACTIVE' ORDER BY a.end_date`, [orgId]),
      query(`SELECT w.id, w.worker_no, w.first_name, w.last_name, w.access_valid_until, c.name AS contractor_name FROM contractor_workers w JOIN contractors c ON c.id = w.contractor_id
          WHERE w.organization_id = ? AND w.status = 'ACTIVE' AND w.site_access = 'GRANTED' AND w.access_valid_until <= ? ORDER BY w.access_valid_until`, [orgId, addDays(t, 14)]),
      query<any>(`SELECT c.name, COUNT(DISTINCT ca.worker_id, ca.work_date) AS worker_days, COALESCE(SUM(ca.minutes), 0) AS minutes,
          (SELECT COALESCE(SUM(p.net_amount), 0) FROM contractor_payments p WHERE p.contractor_id = c.id AND p.status IN ('APPROVED','PAID') AND p.period_end BETWEEN ? AND ?) AS paid
          FROM contractors c LEFT JOIN contractor_workers w ON w.contractor_id = c.id LEFT JOIN contractor_attendance ca ON ca.worker_id = w.id AND ca.work_date BETWEEN ? AND ?
          WHERE c.organization_id = ? GROUP BY c.id ORDER BY c.name`, [from, to, from, to, orgId]),
      query<any>(`SELECT c.name, AVG(ev.overall) AS score, COUNT(*) AS evaluations FROM contractor_evaluations ev JOIN contractors c ON c.id = ev.contractor_id
          WHERE ev.organization_id = ? GROUP BY c.id ORDER BY score DESC`, [orgId]),
    ]);
    const states = agreements.map((a) => ({ ...toCamel(a), state: agreementState(a, t) }));
    res.json({
      from, to,
      activeContractors: n(counts!.active_contractors), workersWithAccess: n(counts!.workers_with_access), onSite: n(counts!.on_site), paymentsToApprove: n(counts!.payments_to_approve),
      expiringAgreements: states.filter((a) => a.state === 'EXPIRING' || a.state === 'EXPIRED'),
      accessExpiring: camelRows(accessExpiring),
      byContractor: byContractor.map((r) => ({ name: r.name, workerDays: n(r.worker_days), hours: Math.round(n(r.minutes) / 6) / 10, paid: n(r.paid) })),
      evaluations: evals.map((e) => ({ name: e.name, score: Math.round(Number(e.score) * 100) / 100, evaluations: n(e.evaluations) })),
    });
  }),
);
