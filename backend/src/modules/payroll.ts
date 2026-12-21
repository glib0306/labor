import { Router } from 'express';
import { ah, input, badRequest, notFound, conflict, forbidden } from '../core/http';
import { requirePerm, orgOf, can, deptFilterSql, assertEmployeeInScope } from '../core/auth';
import { orgCrud, camelRows, toCamel } from '../core/crud';
import { audit, recordWorkflowAction } from '../core/audit';
import { notify, usersWithPermission } from '../core/realtime';
import { sha256 } from '../core/crypto';
import { query, queryOne, execute, nowSql, withTransaction } from '../db/pool';
import { calculatePay, PayrollInput } from '../domain/payrollCalc';
import { Dec } from '../domain/decimal';
import { eachDate, weekday } from '../domain/time';
import { getSettings } from './settings';
import { countLeaveDays } from './leave';

export const payrollRouter = Router();

// ------------------------------------------------------------ configuration (FR-PAY-001..004, 008, 011)
orgCrud(payrollRouter, {
  path: '/payroll/components', table: 'salary_components', entity: 'salary_component', readPerm: 'payroll.read', writePerm: 'payroll.configure',
  hasUpdatedAt: false, hasStatus: true, defaults: { status: 'ACTIVE' }, search: ['code', 'name'],
  fields: [
    { col: 'code', key: 'code', type: 'str', required: true, max: 32 },
    { col: 'name', key: 'name', type: 'str', required: true, max: 191 },
    { col: 'kind', key: 'kind', type: 'enum', required: true, values: ['ALLOWANCE', 'DEDUCTION'] },
    { col: 'calc_method', key: 'calcMethod', type: 'enum', required: true, values: ['FIXED', 'PERCENT_OF_BASIC'] },
    { col: 'default_value', key: 'defaultValue', type: 'decimal', required: true, scale: 4 },
    { col: 'taxable', key: 'taxable', type: 'bool', default: 1 },
  ],
});

orgCrud(payrollRouter, {
  path: '/payroll/tax-rules', table: 'tax_rules', entity: 'tax_rule', readPerm: 'payroll.read', writePerm: 'payroll.configure',
  hasCreatedAt: false, hasUpdatedAt: false, sort: { lower: 'lower_bound' }, defaultSort: 'effective_from DESC, lower_bound',
  fields: [
    { col: 'name', key: 'name', type: 'str', required: true, max: 191 },
    { col: 'lower_bound', key: 'lowerBound', type: 'decimal', required: true },
    { col: 'upper_bound', key: 'upperBound', type: 'decimal' },
    { col: 'rate', key: 'rate', type: 'decimal', required: true, scale: 4 },
    { col: 'effective_from', key: 'effectiveFrom', type: 'date', required: true },
    { col: 'effective_to', key: 'effectiveTo', type: 'date' },
  ],
});

payrollRouter.post(
  '/payroll/periods',
  requirePerm('payroll.configure'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const start = i.date('startDate');
    const end = i.date('endDate');
    const pay = i.date('payDate');
    if (end < start) throw badRequest('endDate must be on or after startDate');
    if (eachDate(start, end).length > 31) throw badRequest('A payroll period can be at most 31 days');
    const overlap = await queryOne('SELECT id FROM payroll_periods WHERE organization_id = ? AND start_date <= ? AND end_date >= ?', [orgId, end, start]);
    if (overlap) throw conflict('Period overlaps an existing payroll period');
    const r = await execute(
      "INSERT INTO payroll_periods (organization_id, code, start_date, end_date, pay_date, status, created_at) VALUES (?, ?, ?, ?, ?, 'OPEN', ?)",
      [orgId, i.optStr('code', { max: 32 }) || start.slice(0, 7), start, end, pay, nowSql()],
    );
    await audit(req, { action: 'CREATE', entityType: 'payroll_period', entityId: r.insertId, organizationId: orgId, after: req.body });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM payroll_periods WHERE id = ?', [r.insertId]))!));
  }),
);

