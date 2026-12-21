import { Router, Request } from 'express';
import { PoolConnection } from 'mysql2/promise';
import { ah, input, notFound, conflict, forbidden, badRequest, paging, pageResult, sortClause } from '../core/http';
import { requirePerm, orgOf, can, deptFilterSql, deptScope, assertEmployeeInScope } from '../core/auth';
import { encryptField, decryptField, maskValue } from '../core/crypto';
import { audit } from '../core/audit';
import { camelRows, toCamel } from '../core/crud';
import { query, queryOne, execute, nowSql, withTransaction } from '../db/pool';

export const CATEGORIES = ['PERMANENT', 'TEMPORARY', 'CONTRACT', 'SEASONAL', 'PART_TIME', 'FULL_TIME', 'CASUAL', 'DAILY_WAGE',
  'FREELANCE', 'INTERNSHIP', 'TRAINEE'] as const;
const PAY_BASIS = ['MONTHLY', 'DAILY', 'HOURLY'] as const;

export const employeeRouter = Router();

const LIST_COLS = `e.id, e.employee_no, e.first_name, e.last_name, e.email, e.phone, e.employment_category, e.status, e.hire_date,
  e.department_id, d.name AS department_name, e.position_id, p.title AS position_title, e.branch_id, b.name AS branch_name`;

/** Sensitive fields go out masked unless the user holds employee.sensitive.read; reads of clear values are audited. */
async function presentEmployee(req: Request, row: any): Promise<any> {
  const out: any = toCamel(row);
  delete out.nationalIdEnc;
  if (row.national_id_enc) {
    const clear = decryptField(row.national_id_enc);
    if (can(req, 'employee.sensitive.read')) {
      out.nationalId = clear;
      await audit(req, { action: 'SENSITIVE_READ', entityType: 'employee', entityId: row.id, organizationId: row.organization_id });
    } else {
      out.nationalId = maskValue(clear);
    }
  } else {
    out.nationalId = null;
  }
  return out;
}

async function assertDeptAllowed(req: Request, orgId: number, departmentId: number | null | undefined) {
  const depts = deptScope(req.auth!, orgId);
  if (depts !== null && (departmentId === null || departmentId === undefined || !depts.includes(departmentId))) {
    throw forbidden('Department is outside your scope');
  }
}

async function assertRefs(db: PoolConnection | undefined, orgId: number, refs: { branchId?: number | null; departmentId?: number | null; positionId?: number | null; supervisorId?: number | null }) {
  const checks: [number | null | undefined, string, string][] = [
    [refs.branchId, 'branches', 'branchId'],
    [refs.departmentId, 'departments', 'departmentId'],
    [refs.positionId, 'positions', 'positionId'],
    [refs.supervisorId, 'employees', 'supervisorId'],
  ];
  for (const [id, table, label] of checks) {
    if (id === null || id === undefined) continue;
    const ok = await queryOne(`SELECT id FROM ${table} WHERE id = ? AND organization_id = ?`, [id, orgId], db);
    if (!ok) throw badRequest(`${label} does not exist in this organization`);
  }
}

export interface NewEmployee {
  firstName: string; lastName: string; gender: string | null; dateOfBirth: string | null; nationalId: string | null;
  email: string | null; phone: string | null; address: string | null; branchId: number | null; departmentId: number | null;
  positionId: number | null; supervisorId: number | null; category: string; hireDate: string;
}
export interface NewContract { payBasis: string; baseRate: string; hoursPerWeek: string; endDate: string | null; contractNo: string | null }

/**
 * Registers an employee inside the caller's transaction: number from the organization
 * sequence, HIRE assignment, status history, optional contract and emergency contact, audit.
 * Used by employee registration and by recruitment when an applicant is hired (FR-REC-013).
 */
