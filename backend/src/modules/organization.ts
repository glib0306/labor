import { Router } from 'express';
import { ah, input, notFound, forbidden } from '../core/http';
import { requirePerm, isGlobal, orgOf } from '../core/auth';
import { orgCrud, camelRows, toCamel } from '../core/crud';
import { audit } from '../core/audit';
import { query, queryOne, execute, nowSql } from '../db/pool';

export const organizationRouter = Router();

// ------------------------------------------------------------ organizations (FR-ORG-001/002)
organizationRouter.get(
  '/organizations',
  requirePerm('org.read'),
  ah(async (req, res) => {
    const rows = isGlobal(req.auth!)
      ? await query('SELECT * FROM organizations ORDER BY name')
      : await query(
          `SELECT DISTINCT o.* FROM organizations o JOIN user_scope_assignments s ON s.organization_id = o.id
            WHERE s.user_id = ? ORDER BY o.name`,
          [req.auth!.userId],
        );
    res.json({ data: camelRows(rows) });
  }),
);

organizationRouter.post(
  '/organizations',
  requirePerm('system.admin'),
  ah(async (req, res) => {
    const i = input(req.body);
    const now = nowSql();
    const values = {
      code: i.str('code', { max: 32, pattern: /^[A-Z0-9_-]+$/i }).toUpperCase(),
      name: i.str('name', { max: 191 }),
      legal_name: i.optStr('legalName') || null,
      industry: i.optStr('industry', { max: 64 }) || null,
      timezone: i.optStr('timezone', { max: 64 }) || 'UTC',
      currency: (i.optStr('currency', { max: 3, pattern: /^[A-Z]{3}$/i }) || 'USD').toUpperCase(),
      employee_no_prefix: (i.optStr('employeeNoPrefix', { max: 16 }) || 'EMP').toUpperCase(),
    };
    const r = await execute(
      `INSERT INTO organizations (code, name, legal_name, industry, timezone, currency, employee_no_prefix, next_employee_no, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'ACTIVE', ?, ?)`,
      [values.code, values.name, values.legal_name, values.industry, values.timezone, values.currency, values.employee_no_prefix, now, now],
    );
    const row = await queryOne('SELECT * FROM organizations WHERE id = ?', [r.insertId]);
    await audit(req, { action: 'CREATE', entityType: 'organization', entityId: r.insertId, organizationId: r.insertId, after: row });
    res.status(201).json(toCamel(row!));
  }),
);