payrollRouter.get(
  '/payroll/periods',
  requirePerm('payroll.read'),
  ah(async (req, res) => {
    res.json({ data: camelRows(await query('SELECT * FROM payroll_periods WHERE organization_id = ? ORDER BY start_date DESC', [orgOf(req)])) });
  }),
);

payrollRouter.post(
  '/payroll/employee-components',
  requirePerm('payroll.configure'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const emp = await assertEmployeeInScope(req, orgId, i.int('employeeId'));
    const comp = await queryOne<any>('SELECT id FROM salary_components WHERE id = ? AND organization_id = ?', [i.int('componentId'), orgId]);
    if (!comp) throw notFound('Salary component');
    const from = i.date('effectiveFrom');
    const r = await execute(
      'INSERT INTO employee_salary_assignments (employee_id, component_id, value_override, effective_from, effective_to, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [emp.id, comp.id, i.optDecimal('valueOverride', { scale: 4 }) || null, from, i.optDate('effectiveTo') || null, nowSql()],
    );
    await audit(req, { action: 'SALARY_COMPONENT_ASSIGN', entityType: 'employee', entityId: emp.id, organizationId: orgId, after: req.body });
    res.status(201).json({ id: r.insertId });
  }),
);

payrollRouter.get(
  '/payroll/employee-components',
  requirePerm('payroll.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const emp = await assertEmployeeInScope(req, orgId, input(req.query).int('employeeId'));
    const rows = await query(
      `SELECT a.*, c.code, c.name, c.kind, c.calc_method, c.default_value, c.taxable FROM employee_salary_assignments a
         JOIN salary_components c ON c.id = a.component_id WHERE a.employee_id = ? ORDER BY a.effective_from DESC`,
      [emp.id],
    );
    res.json({ data: camelRows(rows) });
  }),
);

payrollRouter.post(
  '/payroll/loans',
  requirePerm('payroll.configure'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const emp = await assertEmployeeInScope(req, orgId, i.int('employeeId'));
    const principal = i.decimal('principal', { min: 0.01 });
    const installment = i.decimal('monthlyInstallment', { min: 0.01 });
    const r = await execute(
      `INSERT INTO employee_loans (employee_id, principal, monthly_installment, outstanding, start_date, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
      [emp.id, principal, installment, principal, i.date('startDate'), req.auth!.userId, nowSql()],
    );
    await audit(req, { action: 'LOAN_CREATE', entityType: 'employee_loan', entityId: r.insertId, organizationId: orgId, after: req.body });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM employee_loans WHERE id = ?', [r.insertId]))!));
  }),
);

payrollRouter.get(
  '/payroll/loans',
  requirePerm('payroll.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const scope = deptFilterSql(req.auth!, orgId);
    const rows = await query(
      `SELECT l.*, e.employee_no, e.first_name, e.last_name FROM employee_loans l JOIN employees e ON e.id = l.employee_id
        WHERE e.organization_id = ?${scope.sql} ORDER BY l.created_at DESC LIMIT 1000`,
      [orgId, ...scope.params],
    );
    res.json({ data: camelRows(rows) });
  }),
);

/** Bonuses, incentives, one-off deductions and corrections to finalized payroll (FR-PAY-006/007/015, BR-010). */
payrollRouter.post(
  '/payroll/adjustments',
  requirePerm('payroll.configure'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const emp = await assertEmployeeInScope(req, orgId, i.int('employeeId'));
    const period = await queryOne<any>('SELECT * FROM payroll_periods WHERE id = ? AND organization_id = ?', [i.int('periodId'), orgId]);
    if (!period) throw notFound('Payroll period');
    const correctsRunId = i.optInt('correctsRunId') || null;
    const r = await execute(
      `INSERT INTO payroll_adjustments (organization_id, employee_id, period_id, kind, code, description, amount, taxable, corrects_run_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [orgId, emp.id, period.id, i.oneOf('kind', ['EARNING', 'DEDUCTION'] as const), i.str('code', { max: 32 }).toUpperCase(),
        i.str('description', { max: 255 }), i.decimal('amount', { min: 0.01 }), i.bool('taxable', true) ? 1 : 0, correctsRunId, req.auth!.userId, nowSql()],
    );
    await audit(req, { action: 'ADJUSTMENT_CREATE', entityType: 'payroll_adjustment', entityId: r.insertId, organizationId: orgId, after: req.body });
    res.status(201).json(toCamel((await queryOne('SELECT * FROM payroll_adjustments WHERE id = ?', [r.insertId]))!));
  }),
);