export async function insertEmployee(conn: PoolConnection, req: Request, orgId: number, e: NewEmployee, c: NewContract | null,
  emergency: { name: string; relationship: string | null; phone: string | null } | null): Promise<any> {
  await assertRefs(conn, orgId, e);
  const org = await queryOne<any>('SELECT employee_no_prefix, next_employee_no, currency FROM organizations WHERE id = ? FOR UPDATE', [orgId], conn);
  if (!org) throw notFound('Organization');
  const employeeNo = `${org.employee_no_prefix}${String(org.next_employee_no).padStart(6, '0')}`;
  await execute('UPDATE organizations SET next_employee_no = next_employee_no + 1 WHERE id = ?', [orgId], conn);
  const now = nowSql();
  const r = await execute(
    `INSERT INTO employees (organization_id, employee_no, first_name, last_name, gender, date_of_birth, national_id_enc, email, phone,
       address, branch_id, department_id, position_id, supervisor_id, employment_category, hire_date, status, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`,
    [orgId, employeeNo, e.firstName, e.lastName, e.gender, e.dateOfBirth, encryptField(e.nationalId), e.email, e.phone, e.address,
      e.branchId, e.departmentId, e.positionId, e.supervisorId, e.category, e.hireDate, now, now],
    conn,
  );
  const id = r.insertId;
  await execute(
    `INSERT INTO employee_assignments (employee_id, branch_id, department_id, position_id, effective_from, reason, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, 'HIRE', ?, ?)`,
    [id, e.branchId, e.departmentId, e.positionId, e.hireDate, req.auth!.userId, now],
    conn,
  );
  await execute(
    `INSERT INTO employee_status_history (employee_id, old_status, new_status, effective_date, reason, changed_by, created_at)
     VALUES (?, NULL, 'ACTIVE', ?, 'Hired', ?, ?)`,
    [id, e.hireDate, req.auth!.userId, now],
    conn,
  );
  if (c) {
    await execute(
      `INSERT INTO employee_contracts (employee_id, contract_no, employment_category, start_date, end_date, pay_basis, base_rate, currency,
         hours_per_week, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
      [id, c.contractNo, e.category, e.hireDate, c.endDate, c.payBasis, c.baseRate, org.currency, c.hoursPerWeek, req.auth!.userId, now],
      conn,
    );
  }
  if (emergency) {
    await execute(
      `INSERT INTO employee_contacts (employee_id, contact_type, name, relationship, phone, created_at) VALUES (?, 'EMERGENCY', ?, ?, ?, ?)`,
      [id, emergency.name, emergency.relationship, emergency.phone, now],
      conn,
    );
  }
  const row = await queryOne<any>('SELECT * FROM employees WHERE id = ?', [id], conn);
  await audit(req, { action: 'CREATE', entityType: 'employee', entityId: id, organizationId: orgId, after: { ...row, contract: c } }, conn);
  return row;
}

// ------------------------------------------------------------ list / search (FR-EMP-020)
employeeRouter.get(
  '/employees',
  requirePerm('employee.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const p = paging(req.query);
    const scope = deptFilterSql(req.auth!, orgId);
    let where = `WHERE e.organization_id = ?${scope.sql}`;
    const params: any[] = [orgId, ...scope.params];
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q) {
      where += ' AND (e.employee_no LIKE ? OR e.first_name LIKE ? OR e.last_name LIKE ? OR CONCAT(e.first_name, " ", e.last_name) LIKE ? OR e.email LIKE ?)';
      params.push(`${q}%`, `${q}%`, `${q}%`, `%${q}%`, `${q}%`);
    }
    for (const [key, col] of [['departmentId', 'e.department_id'], ['branchId', 'e.branch_id']] as const) {
      if (req.query[key]) {
        where += ` AND ${col} = ?`;
        params.push(Number(req.query[key]));
      }
    }
    if (typeof req.query.status === 'string' && req.query.status) {
      where += ' AND e.status = ?';
      params.push(req.query.status);
    }
    if (typeof req.query.category === 'string' && req.query.category) {
      where += ' AND e.employment_category = ?';
      params.push(req.query.category);
    }
    const order = sortClause(req.query, { employeeNo: 'e.employee_no', lastName: 'e.last_name', hireDate: 'e.hire_date', status: 'e.status' }, 'e.last_name, e.first_name');
    const total = (await queryOne<any>(`SELECT COUNT(*) AS n FROM employees e ${where}`, params))!.n;
    const rows = await query(
      `SELECT ${LIST_COLS} FROM employees e
         LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN positions p ON p.id = e.position_id
         LEFT JOIN branches b ON b.id = e.branch_id
       ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
      [...params, p.pageSize, p.offset],
    );
    res.json(pageResult(camelRows(rows), Number(total), p));
  }),
);

