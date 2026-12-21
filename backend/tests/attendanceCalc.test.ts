import { computeDay, ShiftDef, CalcEvent } from '../src/domain/attendanceCalc';

const day: ShiftDef = { startTime: '08:00:00', endTime: '17:00:00', breakMinutes: 60, graceMinutes: 5 };
const night: ShiftDef = { startTime: '22:00:00', endTime: '06:00:00', breakMinutes: 30, graceMinutes: 0 };
const t = (s: string) => Date.parse(`${s}Z`);
const ev = (type: CalcEvent['type'], s: string): CalcEvent => ({ type, timeMs: t(s) });

describe('computeDay', () => {
  test('on-time full day deducts the configured break', () => {
    const r = computeDay({ workDate: '2026-12-01', tz: 'UTC', shift: day, onLeave: false, isHoliday: false,
      events: [ev('IN', '2026-12-01T07:58:00'), ev('OUT', '2026-12-01T17:02:00')] });
    expect(r.status).toBe('PRESENT');
    expect(r.scheduledMinutes).toBe(480);
    expect(r.workedMinutes).toBe(484); // 544 - 60
    expect(r.lateMinutes).toBe(0);
    expect(r.overtimeMinutes).toBe(0); // 4 min is under the 30 min threshold
    expect(r.flags).toContain('AUTO_BREAK_DEDUCTED');
  });

  test('late arrival beyond grace and early departure', () => {
    const r = computeDay({ workDate: '2026-12-01', tz: 'UTC', shift: day, onLeave: false, isHoliday: false,
      events: [ev('IN', '2026-12-01T08:20:00'), ev('OUT', '2026-12-01T16:00:00')] });
    expect(r.lateMinutes).toBe(20);
    expect(r.earlyLeaveMinutes).toBe(60);
    expect(r.flags).toEqual(expect.arrayContaining(['LATE', 'EARLY_DEPARTURE']));
  });

  test('arrival inside grace is not late', () => {
    const r = computeDay({ workDate: '2026-12-01', tz: 'UTC', shift: day, onLeave: false, isHoliday: false,
      events: [ev('IN', '2026-12-01T08:04:00'), ev('OUT', '2026-12-01T17:00:00')] });
    expect(r.lateMinutes).toBe(0);
  });

  test('overtime is rounded down to 15 minutes', () => {
    const r = computeDay({ workDate: '2026-12-01', tz: 'UTC', shift: day, onLeave: false, isHoliday: false,
      events: [ev('IN', '2026-12-01T08:00:00'), ev('OUT', '2026-12-01T18:52:00')] });
    expect(r.workedMinutes).toBe(592);
    expect(r.overtimeMinutes).toBe(105); // 112 -> 105
  });

  test('explicit breaks replace the automatic deduction', () => {
    const r = computeDay({ workDate: '2026-12-01', tz: 'UTC', shift: day, onLeave: false, isHoliday: false,
      events: [ev('IN', '2026-12-01T08:00:00'), ev('BREAK_START', '2026-12-01T12:00:00'), ev('BREAK_END', '2026-12-01T12:45:00'),
        ev('OUT', '2026-12-01T17:00:00')] });
    expect(r.breakMinutes).toBe(45);
    expect(r.workedMinutes).toBe(495);
  });

  test('duplicate taps do not create duplicate working time (BR-005)', () => {
    const r = computeDay({ workDate: '2026-12-01', tz: 'UTC', shift: day, onLeave: false, isHoliday: false,
      events: [ev('IN', '2026-12-01T08:00:00'), ev('IN', '2026-12-01T08:00:40'), ev('OUT', '2026-12-01T17:00:00'), ev('OUT', '2026-12-01T17:01:00')] });
    expect(r.workedMinutes).toBe(480);
    expect(r.flags).toContain('DUPLICATES_IGNORED:2');
  });

  test('missing clock-out is incomplete with no overtime', () => {
    const r = computeDay({ workDate: '2026-12-01', tz: 'UTC', shift: day, onLeave: false, isHoliday: false,
      events: [ev('IN', '2026-12-01T08:00:00')] });
    expect(r.status).toBe('INCOMPLETE');
    expect(r.flags).toContain('MISSING_OUT');
    expect(r.overtimeMinutes).toBe(0);
  });

  test('absence, leave, holiday and day off', () => {
    const base = { workDate: '2026-12-01', tz: 'UTC', events: [] as CalcEvent[] };
    expect(computeDay({ ...base, shift: day, onLeave: false, isHoliday: false }).status).toBe('ABSENT');
    expect(computeDay({ ...base, shift: day, onLeave: true, isHoliday: false }).status).toBe('ON_LEAVE');
    expect(computeDay({ ...base, shift: day, onLeave: false, isHoliday: true }).status).toBe('HOLIDAY');
    expect(computeDay({ ...base, shift: null, onLeave: false, isHoliday: false }).status).toBe('OFF');
  });

  test('night shift crossing midnight in a non-UTC zone', () => {
    // Asia/Tokyo is UTC+9: a 22:00-06:00 local shift on Dec 1 runs 13:00Z-21:00Z.
    const r = computeDay({ workDate: '2026-12-01', tz: 'Asia/Tokyo', shift: night, onLeave: false, isHoliday: false,
      events: [ev('IN', '2026-12-01T13:00:00'), ev('OUT', '2026-12-01T21:00:00')] });
    expect(r.scheduledMinutes).toBe(450);
    expect(r.workedMinutes).toBe(450);
    expect(r.lateMinutes).toBe(0);
    expect(r.status).toBe('PRESENT');
  });
});