payrollRouter.get(
  '/payroll/adjustments',
  requirePerm('payroll.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const periodId = input(req.query).int('periodId');
    const rows = await query(
      `SELECT a.*, e.employee_no, e.first_name, e.last_name FROM payroll_adjustments a JOIN employees e ON e.id = a.employee_id
        WHERE a.organization_id = ? AND a.period_id = ? ORDER BY a.created_at`,
      [orgId, periodId],
    );
    res.json({ data: camelRows(rows) });
  }),
);

// ------------------------------------------------------------ runs (FR-PAY-012..019)
async function loadRun(orgId: number, id: string | number) {
  const run = await queryOne<any>(
    `SELECT r.*, p.code AS period_code, p.start_date, p.end_date, p.pay_date FROM payroll_runs r JOIN payroll_periods p ON p.id = r.period_id
      WHERE r.id = ? AND r.organization_id = ?`,
    [id, orgId],
  );
  if (!run) throw notFound('Payroll run');
  return run;
}

payrollRouter.post(
  '/payroll/runs',
  requirePerm('payroll.calculate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const i = input(req.body);
    const period = await queryOne<any>('SELECT * FROM payroll_periods WHERE id = ? AND organization_id = ?', [i.int('periodId'), orgId]);
    if (!period) throw notFound('Payroll period');
    if (period.status !== 'OPEN') throw conflict('Payroll period is closed');
    const runType = i.optOneOf('runType', ['REGULAR', 'OFF_CYCLE'] as const) || 'REGULAR';
    if (runType === 'REGULAR') {
      const existing = await queryOne<any>("SELECT id, status FROM payroll_runs WHERE period_id = ? AND run_type = 'REGULAR' AND status <> 'CANCELLED'", [period.id]);
      if (existing) throw conflict(`A regular run already exists for this period (#${existing.id}, ${existing.status})`);
    }
    const id = await withTransaction(async (conn) => {
      const n = await queryOne<any>('SELECT COALESCE(MAX(run_no), 0) + 1 AS n FROM payroll_runs WHERE period_id = ? FOR UPDATE', [period.id], conn);
      const r = await execute(
        "INSERT INTO payroll_runs (organization_id, period_id, run_no, run_type, status, created_by, version, created_at) VALUES (?, ?, ?, ?, 'DRAFT', ?, 1, ?)",
        [orgId, period.id, n.n, runType, req.auth!.userId, nowSql()], conn);
      await audit(req, { action: 'CREATE', entityType: 'payroll_run', entityId: r.insertId, organizationId: orgId, after: { periodId: period.id, runType } }, conn);
      return r.insertId;
    });
    res.status(201).json(toCamel(await loadRun(orgId, id)));
  }),
);

payrollRouter.get(
  '/payroll/runs',
  requirePerm('payroll.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const params: any[] = [orgId];
    let extra = '';
    if (req.query.periodId) { extra = ' AND r.period_id = ?'; params.push(Number(req.query.periodId)); }
    const rows = await query(
      `SELECT r.*, p.code AS period_code, p.start_date, p.end_date FROM payroll_runs r JOIN payroll_periods p ON p.id = r.period_id
        WHERE r.organization_id = ?${extra} ORDER BY p.start_date DESC, r.run_no DESC LIMIT 200`,
      params,
    );
    res.json({ data: camelRows(rows) });
  }),
);