// ------------------------------------------------------------ profile
employeeRouter.get(
  '/employees/:id',
  requirePerm('employee.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const emp = await assertEmployeeInScope(req, orgId, Number(req.params.id));
    const [contracts, assignments, contacts, history, skills] = await Promise.all([
      query('SELECT * FROM employee_contracts WHERE employee_id = ? ORDER BY start_date DESC', [emp.id]),
      query(
        `SELECT a.*, d.name AS department_name, p.title AS position_title, b.name AS branch_name FROM employee_assignments a
           LEFT JOIN departments d ON d.id = a.department_id LEFT JOIN positions p ON p.id = a.position_id
           LEFT JOIN branches b ON b.id = a.branch_id WHERE a.employee_id = ? ORDER BY a.effective_from DESC, a.id DESC`,
        [emp.id],
      ),
      query('SELECT * FROM employee_contacts WHERE employee_id = ? ORDER BY id', [emp.id]),
      query('SELECT * FROM employee_status_history WHERE employee_id = ? ORDER BY id DESC', [emp.id]),
      query('SELECT * FROM employee_skills WHERE employee_id = ? ORDER BY skill_code', [emp.id]),
    ]);
    const showPay = can(req, 'payroll.read') || can(req, 'employee.sensitive.read');
    res.json({
      ...(await presentEmployee(req, emp)),
      contracts: camelRows(contracts).map((c: any) => (showPay ? c : { ...c, baseRate: null })),
      assignments: camelRows(assignments),
      contacts: camelRows(contacts),
      statusHistory: camelRows(history),
      skills: camelRows(skills),
    });
  }),
);

// ------------------------------------------------------------ register (FR-EMP-001/002/004..008)
employeeRouter.post(
  '/employees',
  requirePerm('employee.write'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const e = {
      firstName: i.str('firstName', { max: 96 }),
      lastName: i.str('lastName', { max: 96 }),
      gender: i.optStr('gender', { max: 16 }) || null,
      dateOfBirth: i.optDate('dateOfBirth') || null,
      nationalId: i.optStr('nationalId', { max: 64 }) || null,
      email: i.optStr('email', { max: 191, pattern: /^[^\s@]+@[^\s@]+$/ }) || null,
      phone: i.optStr('phone', { max: 48 }) || null,
      address: i.optStr('address') || null,
      branchId: i.optInt('branchId') || null,
      departmentId: i.optInt('departmentId') || null,
      positionId: i.optInt('positionId') || null,
      supervisorId: i.optInt('supervisorId') || null,
      category: i.oneOf('employmentCategory', CATEGORIES),
      hireDate: i.date('hireDate'),
    };
    const contract = req.body && req.body.contract ? input(req.body.contract) : null;
    const c = contract
      ? {
          payBasis: contract.oneOf('payBasis', PAY_BASIS),
          baseRate: contract.decimal('baseRate', { min: 0 }),
          hoursPerWeek: contract.optDecimal('hoursPerWeek', { min: 0 }) || '40',
          endDate: contract.optDate('endDate') || null,
          contractNo: contract.optStr('contractNo', { max: 64 }) || null,
        }
      : null;
    if (c && c.endDate && c.endDate < e.hireDate) throw badRequest('contract.endDate must be on or after hireDate');
    const ec = req.body && req.body.emergencyContact ? input(req.body.emergencyContact) : null;
    const emergency = ec
      ? { name: ec.str('name', { max: 191 }), relationship: ec.optStr('relationship', { max: 64 }) || null, phone: ec.optStr('phone', { max: 48 }) || null }
      : null;
    await assertDeptAllowed(req, orgId, e.departmentId);

    const created = await withTransaction((conn) => insertEmployee(conn, req, orgId, e, c, emergency));
    res.status(201).json(await presentEmployee(req, created));
  }),
);

