import { calculatePay, progressiveTax, PayrollInput } from '../src/domain/payrollCalc';
import { Dec } from '../src/domain/decimal';

const brackets = [
  { lower: '0', upper: '1000', rate: '0' },
  { lower: '1000', upper: '3000', rate: '0.10' },
  { lower: '3000', upper: null, rate: '0.20' },
];

function base(over: Partial<PayrollInput> = {}): PayrollInput {
  return {
    payBasis: 'MONTHLY', baseRate: '3000.00', hoursPerWeek: '40', periodDays: 30, employedDays: 30, paidDays: 0,
    workedHours: '0', paidLeaveDays: 0, absentDays: 0, unpaidLeaveDays: 0, overtimeHours: '0', holidayOvertimeHours: '0',
    components: [], adjustments: [], loanInstallments: [], taxBrackets: brackets, ...over,
  };
}

describe('Dec', () => {
  test('exact decimal arithmetic without float error', () => {
    expect(Dec.of('0.1').add('0.2').toFixed(2)).toBe('0.30');
    expect(Dec.of('1.005').cents().toFixed(2)).toBe('1.01'); // half away from zero
    expect(Dec.of('-1.005').cents().toFixed(2)).toBe('-1.01');
    expect(Dec.of('100').div(3).toFixed(4)).toBe('33.3333');
  });
});

describe('progressiveTax', () => {
  test('taxes each bracket portion', () => {
    expect(progressiveTax(Dec.of('500'), brackets).toFixed()).toBe('0.00');
    expect(progressiveTax(Dec.of('2000'), brackets).toFixed()).toBe('100.00');
    expect(progressiveTax(Dec.of('4000'), brackets).toFixed()).toBe('400.00'); // 200 + 200
  });
});

describe('calculatePay', () => {
  test('full month salary with allowance, pre-tax deduction and tax', () => {
    const r = calculatePay(base({
      components: [
        { code: 'TRANSPORT', name: 'Transport', kind: 'ALLOWANCE', calcMethod: 'FIXED', value: '200', taxable: false },
        { code: 'HOUSING', name: 'Housing', kind: 'ALLOWANCE', calcMethod: 'PERCENT_OF_BASIC', value: '10', taxable: true },
        { code: 'PENSION', name: 'Pension', kind: 'DEDUCTION', calcMethod: 'PERCENT_OF_BASIC', value: '5', taxable: false },
      ],
    }));
    expect(r.basicPay).toBe('3000.00');
    expect(r.allowances).toBe('500.00');
    expect(r.grossPay).toBe('3500.00');
    // taxable = 3500 - 200 (non-taxable transport) - 150 (pension) = 3150
    expect(r.taxableIncome).toBe('3150.00');
    expect(r.tax).toBe('230.00'); // 200 + 150*0.2
    expect(r.deductions).toBe('150.00');
    expect(r.netPay).toBe('3120.00');
  });

  test('unpaid leave and absence deduct daily rate from monthly salary', () => {
    const r = calculatePay(base({ unpaidLeaveDays: 2, absentDays: 1, taxBrackets: [] }));
    expect(r.dailyRate).toBe('100.0000');
    expect(r.basicPay).toBe('2700.00');
    expect(r.lines.find((l) => l.code === 'UNPAID_LEAVE')!.amount).toBe('200.00');
    expect(r.lines.find((l) => l.code === 'ABSENCE')!.amount).toBe('100.00');
  });

  test('absences are not deducted when the setting is off', () => {
    const r = calculatePay(base({ absentDays: 3, taxBrackets: [], settings: { deductAbsences: false } }));
    expect(r.basicPay).toBe('3000.00');
  });

  test('mid-period hire is prorated by calendar days', () => {
    const r = calculatePay(base({ employedDays: 10, taxBrackets: [] }));
    expect(r.basicPay).toBe('1000.00');
  });

  test('overtime uses hourly rate from annualised salary', () => {
    // 3000 * 12 / (40 * 52) = 17.3077 per hour; 10h * 1.5 = 259.62
    const r = calculatePay(base({ overtimeHours: '10', taxBrackets: [] }));
    expect(r.hourlyRate).toBe('17.3077');
    expect(r.overtimePay).toBe('259.62');
  });

  test('daily and hourly pay bases', () => {
    const d = calculatePay(base({ payBasis: 'DAILY', baseRate: '50', paidDays: 22, taxBrackets: [] }));
    expect(d.basicPay).toBe('1100.00');
    const h = calculatePay(base({ payBasis: 'HOURLY', baseRate: '12.50', workedHours: '160', paidLeaveDays: 1, taxBrackets: [] }));
    expect(h.basicPay).toBe('2100.00'); // (160 + 8) * 12.5
  });

  test('loan installment is capped so net pay stays non-negative', () => {
    const r = calculatePay(base({ baseRate: '500', taxBrackets: [], loanInstallments: [{ loanId: 7, amount: '800' }] }));
    expect(r.loanPayments).toEqual([{ loanId: 7, amount: '500.00' }]);
    expect(r.netPay).toBe('0.00');
    expect(r.warnings.length).toBe(1);
  });

  test('lines add up to net pay', () => {
    const r = calculatePay(base({
      overtimeHours: '3.5', unpaidLeaveDays: 1,
      components: [{ code: 'MEAL', name: 'Meal', kind: 'ALLOWANCE', calcMethod: 'FIXED', value: '33.33', taxable: true }],
      adjustments: [{ code: 'BONUS', description: 'Bonus', kind: 'EARNING', amount: '123.45', taxable: true }],
    }));
    let total = Dec.zero();
    for (const l of r.lines) total = l.kind === 'EARNING' ? total.add(l.amount) : l.kind === 'INFO' ? total : total.sub(l.amount);
    // BASIC line is gross basic; UNPAID_LEAVE is listed as a deduction line.
    expect(total.toFixed()).toBe(r.netPay);
  });
});
