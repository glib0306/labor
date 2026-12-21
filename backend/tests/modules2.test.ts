import { canMoveTask, hourlyCost, targetRate, productivityMetrics, progressFromOutput, workLogProblem } from '../src/domain/productivity';
import { achievementPct, scoreFromAchievement, weightProblem, overallScore, ratingFor, promotionProblem } from '../src/domain/performance';
import { agreementState, gateBlocker, coveredMonths, paymentAmount, evaluationScore } from '../src/domain/contractors';

describe('tasks', () => {
  test('a task is completed, then verified or sent back; finished tasks stay finished', () => {
    expect(canMoveTask('TODO', 'IN_PROGRESS')).toBe(true);
    expect(canMoveTask('IN_PROGRESS', 'DONE')).toBe(true);
    expect(canMoveTask('DONE', 'VERIFIED')).toBe(true);
    expect(canMoveTask('DONE', 'IN_PROGRESS')).toBe(true);
    expect(canMoveTask('TODO', 'VERIFIED')).toBe(false);
    expect(canMoveTask('VERIFIED', 'IN_PROGRESS')).toBe(false);
    expect(canMoveTask('CANCELLED', 'TODO')).toBe(false);
  });
});

describe('productivity metrics', () => {
  test('hourly cost from monthly, daily and hourly contracts', () => {
    expect(hourlyCost({ pay_basis: 'HOURLY', base_rate: '12.50', hours_per_week: '40' })).toBe(12.5);
    expect(hourlyCost({ pay_basis: 'DAILY', base_rate: '100', hours_per_week: '40' })).toBe(12.5);
    expect(hourlyCost({ pay_basis: 'MONTHLY', base_rate: '2080', hours_per_week: '40' })).toBeCloseTo(12, 6);
    expect(hourlyCost({ pay_basis: 'MONTHLY', base_rate: '2080', hours_per_week: '0' })).toBeNull();
    expect(hourlyCost(null)).toBeNull();
  });

  test('output per hour, efficiency against target, quality and cost per good unit', () => {
    const rate = targetRate('1000', '100'); // 10 units per hour
    expect(rate).toBe(10);
    const m = productivityMetrics({ minutes: 480, quantity: 100, rejected: 4, cost: 96 }, rate);
    expect(m.hours).toBe(8);
    expect(m.goodQuantity).toBe(96);
    expect(m.unitsPerHour).toBe(12);
    expect(m.efficiencyPct).toBe(120);
    expect(m.qualityPct).toBe(96);
    expect(m.costPerUnit).toBe(1);
  });

  test('no time, no target or no output gives empty metrics rather than infinities', () => {
    const m = productivityMetrics({ minutes: 0, quantity: 0, rejected: 0 }, null);
    expect(m.unitsPerHour).toBeNull();
    expect(m.efficiencyPct).toBeNull();
    expect(m.qualityPct).toBeNull();
    expect(m.costPerUnit).toBeNull();
    expect(targetRate('100', null)).toBeNull();
  });

  test('progress from output is capped at 100', () => {
    expect(progressFromOutput(50, 200)).toBe(25);
    expect(progressFromOutput(250, 200)).toBe(100);
    expect(progressFromOutput(5, null)).toBeNull();
  });

  test('work log entries are checked', () => {
    const today = '2026-12-20';
    expect(workLogProblem({ minutes: 60, quantity: 10, rejected: 0, workDate: today }, today)).toBeNull();
    expect(workLogProblem({ minutes: 60, quantity: 10, rejected: 0, workDate: '2026-12-21' }, today)).toMatch(/future/);
    expect(workLogProblem({ minutes: 0, quantity: 0, rejected: 0, workDate: today }, today)).toMatch(/Record time/);
    expect(workLogProblem({ minutes: 60, quantity: 10, rejected: 11, workDate: today }, today)).toMatch(/exceed quantity/);
    expect(workLogProblem({ minutes: 1500, quantity: 0, rejected: 0, workDate: today }, today)).toMatch(/24 hours/);
  });
});