// ------------------------------------------------------------ update with optimistic locking
employeeRouter.put(
  '/employees/:id',
  requirePerm('employee.write'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const before = await assertEmployeeInScope(req, orgId, Number(req.params.id));
    const i = input(req.body);
    const version = i.int('version', { min: 1 });
    const sets: Record<string, unknown> = {};
    const strField = (key: string, col: string, max = 191, pattern?: RegExp) => {
      const v = i.optStr(key, { max, pattern });
      if (v !== undefined) sets[col] = v;
    };
    strField('firstName', 'first_name', 96);
    strField('lastName', 'last_name', 96);
    strField('gender', 'gender', 16);
    strField('email', 'email', 191, /^[^\s@]+@[^\s@]+$/);
    strField('phone', 'phone', 48);
    strField('address', 'address', 255);
    const dob = i.optDate('dateOfBirth');
    if (dob !== undefined) sets.date_of_birth = dob;
    const nid = i.optStr('nationalId', { max: 64 });
    if (nid !== undefined) sets.national_id_enc = encryptField(nid);
    const cat = i.optOneOf('employmentCategory', CATEGORIES);
    if (cat) sets.employment_category = cat;
    const sup = i.optInt('supervisorId');
    if (sup !== undefined) {
      if (sup === before.id) throw badRequest('An employee cannot supervise themselves');
      await assertRefs(undefined, orgId, { supervisorId: sup });
      sets.supervisor_id = sup;
    }
    if (req.body.departmentId !== undefined || req.body.positionId !== undefined || req.body.branchId !== undefined) {
      throw badRequest('Use POST /employees/:id/transfer to change branch, department or position');
    }
    if (!Object.keys(sets).length) throw badRequest('Nothing to update');
    sets.updated_at = nowSql();
    const cols = Object.keys(sets);
    const r = await execute(
      `UPDATE employees SET ${cols.map((c) => `${c} = ?`).join(', ')}, version = version + 1 WHERE id = ? AND version = ?`,
      [...cols.map((c) => sets[c]), before.id, version],
    );
    if (!r.affectedRows) throw conflict('This employee was changed by someone else. Reload and try again.');
    const after = await queryOne<any>('SELECT * FROM employees WHERE id = ?', [before.id]);
    await audit(req, { action: 'UPDATE', entityType: 'employee', entityId: before.id, organizationId: orgId, before, after });
    res.json(await presentEmployee(req, after));
  }),
);

