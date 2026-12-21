import { Dec, sum } from './decimal';

export interface ComponentInput {
  code: string;
  name: string;
  kind: 'ALLOWANCE' | 'DEDUCTION';
  calcMethod: 'FIXED' | 'PERCENT_OF_BASIC';
  value: string; // amount, or percent (e.g. "10" = 10%)
  taxable: boolean;
}

export interface AdjustmentInput {
  code: string;
  description: string;
  kind: 'EARNING' | 'DEDUCTION';
  amount: string;
  taxable: boolean;
}

export interface TaxBracket {
  lower: string;
  upper: string | null;
  rate: string; // fraction, e.g. "0.1000"
}

export interface PayrollSettings {
  overtimeMultiplier: string; // e.g. "1.5"
  holidayOvertimeMultiplier: string; // e.g. "2.0"
  monthlyDayDivisor: string; // days used to derive a daily rate from a monthly salary, e.g. "30"
  deductAbsences: boolean;
}

export const DEFAULT_PAYROLL_SETTINGS: PayrollSettings = {
  overtimeMultiplier: '1.5',
  holidayOvertimeMultiplier: '2.0',
  monthlyDayDivisor: '30',
  deductAbsences: true,
};

export interface PayrollInput {
  payBasis: 'MONTHLY' | 'DAILY' | 'HOURLY';
  baseRate: string;
  hoursPerWeek: string;
  periodDays: number; // calendar days in the period
  employedDays: number; // calendar days employed within the period (hire/termination proration)
  paidDays: number; // DAILY basis: worked days + paid leave + paid holidays
  workedHours: string; // HOURLY basis: hours worked, excluding overtime
  paidLeaveDays: number;
  absentDays: number;
  unpaidLeaveDays: number;
  overtimeHours: string;
  holidayOvertimeHours: string;
  components: ComponentInput[];
  adjustments: AdjustmentInput[];
  loanInstallments: { loanId: number; amount: string }[];
  taxBrackets: TaxBracket[];
  settings?: Partial<PayrollSettings>;
}

export interface PayrollLine {
  code: string;
  name: string;
  kind: 'EARNING' | 'DEDUCTION' | 'TAX' | 'INFO';
  amount: string;
}

export interface PayrollResult {
  basicPay: string;
  overtimePay: string;
  allowances: string;
  grossPay: string;
  taxableIncome: string;
  tax: string;
  deductions: string;
  netPay: string;
  hourlyRate: string;
  dailyRate: string;
  lines: PayrollLine[];
  loanPayments: { loanId: number; amount: string }[];
  warnings: string[];
}

/** Progressive tax: each bracket taxes the part of income in (lower, upper]. */
export function progressiveTax(income: Dec, brackets: TaxBracket[]): Dec {
  let tax = Dec.zero();
  for (const b of brackets.slice().sort((x, y) => Dec.of(x.lower).v < Dec.of(y.lower).v ? -1 : 1)) {
    const lower = Dec.of(b.lower);
    if (!income.gt(lower)) continue;
    const top = b.upper === null ? income : income.min(b.upper);
    tax = tax.add(top.sub(lower).mul(b.rate));
  }
  return tax.cents();
}

/**
 * Calculates one employee's pay for a period (FR-PAY-002..014, BR-008, BR-020).
 * Every line amount is rounded to cents, and totals are sums of rounded lines,
 * so the payslip always adds up.
 */