describe('performance', () => {
  test('achievement for higher-is-better and lower-is-better indicators, capped at 200%', () => {
    expect(achievementPct(100, 110, 'HIGHER_BETTER')).toBe(110);
    expect(achievementPct(2, 4, 'LOWER_BETTER')).toBe(50); // twice the allowed absence
    expect(achievementPct(2, 1, 'LOWER_BETTER')).toBe(200);
    expect(achievementPct(2, 0, 'LOWER_BETTER')).toBe(200);
    expect(achievementPct(10, 100, 'HIGHER_BETTER')).toBe(200);
    expect(achievementPct(null, 5, 'HIGHER_BETTER')).toBeNull();
    expect(achievementPct(0, 5, 'HIGHER_BETTER')).toBeNull();
  });

  test('suggested scores from achievement', () => {
    expect(scoreFromAchievement(125)).toBe(5);
    expect(scoreFromAchievement(100)).toBe(4);
    expect(scoreFromAchievement(92)).toBe(3);
    expect(scoreFromAchievement(80)).toBe(2);
    expect(scoreFromAchievement(50)).toBe(1);
    expect(scoreFromAchievement(null)).toBeNull();
  });

  test('weights must add up to 100', () => {
    expect(weightProblem([{ weight: 60 }, { weight: '40.00' }])).toBeNull();
    expect(weightProblem([{ weight: 60 }, { weight: 30 }])).toMatch(/add up to 90/);
    expect(weightProblem([])).toMatch(/at least one/);
  });

  test('overall score is the weighted mean, using the achievement score where the reviewer gave none', () => {
    expect(overallScore([{ weight: 50, reviewer_score: 4 }, { weight: 50, reviewer_score: 2 }])).toBe(3);
    expect(overallScore([{ weight: 75, reviewer_score: null, achievement_pct: 125 }, { weight: 25, reviewer_score: 1 }])).toBe(4);
    expect(overallScore([{ weight: 50, reviewer_score: null, achievement_pct: null }, { weight: 50, reviewer_score: 3 }])).toBeNull();
  });

  test('ratings and promotion evidence', () => {
    expect(ratingFor(4.5)).toBe('OUTSTANDING');
    expect(ratingFor(3.5)).toBe('EXCEEDS');
    expect(ratingFor(3)).toBe('MEETS');
    expect(ratingFor(2)).toBe('NEEDS_IMPROVEMENT');
    expect(ratingFor(1.2)).toBe('UNSATISFACTORY');
    expect(promotionProblem('NONE', 'MEETS', null)).toBeNull();
    expect(promotionProblem('RECOMMEND', 'MEETS', 'Strong lead')).toMatch(/exceeds or outstanding/);
    expect(promotionProblem('RECOMMEND', 'OUTSTANDING', null)).toMatch(/explain/);
    expect(promotionProblem('CONSIDER', 'MEETS', 'Ready next year')).toBeNull();
  });
});

describe('contractors', () => {
  const ag = { status: 'ACTIVE', start_date: '2026-01-01', end_date: '2026-12-31' };
  test('agreement states', () => {
    expect(agreementState(ag, '2026-06-01')).toBe('ACTIVE');
    expect(agreementState(ag, '2026-12-15')).toBe('EXPIRING');
    expect(agreementState(ag, '2027-01-01')).toBe('EXPIRED');
    expect(agreementState(ag, '2025-12-31')).toBe('NOT_STARTED');
    expect(agreementState({ ...ag, status: 'TERMINATED' }, '2026-06-01')).toBe('TERMINATED');
  });

  test('gate refuses entry unless worker, access, induction, company and agreement are all in order', () => {
    const w = { status: 'ACTIVE', site_access: 'GRANTED', access_valid_until: '2026-12-31', induction_date: '2026-01-05' };
    const d = '2026-06-01';
    expect(gateBlocker(w, 'ACTIVE', ag, d)).toBeNull();
    expect(gateBlocker({ ...w, site_access: 'SUSPENDED' }, 'ACTIVE', ag, d)).toMatch(/suspended/);
    expect(gateBlocker({ ...w, access_valid_until: '2026-05-31' }, 'ACTIVE', ag, d)).toMatch(/expired/);
    expect(gateBlocker({ ...w, induction_date: null }, 'ACTIVE', ag, d)).toMatch(/induction/);
    expect(gateBlocker(w, 'SUSPENDED', ag, d)).toMatch(/contractor is suspended/);
    expect(gateBlocker(w, 'ACTIVE', null, d)).toMatch(/no active agreement/);
    expect(gateBlocker(w, 'ACTIVE', ag, '2027-02-01')).toMatch(/expired|agreement/);
  });

  test('fixed monthly fees are prorated by calendar days within the agreement', () => {
    expect(coveredMonths('2026-03-01', '2026-03-31', '2026-01-01', '2026-12-31')).toBeCloseTo(1, 3);
    expect(coveredMonths('2026-03-01', '2026-03-31', '2026-03-17', '2026-12-31')).toBeCloseTo(15 / 31, 3);
    expect(coveredMonths('2027-01-01', '2027-01-31', '2026-01-01', '2026-12-31')).toBe(0);
  });

  test('payment by basis, limited by the agreement value cap', () => {
    const b = { workerDays: 20, hours: 160, units: 500, months: 1 };
    expect(paymentAmount('DAILY', 80, b).amount).toBe(1600);
    expect(paymentAmount('HOURLY', 10, b).amount).toBe(1600);
    expect(paymentAmount('UNIT', 2.5, b).amount).toBe(1250);
    expect(paymentAmount('FIXED_MONTHLY', 3000, b).amount).toBe(3000);
    const capped = paymentAmount('DAILY', 80, b, 5000, 4000);
    expect(capped.amount).toBe(1000);
    expect(capped.capped).toBe(true);
  });

  test('evaluation score is the mean of four ratings', () => {
    expect(evaluationScore({ quality: 4, safety: 5, timeliness: 3, compliance: 4 })).toBe(4);
  });
});
