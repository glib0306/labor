import { canMove, isClosed, selectionBlocker, summarizeEvaluations } from '../src/domain/recruitment';
import { riskScore, riskLevel, injuryRates, closeBlocker, isRecordable } from '../src/domain/safety';
import { addMonths, certificateExpiry, certificateState, hasPassed, certificateNumber } from '../src/domain/training';

describe('recruitment pipeline', () => {
  test('allows the normal path and blocks skipping to hire', () => {
    expect(canMove('APPLIED', 'SCREENING')).toBe(true);
    expect(canMove('INTERVIEW', 'SELECTED')).toBe(true);
    expect(canMove('SELECTED', 'OFFERED')).toBe(true);
    expect(canMove('OFFERED', 'HIRED')).toBe(true);
    expect(canMove('APPLIED', 'HIRED')).toBe(false);
    expect(canMove('APPLIED', 'SELECTED')).toBe(false);
    expect(canMove('SCREENING', 'OFFERED')).toBe(false);
  });

  test('closed stages cannot move again', () => {
    for (const s of ['HIRED', 'REJECTED', 'WITHDRAWN'] as const) {
      expect(isClosed(s)).toBe(true);
      expect(canMove(s, 'SCREENING')).toBe(false);
    }
  });

  test('a declined offer returns the candidate to selected', () => {
    expect(canMove('OFFERED', 'SELECTED')).toBe(true);
  });

  test('selection needs an evaluation or an examination result', () => {
    expect(selectionBlocker(0, null)).toMatch(/interview evaluation or an examination/);
    expect(selectionBlocker(1, null)).toBeNull();
    expect(selectionBlocker(0, '72.5')).toBeNull();
    expect(selectionBlocker(0, 40, 50)).toMatch(/below the pass mark/);
    expect(selectionBlocker(2, 40, 50)).toBeNull(); // interviews can outweigh a weak exam
  });

  test('evaluation summary', () => {
    const s = summarizeEvaluations([{ score: 4, recommendation: 'HIRE' }, { score: 3, recommendation: 'MAYBE' }, { score: 5, recommendation: 'HIRE' }]);
    expect(s).toEqual({ count: 3, average: 4, recommendations: { HIRE: 2, MAYBE: 1, NO_HIRE: 0 } });
    expect(summarizeEvaluations([]).average).toBeNull();
  });
});

describe('safety', () => {
  test('risk score and level from the 5 x 5 matrix', () => {
    expect(riskScore(1, 1)).toBe(1);
    expect(riskScore(5, 5)).toBe(25);
    expect(riskLevel(4)).toBe('LOW');
    expect(riskLevel(5)).toBe('MEDIUM');
    expect(riskLevel(9)).toBe('MEDIUM');
    expect(riskLevel(10)).toBe('HIGH');
    expect(riskLevel(15)).toBe('CRITICAL');
    expect(() => riskScore(0, 3)).toThrow(RangeError);
    expect(() => riskScore(3, 6)).toThrow(RangeError);
    expect(() => riskScore(2.5, 3)).toThrow(RangeError);
  });

  test('injury rates', () => {
    expect(injuryRates(1, 2, 500000)).toEqual({ ltifr: 2, trir: 0.8 });
    expect(injuryRates(0, 0, 0)).toEqual({ ltifr: null, trir: null });
  });

  test('near misses are not recordable injuries', () => {
    expect(isRecordable('ACCIDENT')).toBe(true);
    expect(isRecordable('OCCUPATIONAL_ILLNESS')).toBe(true);
    expect(isRecordable('NEAR_MISS')).toBe(false);
    expect(isRecordable('PROPERTY_DAMAGE')).toBe(false);
  });

  test('an incident closes only after investigation and verified actions', () => {
    expect(closeBlocker({ root_cause: null, status: 'REPORTED' }, [])).toMatch(/root cause/);
    expect(closeBlocker({ root_cause: 'Guard missing', status: 'ACTION_REQUIRED' }, ['DONE', 'VERIFIED'])).toMatch(/1 corrective action/);
    expect(closeBlocker({ root_cause: 'Guard missing', status: 'ACTION_REQUIRED' }, ['VERIFIED', 'CANCELLED'])).toBeNull();
    expect(closeBlocker({ root_cause: 'x', status: 'CLOSED' }, [])).toMatch(/already closed/);
  });
});

describe('training', () => {
  test('month arithmetic clamps to the end of shorter months', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonths('2026-11-15', 3)).toBe('2027-02-15');
    expect(addMonths('2026-03-31', -1)).toBe('2026-02-28');
  });

  test('certificate expiry is the day before the anniversary', () => {
    expect(certificateExpiry('2026-03-10', 12)).toBe('2027-03-09');
    expect(certificateExpiry('2026-03-01', 24)).toBe('2028-02-29');
    expect(certificateExpiry('2026-03-10', null)).toBeNull();
  });

  test('certificate state', () => {
    const today = '2026-12-20';
    expect(certificateState({ status: 'VALID', expires_on: null }, today)).toBe('VALID');
    expect(certificateState({ status: 'VALID', expires_on: '2026-12-19' }, today)).toBe('EXPIRED');
    expect(certificateState({ status: 'VALID', expires_on: '2026-12-20' }, today)).toBe('EXPIRING');
    expect(certificateState({ status: 'VALID', expires_on: '2027-02-18' }, today)).toBe('EXPIRING');
    expect(certificateState({ status: 'VALID', expires_on: '2027-02-19' }, today)).toBe('VALID');
    expect(certificateState({ status: 'REVOKED', expires_on: '2030-01-01' }, today)).toBe('REVOKED');
  });

  test('pass rules', () => {
    expect(hasPassed(null, null)).toBe(true);
    expect(hasPassed('70', '70')).toBe(true);
    expect(hasPassed('69.99', '70')).toBe(false);
    expect(hasPassed(null, '70')).toBe(false);
  });

  test('certificate number format', () => {
    expect(certificateNumber('FORK', '2026-05-02', 42)).toBe('FORK-2026-000042');
  });
});