payrollRouter.get(
  '/payroll/runs/:id',
  requirePerm('payroll.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const run = await loadRun(orgId, req.params.id);
    const scope = deptFilterSql(req.auth!, orgId);
    const details = await query(
      `SELECT pd.*, e.employee_no, e.first_name, e.last_name, d.name AS department_name FROM payroll_details pd
         JOIN employees e ON e.id = pd.employee_id LEFT JOIN departments d ON d.id = pd.department_id
        WHERE pd.run_id = ?${scope.sql} ORDER BY e.last_name, e.first_name`,
      [run.id, ...scope.params],
    );
    const actions = await query(
      `SELECT w.*, u.display_name AS approver_name FROM workflow_actions w LEFT JOIN users u ON u.id = w.approver_id
        WHERE w.entity_type = 'payroll_run' AND w.entity_id = ? ORDER BY w.id`,
      [run.id],
    );
    res.json({ ...toCamel(run), details: camelRows(details), workflow: camelRows(actions) });
  }),
);

payrollRouter.get(
  '/payroll/details/:detailId/items',
  requirePerm('payroll.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const d = await queryOne<any>(
      'SELECT pd.* FROM payroll_details pd JOIN payroll_runs r ON r.id = pd.run_id WHERE pd.id = ? AND r.organization_id = ?',
      [req.params.detailId, orgId]);
    if (!d) throw notFound('Payroll detail');
    await assertEmployeeInScope(req, orgId, d.employee_id);
    res.json({ data: camelRows(await query('SELECT * FROM payroll_items WHERE detail_id = ? ORDER BY id', [d.id])) });
  }),
);