// ------------------------------------------------------------ transfer / promotion (FR-EMP-009..012, BR-003)
employeeRouter.post(
  '/employees/:id/transfer',
  requirePerm('employee.write'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const emp = await assertEmployeeInScope(req, orgId, Number(req.params.id));
    if (['TERMINATED', 'RETIRED'].includes(emp.status)) throw conflict('Employee is no longer active');
    const i = input(req.body);
    const effectiveFrom = i.date('effectiveFrom');
    const reason = i.optOneOf('reason', ['TRANSFER', 'PROMOTION', 'REORGANIZATION'] as const) || 'TRANSFER';
    const target = {
      branchId: i.optInt('branchId'),
      departmentId: i.optInt('departmentId'),
      positionId: i.optInt('positionId'),
    };
    const next = {
      branchId: target.branchId === undefined ? emp.branch_id : target.branchId,
      departmentId: target.departmentId === undefined ? emp.department_id : target.departmentId,
      positionId: target.positionId === undefined ? emp.position_id : target.positionId,
    };
    if (next.branchId === emp.branch_id && next.departmentId === emp.department_id && next.positionId === emp.position_id) {
      throw badRequest('Transfer does not change branch, department or position');
    }
    await assertDeptAllowed(req, orgId, next.departmentId);
    const notes = i.optStr('notes', { max: 500 }) || null;
    await withTransaction(async (conn) => {
      await assertRefs(conn, orgId, next);
      const last = await queryOne<any>(
        'SELECT * FROM employee_assignments WHERE employee_id = ? AND effective_to IS NULL ORDER BY effective_from DESC LIMIT 1 FOR UPDATE',
        [emp.id],
        conn,
      );
      if (last && last.effective_from >= effectiveFrom) throw badRequest('effectiveFrom must be after the current assignment start date');
      if (last) {
        await execute('UPDATE employee_assignments SET effective_to = DATE_SUB(?, INTERVAL 1 DAY) WHERE id = ?', [effectiveFrom, last.id], conn);
      }
      await execute(
        `INSERT INTO employee_assignments (employee_id, branch_id, department_id, position_id, effective_from, reason, notes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [emp.id, next.branchId, next.departmentId, next.positionId, effectiveFrom, reason, notes, req.auth!.userId, nowSql()],
        conn,
      );
      await execute(
        'UPDATE employees SET branch_id = ?, department_id = ?, position_id = ?, version = version + 1, updated_at = ? WHERE id = ?',
        [next.branchId, next.departmentId, next.positionId, nowSql(), emp.id],
        conn,
      );
      await audit(req, { action: reason, entityType: 'employee', entityId: emp.id, organizationId: orgId,
        before: { branchId: emp.branch_id, departmentId: emp.department_id, positionId: emp.position_id }, after: { ...next, effectiveFrom } }, conn);
    });
    res.json(await presentEmployee(req, await queryOne('SELECT * FROM employees WHERE id = ?', [emp.id])));
  }),
);

// ------------------------------------------------------------ termination / retirement (FR-EMP-018/019)
employeeRouter.post(
  '/employees/:id/terminate',
  requirePerm('employee.terminate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const emp = await assertEmployeeInScope(req, orgId, Number(req.params.id));
    if (['TERMINATED', 'RETIRED'].includes(emp.status)) throw conflict('Employee is already separated');
    const i = input(req.body);
    const effectiveDate = i.date('effectiveDate');
    const type = i.optOneOf('type', ['TERMINATED', 'RETIRED'] as const) || 'TERMINATED';
    const reason = i.str('reason', { max: 255 });
    if (effectiveDate < emp.hire_date) throw badRequest('effectiveDate is before the hire date');
    await withTransaction(async (conn) => {
      await execute(
        'UPDATE employees SET status = ?, termination_date = ?, termination_reason = ?, version = version + 1, updated_at = ? WHERE id = ?',
        [type, effectiveDate, reason, nowSql(), emp.id],
        conn,
      );
      await execute('UPDATE employee_assignments SET effective_to = ? WHERE employee_id = ? AND effective_to IS NULL', [effectiveDate, emp.id], conn);
      await execute(
        "UPDATE employee_contracts SET status = 'TERMINATED', end_date = LEAST(COALESCE(end_date, ?), ?) WHERE employee_id = ? AND status = 'ACTIVE'",
        [effectiveDate, effectiveDate, emp.id],
        conn,
      );
      await execute(
        `INSERT INTO employee_status_history (employee_id, old_status, new_status, effective_date, reason, changed_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [emp.id, emp.status, type, effectiveDate, reason, req.auth!.userId, nowSql()],
        conn,
      );
      await execute("UPDATE users SET status = 'DISABLED', updated_at = ? WHERE employee_id = ?", [nowSql(), emp.id], conn);
      await audit(req, { action: type === 'RETIRED' ? 'RETIRE' : 'TERMINATE', entityType: 'employee', entityId: emp.id, organizationId: orgId,
        before: { status: emp.status }, after: { status: type, effectiveDate, reason } }, conn);
    });
    res.json(await presentEmployee(req, await queryOne('SELECT * FROM employees WHERE id = ?', [emp.id])));
  }),
);