organizationRouter.put(
  '/organizations/:id',
  requirePerm('org.manage'),
  ah(async (req, res) => {
    const id = Number(req.params.id);
    if (orgOf(req) !== id) throw forbidden('Select this organization before editing it');
    const before = await queryOne('SELECT * FROM organizations WHERE id = ?', [id]);
    if (!before) throw notFound('Organization');
    const i = input(req.body);
    const sets: Record<string, unknown> = {};
    const name = i.optStr('name', { max: 191 });
    if (name) sets.name = name;
    const legal = i.optStr('legalName');
    if (legal !== undefined) sets.legal_name = legal;
    const tz = i.optStr('timezone', { max: 64 });
    if (tz) sets.timezone = tz;
    const ind = i.optStr('industry', { max: 64 });
    if (ind !== undefined) sets.industry = ind;
    sets.updated_at = nowSql();
    const cols = Object.keys(sets);
    await execute(`UPDATE organizations SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => sets[c]), id]);
    const after = await queryOne('SELECT * FROM organizations WHERE id = ?', [id]);
    await audit(req, { action: 'UPDATE', entityType: 'organization', entityId: id, organizationId: id, before, after });
    res.json(toCamel(after!));
  }),
);

// ------------------------------------------------------------ structure (FR-ORG-003..012)
const R = { readPerm: 'org.read', writePerm: 'org.manage' };
const code = { col: 'code', key: 'code', type: 'str' as const, required: true, max: 32 };
const name = { col: 'name', key: 'name', type: 'str' as const, required: true, max: 191 };

orgCrud(organizationRouter, { ...R, path: '/companies', table: 'companies', entity: 'company', search: ['code', 'name'],
  fields: [code, name, { col: 'registration_no', key: 'registrationNo', type: 'str', max: 64 }] });

orgCrud(organizationRouter, { ...R, path: '/branches', table: 'branches', entity: 'branch', search: ['code', 'name'], hasStatus: true,
  defaults: { status: 'ACTIVE' },
  fields: [code, name, { col: 'address', key: 'address', type: 'str' },
    { col: 'company_id', key: 'companyId', type: 'int', orgRef: 'companies' }] });

orgCrud(organizationRouter, { ...R, path: '/cost-centers', table: 'cost_centers', entity: 'cost_center', search: ['code', 'name'],
  fields: [code, name] });

orgCrud(organizationRouter, { ...R, path: '/departments', table: 'departments', entity: 'department', search: ['code', 'name'], hasStatus: true,
  defaults: { status: 'ACTIVE' },
  fields: [code, name,
    { col: 'branch_id', key: 'branchId', type: 'int', orgRef: 'branches' },
    { col: 'parent_id', key: 'parentId', type: 'int', orgRef: 'departments' },
    { col: 'cost_center_id', key: 'costCenterId', type: 'int', orgRef: 'cost_centers' },
    { col: 'annual_budget', key: 'annualBudget', type: 'decimal' },
    { col: 'min_daily_staff', key: 'minDailyStaff', type: 'int' }] });

orgCrud(organizationRouter, { ...R, path: '/job-grades', table: 'job_grades', entity: 'job_grade', search: ['code', 'name'],
  fields: [code, name, { col: 'min_salary', key: 'minSalary', type: 'decimal' }, { col: 'max_salary', key: 'maxSalary', type: 'decimal' }] });

orgCrud(organizationRouter, { ...R, path: '/positions', table: 'positions', entity: 'position', search: ['code', 'title'],
  sort: { code: 'code', title: 'title' }, defaultSort: 'title',
  fields: [code, { col: 'title', key: 'title', type: 'str', required: true, max: 191 },
    { col: 'department_id', key: 'departmentId', type: 'int', orgRef: 'departments' },
    { col: 'job_grade_id', key: 'jobGradeId', type: 'int', orgRef: 'job_grades' }] });

orgCrud(organizationRouter, { ...R, path: '/holidays', table: 'holidays', entity: 'holiday', hasCreatedAt: false, hasUpdatedAt: false,
  sort: { date: 'holiday_date' }, defaultSort: 'holiday_date',
  fields: [{ col: 'holiday_date', key: 'holidayDate', type: 'date', required: true }, name,
    { col: 'paid', key: 'paid', type: 'bool', default: 1 }] });

// ------------------------------------------------------------ structure report (FR-ORG-015)
organizationRouter.get(
  '/organization-structure',
  requirePerm('org.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const depts = await query<any>(
      `SELECT d.id, d.code, d.name, d.parent_id, d.branch_id, d.annual_budget, d.min_daily_staff,
              (SELECT COUNT(*) FROM employees e WHERE e.department_id = d.id AND e.status IN ('ACTIVE','ON_LEAVE')) AS headcount
         FROM departments d WHERE d.organization_id = ? ORDER BY d.name`,
      [orgId],
    );
    const byParent = new Map<number | null, any[]>();
    for (const d of depts) {
      const k = d.parent_id || null;
      if (!byParent.has(k)) byParent.set(k, []);
      byParent.get(k)!.push(d);
    }
    const build = (parent: number | null, seen: Set<number>): any[] =>
      (byParent.get(parent) || []).filter((d) => !seen.has(d.id)).map((d) => {
        seen.add(d.id);
        return { ...toCamel(d), headcount: Number(d.headcount), children: build(d.id, seen) };
      });
    res.json({ data: build(null, new Set()) });
  }),
);