/** Calculates or recalculates a DRAFT/CALCULATED run from approved source records (BR-008). */
payrollRouter.post(
  '/payroll/runs/:id/calculate',
  requirePerm('payroll.calculate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const run = await loadRun(orgId, req.params.id);
    if (!['DRAFT', 'CALCULATED'].includes(run.status)) throw conflict(`Run is ${run.status}; only draft or calculated runs can be recalculated`);
    const start: string = run.start_date;
    const end: string = run.end_date;
    const periodDays = eachDate(start, end).length;
    const s = await getSettings(orgId);
    const settings = {
      overtimeMultiplier: s['payroll.overtime_multiplier'],
      holidayOvertimeMultiplier: s['payroll.holiday_overtime_multiplier'],
      monthlyDayDivisor: s['payroll.monthly_day_divisor'],
      deductAbsences: s['payroll.deduct_absences'] === 'true',
    };

    const employees = await query<any>(
      `SELECT e.id, e.department_id, e.hire_date, e.termination_date,
              c.pay_basis, c.base_rate, c.hours_per_week
         FROM employees e
         JOIN employee_contracts c ON c.id = (
           SELECT c2.id FROM employee_contracts c2 WHERE c2.employee_id = e.id AND c2.start_date <= ?
              AND (c2.end_date IS NULL OR c2.end_date >= ?) ORDER BY c2.start_date DESC, c2.id DESC LIMIT 1)
        WHERE e.organization_id = ? AND e.hire_date <= ? AND (e.termination_date IS NULL OR e.termination_date >= ?)`,
      [end, start, orgId, end, start],
    );
    const brackets = (await query<any>(
      'SELECT lower_bound, upper_bound, rate FROM tax_rules WHERE organization_id = ? AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)',
      [orgId, end, end],
    )).map((b) => ({ lower: b.lower_bound, upper: b.upper_bound, rate: b.rate }));
    const holidays = await query<any>('SELECT holiday_date, paid FROM holidays WHERE organization_id = ? AND holiday_date BETWEEN ? AND ?', [orgId, start, end]);

    const warnings: { employeeId: number; message: string }[] = [];
    const results: { emp: any; out: ReturnType<typeof calculatePay> & { meta: any } }[] = [];

    for (const emp of employees) {
      const from = emp.hire_date > start ? emp.hire_date : start;
      const to = emp.termination_date && emp.termination_date < end ? emp.termination_date : end;
      const employedDays = eachDate(from, to).length;
      const att = await queryOne<any>(
        `SELECT COUNT(*) AS days, SUM(status IN ('PRESENT','INCOMPLETE')) AS worked, SUM(status = 'ABSENT') AS absent,
                SUM(IF(flags LIKE '%WORKED_ON_HOLIDAY%', overtime_minutes, 0)) AS hol_ot,
                SUM(IF(flags LIKE '%WORKED_ON_HOLIDAY%', 0, overtime_minutes)) AS ot,
                SUM(GREATEST(worked_minutes - overtime_minutes, 0)) AS regular_minutes
           FROM attendance_records WHERE employee_id = ? AND work_date BETWEEN ? AND ?`,
        [emp.id, from, to],
      );
      if (!Number(att.days)) warnings.push({ employeeId: emp.id, message: 'No processed attendance in this period' });
      const leaves = await query<any>(
        `SELECT lr.start_date, lr.end_date, lr.days, lt.paid FROM leave_requests lr JOIN leave_types lt ON lt.id = lr.leave_type_id
          WHERE lr.employee_id = ? AND lr.status = 'APPROVED' AND lr.start_date <= ? AND lr.end_date >= ?`,
        [emp.id, to, from],
      );
      let paidLeave = Dec.zero();
      let unpaidLeave = Dec.zero();
      for (const l of leaves) {
        const ls = l.start_date < from ? from : l.start_date;
        const le = l.end_date > to ? to : l.end_date;
        // Half-day requests keep their stored 0.5; clipped multi-day leave is recounted inside the period.
        const days = ls === l.start_date && le === l.end_date ? Dec.of(l.days) : Dec.of(await countLeaveDays(orgId, ls, le, false));
        if (l.paid) paidLeave = paidLeave.add(days); else unpaidLeave = unpaidLeave.add(days);
      }
      const paidHolidays = holidays.filter((h) => h.paid && h.holiday_date >= from && h.holiday_date <= to && ![0, 6].includes(weekday(h.holiday_date))).length;
      const components = (await query<any>(
        `SELECT c.code, c.name, c.kind, c.calc_method, COALESCE(a.value_override, c.default_value) AS value, c.taxable
           FROM employee_salary_assignments a JOIN salary_components c ON c.id = a.component_id
          WHERE a.employee_id = ? AND c.status = 'ACTIVE' AND a.effective_from <= ? AND (a.effective_to IS NULL OR a.effective_to >= ?)`,
        [emp.id, end, end],
      )).map((c) => ({ code: c.code, name: c.name, kind: c.kind, calcMethod: c.calc_method, value: c.value, taxable: !!c.taxable }));
      const adjustments = (await query<any>(
        'SELECT code, description, kind, amount, taxable FROM payroll_adjustments WHERE employee_id = ? AND period_id = ?',
        [emp.id, run.period_id],
      )).map((a) => ({ code: a.code, description: a.description, kind: a.kind, amount: a.amount, taxable: !!a.taxable }));
      const loans = (await query<any>(
        "SELECT id, LEAST(monthly_installment, outstanding) AS amt FROM employee_loans WHERE employee_id = ? AND status = 'ACTIVE' AND start_date <= ?",
        [emp.id, end],
      )).map((l) => ({ loanId: l.id, amount: l.amt }));

      const workedDays = Number(att.worked || 0);
      const inp: PayrollInput = {
        payBasis: emp.pay_basis, baseRate: emp.base_rate, hoursPerWeek: emp.hours_per_week, periodDays, employedDays,
        paidDays: workedDays + paidLeave.toNumber() + paidHolidays,
        workedHours: Dec.of(Number(att.regular_minutes || 0)).div(60).toFixed(2),
        paidLeaveDays: paidLeave.toNumber(), absentDays: Number(att.absent || 0), unpaidLeaveDays: unpaidLeave.toNumber(),
        overtimeHours: Dec.of(Number(att.ot || 0)).div(60).toFixed(2),
        holidayOvertimeHours: Dec.of(Number(att.hol_ot || 0)).div(60).toFixed(2),
        components, adjustments, loanInstallments: loans, taxBrackets: brackets, settings,
      };
      const out = calculatePay(inp);
      out.warnings.forEach((w) => warnings.push({ employeeId: emp.id, message: w }));
      results.push({ emp, out: { ...out, meta: { workedDays, absentDays: inp.absentDays, unpaidLeaveDays: inp.unpaidLeaveDays, overtimeHours: Dec.of(inp.overtimeHours).add(inp.holidayOvertimeHours).toFixed(2) } } });
    }

    await withTransaction(async (conn) => {
      const lock = await queryOne<any>('SELECT status, version FROM payroll_runs WHERE id = ? FOR UPDATE', [run.id], conn);
      if (!lock || !['DRAFT', 'CALCULATED'].includes(lock.status)) throw conflict('Run status changed during calculation');
      await execute('DELETE pi FROM payroll_items pi JOIN payroll_details pd ON pd.id = pi.detail_id WHERE pd.run_id = ?', [run.id], conn);
      await execute('DELETE FROM payroll_details WHERE run_id = ?', [run.id], conn);
      let gross = Dec.zero(), tax = Dec.zero(), ded = Dec.zero(), net = Dec.zero();
      const now = nowSql();
      for (const { emp, out } of results) {
        const r = await execute(
          `INSERT INTO payroll_details (run_id, employee_id, department_id, pay_basis, base_rate, basic_pay, worked_days, absent_days, unpaid_leave_days,
             overtime_hours, overtime_pay, allowances, gross_pay, taxable_income, tax, deductions, net_pay, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [run.id, emp.id, emp.department_id, emp.pay_basis, emp.base_rate, out.basicPay, out.meta.workedDays, out.meta.absentDays, out.meta.unpaidLeaveDays,
            out.meta.overtimeHours, out.overtimePay, out.allowances, out.grossPay, out.taxableIncome, out.tax, out.deductions, out.netPay, now],
          conn,
        );
        for (const l of out.lines) {
          await execute('INSERT INTO payroll_items (detail_id, code, name, kind, amount) VALUES (?, ?, ?, ?, ?)', [r.insertId, l.code, l.name.slice(0, 191), l.kind, l.amount], conn);
        }
        gross = gross.add(out.grossPay); tax = tax.add(out.tax); ded = ded.add(out.deductions); net = net.add(out.netPay);
      }
      await execute(
        `UPDATE payroll_runs SET status = 'CALCULATED', employee_count = ?, total_gross = ?, total_tax = ?, total_deductions = ?, total_net = ?,
           calculated_by = ?, calculated_at = ?, approved_by = NULL, approved_at = NULL, version = version + 1 WHERE id = ?`,
        [results.length, gross.toFixed(), tax.toFixed(), ded.toFixed(), net.toFixed(), req.auth!.userId, now, run.id],
        conn,
      );
      await audit(req, { action: 'PAYROLL_CALCULATE', entityType: 'payroll_run', entityId: run.id, organizationId: orgId,
        after: { employees: results.length, gross: gross.toFixed(), net: net.toFixed(), warnings: warnings.length } }, conn);
    });
    const approvers = await usersWithPermission(orgId, 'payroll.approve');
    await notify(approvers.filter((u) => u !== req.auth!.userId), { organizationId: orgId, category: 'PAYROLL', title: `Payroll ${run.period_code} ready for approval`, link: '/payroll' });
    res.json({ ...toCamel(await loadRun(orgId, run.id)), warnings });
  }),
);

payrollRouter.post(
  '/payroll/runs/:id/approve',
  requirePerm('payroll.approve'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const run = await loadRun(orgId, req.params.id);
    const i = input(req.body);
    const decision = i.optOneOf('decision', ['APPROVED', 'RETURNED'] as const) || 'APPROVED';
    const comment = i.optStr('comment', { max: 1000 }) || null;
    if (run.status !== 'CALCULATED') throw conflict(`Only calculated runs can be approved (run is ${run.status})`);
    const s = await getSettings(orgId);
    if (s['payroll.require_separate_approver'] === 'true' && run.calculated_by === req.auth!.userId) {
      throw forbidden('Segregation of duties: the approver must differ from the user who calculated the run');
    }
    await withTransaction(async (conn) => {
      const r = await execute(
        `UPDATE payroll_runs SET status = ?, approved_by = ?, approved_at = ?, version = version + 1 WHERE id = ? AND status = 'CALCULATED' AND version = ?`,
        [decision === 'APPROVED' ? 'APPROVED' : 'DRAFT', decision === 'APPROVED' ? req.auth!.userId : null, decision === 'APPROVED' ? nowSql() : null, run.id, run.version],
        conn);
      if (!r.affectedRows) throw conflict('Run changed; reload and try again');
      await recordWorkflowAction(conn, { organizationId: orgId, entityType: 'payroll_run', entityId: run.id, requesterId: run.calculated_by,
        approverId: req.auth!.userId, decision, comments: comment, recordVersion: run.version + 1, workflowStatus: decision === 'APPROVED' ? 'APPROVED' : 'DRAFT' });
      await audit(req, { action: decision === 'APPROVED' ? 'PAYROLL_APPROVE' : 'PAYROLL_RETURN', entityType: 'payroll_run', entityId: run.id, organizationId: orgId,
        before: { status: run.status }, after: { decision, comment } }, conn);
    });
    await notify([run.calculated_by], { organizationId: orgId, category: 'PAYROLL', title: `Payroll ${run.period_code} ${decision.toLowerCase()}`, body: comment || undefined, link: '/payroll' });
    res.json(toCamel(await loadRun(orgId, run.id)));
  }),
);

/** Finalization: payslips are issued, loans are charged, and the run becomes immutable (FR-PAY-017/018/022). */
payrollRouter.post(
  '/payroll/runs/:id/finalize',
  requirePerm('payroll.finalize'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const run = await loadRun(orgId, req.params.id);
    if (run.status !== 'APPROVED') throw conflict(`Only approved runs can be finalized (run is ${run.status})`);
    const org = (await queryOne<any>('SELECT code, name, currency FROM organizations WHERE id = ?', [orgId]))!;
    await withTransaction(async (conn) => {
      const lock = await queryOne<any>('SELECT status FROM payroll_runs WHERE id = ? FOR UPDATE', [run.id], conn);
      if (!lock || lock.status !== 'APPROVED') throw conflict('Run status changed');
      const details = await query<any>(
        `SELECT pd.*, e.employee_no, e.first_name, e.last_name, d.name AS department_name, p.title AS position_title
           FROM payroll_details pd JOIN employees e ON e.id = pd.employee_id LEFT JOIN departments d ON d.id = pd.department_id
           LEFT JOIN positions p ON p.id = e.position_id WHERE pd.run_id = ?`,
        [run.id], conn);
      const now = nowSql();
      for (const d of details) {
        const items = await query<any>('SELECT code, name, kind, amount FROM payroll_items WHERE detail_id = ? ORDER BY id', [d.id], conn);
        const snapshot = JSON.stringify({
          organization: { code: org.code, name: org.name }, currency: org.currency,
          period: { code: run.period_code, start: run.start_date, end: run.end_date, payDate: run.pay_date }, runId: run.id,
          employee: { id: d.employee_id, employeeNo: d.employee_no, name: `${d.first_name} ${d.last_name}`, department: d.department_name, position: d.position_title },
          summary: { basicPay: d.basic_pay, overtimePay: d.overtime_pay, allowances: d.allowances, grossPay: d.gross_pay, taxableIncome: d.taxable_income,
            tax: d.tax, deductions: d.deductions, netPay: d.net_pay, workedDays: d.worked_days, absentDays: d.absent_days,
            unpaidLeaveDays: d.unpaid_leave_days, overtimeHours: d.overtime_hours },
          items,
        });
        await execute('INSERT INTO payslips (detail_id, employee_id, run_id, payslip_no, snapshot, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [d.id, d.employee_id, run.id, `${org.code}-${run.period_code}-${run.run_no}-${d.employee_no}`, snapshot, sha256(snapshot), now], conn);
        for (const it of items.filter((x: any) => /^LOAN-\d+$/.test(x.code))) {
          const loanId = Number(it.code.slice(5));
          const loan = await queryOne<any>('SELECT * FROM employee_loans WHERE id = ? FOR UPDATE', [loanId], conn);
          if (!loan) continue;
          const after = Dec.of(loan.outstanding).sub(it.amount).max(0);
          await execute("UPDATE employee_loans SET outstanding = ?, status = IF(? <= 0, 'PAID', status) WHERE id = ?", [after.toFixed(), after.toFixed(), loanId], conn);
          await execute('INSERT INTO loan_repayments (loan_id, run_id, amount, outstanding_after, created_at) VALUES (?, ?, ?, ?, ?)',
            [loanId, run.id, it.amount, after.toFixed(), now], conn);
        }
      }
      await recordWorkflowAction(conn, { organizationId: orgId, entityType: 'payroll_run', entityId: run.id, requesterId: run.approved_by,
        approverId: req.auth!.userId, decision: 'FINALIZED', comments: null, recordVersion: run.version + 1, workflowStatus: 'FINALIZED' });
      await audit(req, { action: 'PAYROLL_FINALIZE', entityType: 'payroll_run', entityId: run.id, organizationId: orgId,
        after: { employees: details.length, totalNet: run.total_net } }, conn);
      // Last write: after this the database triggers reject any change to the run.
      await execute("UPDATE payroll_runs SET status = 'FINALIZED', finalized_by = ?, finalized_at = ?, version = version + 1 WHERE id = ?",
        [req.auth!.userId, now, run.id], conn);
    });
    const userRows = await query<any>(
      'SELECT u.id FROM users u JOIN payroll_details pd ON pd.employee_id = u.employee_id WHERE pd.run_id = ?', [run.id]);
    await notify(userRows.map((u) => u.id), { organizationId: orgId, category: 'PAYROLL', title: `Payslip for ${run.period_code} is available`, link: '/self-service' });
    res.json(toCamel(await loadRun(orgId, run.id)));
  }),
);

payrollRouter.post(
  '/payroll/runs/:id/cancel',
  requirePerm('payroll.calculate'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const run = await loadRun(orgId, req.params.id);
    if (!['DRAFT', 'CALCULATED'].includes(run.status)) throw conflict('Only draft or calculated runs can be cancelled');
    await execute("UPDATE payroll_runs SET status = 'CANCELLED', version = version + 1 WHERE id = ?", [run.id]);
    await audit(req, { action: 'PAYROLL_CANCEL', entityType: 'payroll_run', entityId: run.id, organizationId: orgId });
    res.json(toCamel(await loadRun(orgId, run.id)));
  }),
);

/** Labor cost by department for a run (FR-PAY-021). */
payrollRouter.get(
  '/payroll/runs/:id/labor-cost',
  requirePerm('payroll.read'),
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const run = await loadRun(orgId, req.params.id);
    const rows = await query(
      `SELECT d.id AS department_id, COALESCE(d.name, '(none)') AS department, COUNT(*) AS employees, SUM(pd.gross_pay) AS gross,
              SUM(pd.overtime_pay) AS overtime, SUM(pd.net_pay) AS net
         FROM payroll_details pd LEFT JOIN departments d ON d.id = pd.department_id WHERE pd.run_id = ? GROUP BY d.id, d.name ORDER BY gross DESC`,
      [run.id],
    );
    res.json({ data: camelRows(rows) });
  }),
);

// ------------------------------------------------------------ payslips (FR-PAY-018)
payrollRouter.get(
  '/payslips/:id',
  ah(async (req, res) => {
    const orgId = orgOf(req);
    const ps = await queryOne<any>(
      'SELECT ps.* FROM payslips ps JOIN payroll_runs r ON r.id = ps.run_id WHERE ps.id = ? AND r.organization_id = ?', [req.params.id, orgId]);
    if (!ps) throw notFound('Payslip');
    if (!(can(req, 'payroll.read') || (can(req, 'self.service') && req.auth!.employeeId === ps.employee_id))) throw forbidden();
    if (can(req, 'payroll.read')) await assertEmployeeInScope(req, orgId, ps.employee_id);
    res.json({ id: ps.id, payslipNo: ps.payslip_no, createdAt: ps.created_at, sha256: ps.sha256,
      integrityOk: sha256(ps.snapshot) === ps.sha256, ...JSON.parse(ps.snapshot) });
  }),
);