// ------------------------------------------------------------ contracts (FR-EMP-008, FR-EMP-016)
employeeRouter.post(
  '/employees/:id/contracts',
  requirePerm('employee.write'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const emp = await assertEmployeeInScope(req, orgId, Number(req.params.id));
    const i = input(req.body);
    const c = {
      startDate: i.date('startDate'),
      endDate: i.optDate('endDate') || null,
      payBasis: i.oneOf('payBasis', PAY_BASIS),
      baseRate: i.decimal('baseRate', { min: 0 }),
      hoursPerWeek: i.optDecimal('hoursPerWeek', { min: 0 }) || '40',
      contractNo: i.optStr('contractNo', { max: 64 }) || null,
    };
    if (c.endDate && c.endDate < c.startDate) throw badRequest('endDate must be on or after startDate');
    const org = (await queryOne<any>('SELECT currency FROM organizations WHERE id = ?', [orgId]))!;
    const id = await withTransaction(async (conn) => {
      // A new contract closes the previous active one the day before it starts.
      await execute(
        `UPDATE employee_contracts SET status = 'EXPIRED', end_date = COALESCE(LEAST(end_date, DATE_SUB(?, INTERVAL 1 DAY)), DATE_SUB(?, INTERVAL 1 DAY))
          WHERE employee_id = ? AND status = 'ACTIVE' AND start_date < ?`,
        [c.startDate, c.startDate, emp.id, c.startDate],
        conn,
      );
      const r = await execute(
        `INSERT INTO employee_contracts (employee_id, contract_no, employment_category, start_date, end_date, pay_basis, base_rate, currency,
           hours_per_week, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
        [emp.id, c.contractNo, emp.employment_category, c.startDate, c.endDate, c.payBasis, c.baseRate, org.currency, c.hoursPerWeek, req.auth!.userId, nowSql()],
        conn,
      );
      await audit(req, { action: 'CONTRACT_CREATE', entityType: 'employee_contract', entityId: r.insertId, organizationId: orgId, after: { employeeId: emp.id, ...c } }, conn);
      return r.insertId;
    });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM employee_contracts WHERE id = ?', [id]))!));
  }),
);

employeeRouter.post(
  '/employees/:id/contacts',
  requirePerm('employee.write'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const emp = await assertEmployeeInScope(req, orgId, Number(req.params.id));
    const i = input(req.body);
    const r = await execute(
      'INSERT INTO employee_contacts (employee_id, contact_type, name, relationship, phone, email, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [emp.id, i.oneOf('contactType', ['EMERGENCY', 'PERSONAL', 'WORK'] as const), i.str('name', { max: 191 }),
        i.optStr('relationship', { max: 64 }) || null, i.optStr('phone', { max: 48 }) || null, i.optStr('email', { max: 191 }) || null, nowSql()],
    );
    await audit(req, { action: 'CONTACT_CREATE', entityType: 'employee', entityId: emp.id, organizationId: orgId });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM employee_contacts WHERE id = ?', [r.insertId]))!));
  }),
);

employeeRouter.put(
  '/employees/:id/skills',
  requirePerm('employee.write'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const emp = await assertEmployeeInScope(req, orgId, Number(req.params.id));
    const i = input(req.body);
    const skill = i.str('skillCode', { max: 64 }).toUpperCase();
    const level = i.int('level', { min: 1, max: 5 });
    await execute(
      `INSERT INTO employee_skills (employee_id, skill_code, level, certified_until) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE level = VALUES(level), certified_until = VALUES(certified_until)`,
      [emp.id, skill, level, i.optDate('certifiedUntil') || null],
    );
    await audit(req, { action: 'SKILL_SET', entityType: 'employee', entityId: emp.id, organizationId: orgId, after: { skill, level } });
    res.json({ data: camelRows(await query('SELECT * FROM employee_skills WHERE employee_id = ? ORDER BY skill_code', [emp.id])) });
  }),
);

// Contracts ending within N days (FR-EMP-016).
employeeRouter.get(
  '/employee-reports/expiring-contracts',
  requirePerm('employee.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const days = Math.min(365, Math.max(1, parseInt(String(req.query.days || '30'), 10) || 30));
    const scope = deptFilterSql(req.auth!, orgId);
    const rows = await query(
      `SELECT c.id AS contract_id, c.end_date, c.pay_basis, e.id AS employee_id, e.employee_no, e.first_name, e.last_name, d.name AS department_name
         FROM employee_contracts c JOIN employees e ON e.id = c.employee_id LEFT JOIN departments d ON d.id = e.department_id
        WHERE e.organization_id = ? AND c.status = 'ACTIVE' AND c.end_date IS NOT NULL
          AND c.end_date BETWEEN UTC_DATE() AND DATE_ADD(UTC_DATE(), INTERVAL ? DAY)${scope.sql}
        ORDER BY c.end_date`,
      [orgId, days, ...scope.params],
    );
    res.json({ data: camelRows(rows) });
  }),
);