export function calculatePay(inp: PayrollInput): PayrollResult {
  const s = { ...DEFAULT_PAYROLL_SETTINGS, ...(inp.settings || {}) };
  const lines: PayrollLine[] = [];
  const warnings: string[] = [];
  const base = Dec.of(inp.baseRate);
  const weeklyHours = Dec.of(inp.hoursPerWeek).gt(0) ? Dec.of(inp.hoursPerWeek) : Dec.of(40);
  const dailyHours = weeklyHours.div(5);

  let hourlyRate: Dec;
  let dailyRate: Dec;
  let basic: Dec;

  if (inp.payBasis === 'MONTHLY') {
    dailyRate = base.div(s.monthlyDayDivisor);
    hourlyRate = base.mul(12).div(weeklyHours.mul(52));
    basic = inp.employedDays >= inp.periodDays ? base : base.mul(inp.employedDays).div(inp.periodDays);
    basic = basic.cents();
    lines.push({ code: 'BASIC', name: 'Basic salary', kind: 'EARNING', amount: basic.toFixed() });
    const unpaid = inp.unpaidLeaveDays + (s.deductAbsences ? inp.absentDays : 0);
    if (unpaid > 0) {
      let ded = dailyRate.mul(unpaid).cents();
      if (ded.gt(basic)) ded = basic;
      basic = basic.sub(ded);
      if (inp.unpaidLeaveDays > 0) {
        const u = dailyRate.mul(inp.unpaidLeaveDays).cents().min(ded);
        lines.push({ code: 'UNPAID_LEAVE', name: `Unpaid leave (${inp.unpaidLeaveDays} d)`, kind: 'DEDUCTION', amount: u.toFixed() });
        if (ded.sub(u).gt(0)) lines.push({ code: 'ABSENCE', name: `Absence (${inp.absentDays} d)`, kind: 'DEDUCTION', amount: ded.sub(u).toFixed() });
      } else {
        lines.push({ code: 'ABSENCE', name: `Absence (${inp.absentDays} d)`, kind: 'DEDUCTION', amount: ded.toFixed() });
      }
    }
  } else if (inp.payBasis === 'DAILY') {
    dailyRate = base;
    hourlyRate = base.div(dailyHours);
    basic = base.mul(inp.paidDays).cents();
    lines.push({ code: 'BASIC', name: `Daily wages (${inp.paidDays} d)`, kind: 'EARNING', amount: basic.toFixed() });
  } else {
    hourlyRate = base;
    dailyRate = base.mul(dailyHours);
    const hours = Dec.of(inp.workedHours).add(dailyHours.mul(inp.paidLeaveDays));
    basic = base.mul(hours).cents();
    lines.push({ code: 'BASIC', name: `Hourly wages (${hours.toFixed(2)} h)`, kind: 'EARNING', amount: basic.toFixed() });
  }
  // Monthly lines above list gross basic then deductions; "basic" is now net of them.

  const otPay = hourlyRate.mul(inp.overtimeHours).mul(s.overtimeMultiplier).cents();
  const holOtPay = hourlyRate.mul(inp.holidayOvertimeHours).mul(s.holidayOvertimeMultiplier).cents();
  if (otPay.gt(0)) lines.push({ code: 'OVERTIME', name: `Overtime (${Dec.of(inp.overtimeHours).toFixed(2)} h x ${s.overtimeMultiplier})`, kind: 'EARNING', amount: otPay.toFixed() });
  if (holOtPay.gt(0)) lines.push({ code: 'HOLIDAY_OT', name: `Holiday work (${Dec.of(inp.holidayOvertimeHours).toFixed(2)} h x ${s.holidayOvertimeMultiplier})`, kind: 'EARNING', amount: holOtPay.toFixed() });
  const overtimePay = otPay.add(holOtPay);

  const allowanceLines: Dec[] = [];
  const preTaxDeductions: Dec[] = [];
  let nonTaxable = Dec.zero();
  const componentDeductions: Dec[] = [];
  for (const c of inp.components) {
    const amt = (c.calcMethod === 'PERCENT_OF_BASIC' ? basic.mul(c.value).div(100) : Dec.of(c.value)).cents();
    if (amt.isZero()) continue;
    if (c.kind === 'ALLOWANCE') {
      allowanceLines.push(amt);
      if (!c.taxable) nonTaxable = nonTaxable.add(amt);
      lines.push({ code: c.code, name: c.name, kind: 'EARNING', amount: amt.toFixed() });
    } else {
      // A deduction marked non-taxable (e.g. pension contribution) reduces taxable income.
      if (!c.taxable) preTaxDeductions.push(amt);
      componentDeductions.push(amt);
      lines.push({ code: c.code, name: c.name, kind: 'DEDUCTION', amount: amt.toFixed() });
    }
  }
  const adjEarnings: Dec[] = [];
  const adjDeductions: Dec[] = [];
  for (const a of inp.adjustments) {
    const amt = Dec.of(a.amount).cents();
    if (a.kind === 'EARNING') {
      adjEarnings.push(amt);
      if (!a.taxable) nonTaxable = nonTaxable.add(amt);
      lines.push({ code: a.code, name: a.description, kind: 'EARNING', amount: amt.toFixed() });
    } else {
      adjDeductions.push(amt);
      lines.push({ code: a.code, name: a.description, kind: 'DEDUCTION', amount: amt.toFixed() });
    }
  }

  const allowances = sum(allowanceLines);
  const gross = basic.add(overtimePay).add(allowances).add(sum(adjEarnings));
  const taxable = gross.sub(nonTaxable).sub(sum(preTaxDeductions)).max(0);
  const tax = progressiveTax(taxable, inp.taxBrackets);
  if (tax.gt(0)) lines.push({ code: 'TAX', name: 'Income tax', kind: 'TAX', amount: tax.toFixed() });

  // Loans are recovered only from what is left, so net pay never goes negative because of a loan.
  let available = gross.sub(tax).sub(sum(componentDeductions)).sub(sum(adjDeductions));
  const loanPayments: { loanId: number; amount: string }[] = [];
  for (const l of inp.loanInstallments) {
    let amt = Dec.of(l.amount).cents();
    if (amt.gt(available)) {
      amt = available.max(0);
      warnings.push(`Loan ${l.loanId}: installment reduced to available pay`);
    }
    if (amt.gt(0)) {
      loanPayments.push({ loanId: l.loanId, amount: amt.toFixed() });
      lines.push({ code: `LOAN-${l.loanId}`, name: `Loan repayment #${l.loanId}`, kind: 'DEDUCTION', amount: amt.toFixed() });
      available = available.sub(amt);
    }
  }
  const deductions = sum(componentDeductions).add(sum(adjDeductions)).add(sum(loanPayments.map((l) => Dec.of(l.amount))));
  const net = gross.sub(tax).sub(deductions);
  if (net.lt(0)) warnings.push('Net pay is negative: review deductions');

  return {
    basicPay: basic.toFixed(),
    overtimePay: overtimePay.toFixed(),
    allowances: allowances.toFixed(),
    grossPay: gross.toFixed(),
    taxableIncome: taxable.toFixed(),
    tax: tax.toFixed(),
    deductions: deductions.toFixed(),
    netPay: net.toFixed(),
    hourlyRate: hourlyRate.toFixed(4),
    dailyRate: dailyRate.toFixed(4),
    lines,
    loanPayments,
    warnings,
  };
}
