import { localToUtcMs, addDays } from './time';

export type EventType = 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END';

export interface ShiftDef {
  startTime: string; // HH:MM:SS local
  endTime: string; // HH:MM:SS local; <= start means the shift ends the next day
  breakMinutes: number;
  graceMinutes: number;
}

export interface CalcEvent {
  type: EventType;
  timeMs: number;
}

export interface AttendanceRules {
  /** Overtime below this many minutes is ignored. */
  overtimeThresholdMinutes: number;
  /** Overtime is rounded down to a multiple of this. */
  overtimeRoundingMinutes: number;
  /** Without explicit break events, the shift's break is deducted once work exceeds this. */
  autoBreakAfterMinutes: number;
  /** Repeated events of one type within this window count once (FR-ATT-013, BR-005). */
  duplicateWindowSeconds: number;
}

export const DEFAULT_RULES: AttendanceRules = {
  overtimeThresholdMinutes: 30,
  overtimeRoundingMinutes: 15,
  autoBreakAfterMinutes: 360,
  duplicateWindowSeconds: 120,
};

export type DayStatus = 'PRESENT' | 'ABSENT' | 'INCOMPLETE' | 'ON_LEAVE' | 'HOLIDAY' | 'OFF';

export interface DayResult {
  firstInMs: number | null;
  lastOutMs: number | null;
  scheduledMinutes: number;
  workedMinutes: number;
  breakMinutes: number;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  overtimeMinutes: number;
  status: DayStatus;
  flags: string[];
}

export function shiftWindow(workDate: string, shift: ShiftDef, tz: string): { startMs: number; endMs: number } {
  const startMs = localToUtcMs(workDate, shift.startTime, tz);
  const endDate = shift.endTime <= shift.startTime ? addDays(workDate, 1) : workDate;
  return { startMs, endMs: localToUtcMs(endDate, shift.endTime, tz) };
}

/** Removes double-taps: the same event type repeated within the window keeps only the first. */
export function dedupeEvents(events: CalcEvent[], windowSeconds: number): { kept: CalcEvent[]; dropped: number } {
  const sorted = events.slice().sort((a, b) => a.timeMs - b.timeMs);
  const kept: CalcEvent[] = [];
  let dropped = 0;
  for (const e of sorted) {
    const prev = kept[kept.length - 1];
    if (prev && prev.type === e.type && e.timeMs - prev.timeMs <= windowSeconds * 1000) {
      dropped++;
      continue;
    }
    kept.push(e);
  }
  return { kept, dropped };
}

const minutes = (ms: number) => Math.floor(ms / 60000);

/**
 * Computes one employee-day from its events and schedule (FR-ATT-004..008, FR-ATT-011/012,
 * BR-004..006). Pure: callers load the data and store the result.
 */
export function computeDay(params: {
  workDate: string;
  tz: string;
  shift: ShiftDef | null;
  events: CalcEvent[];
  onLeave: boolean;
  isHoliday: boolean;
  rules?: Partial<AttendanceRules>;
}): DayResult {
  const rules = { ...DEFAULT_RULES, ...(params.rules || {}) };
  const flags: string[] = [];
  const { kept, dropped } = dedupeEvents(params.events, rules.duplicateWindowSeconds);
  if (dropped) flags.push(`DUPLICATES_IGNORED:${dropped}`);

  let workedMs = 0;
  let breakMs = 0;
  let explicitBreak = false;
  let state: 'OUT' | 'IN' | 'BREAK' = 'OUT';
  let openAt = 0;
  let firstIn: number | null = null;
  let lastOut: number | null = null;

  for (const e of kept) {
    switch (e.type) {
      case 'IN':
        if (state === 'OUT') {
          state = 'IN';
          openAt = e.timeMs;
          if (firstIn === null) firstIn = e.timeMs;
        } else {
          flags.push('REPEATED_IN');
        }
        break;
      case 'OUT':
        if (state === 'IN') {
          workedMs += e.timeMs - openAt;
          lastOut = e.timeMs;
          state = 'OUT';
        } else if (state === 'BREAK') {
          flags.push('OUT_DURING_BREAK');
          breakMs += e.timeMs - openAt;
          lastOut = e.timeMs;
          state = 'OUT';
        } else {
          flags.push('MISSING_IN');
          lastOut = e.timeMs;
        }
        break;
      case 'BREAK_START':
        if (state === 'IN') {
          workedMs += e.timeMs - openAt;
          openAt = e.timeMs;
          state = 'BREAK';
          explicitBreak = true;
        } else {
          flags.push('BREAK_START_WITHOUT_IN');
        }
        break;
      case 'BREAK_END':
        if (state === 'BREAK') {
          breakMs += e.timeMs - openAt;
          openAt = e.timeMs;
          state = 'IN';
        } else {
          flags.push('BREAK_END_WITHOUT_START');
        }
        break;
    }
  }
  const incomplete = state !== 'OUT';
  if (incomplete) flags.push('MISSING_OUT');

  let worked = minutes(workedMs);
  let breakMin = minutes(breakMs);
  const shift = params.shift;
  let scheduled = 0;
  let late = 0;
  let early = 0;

  if (shift) {
    const w = shiftWindow(params.workDate, shift, params.tz);
    scheduled = Math.max(0, minutes(w.endMs - w.startMs) - shift.breakMinutes);
    if (!explicitBreak && shift.breakMinutes > 0 && worked > rules.autoBreakAfterMinutes) {
      worked -= shift.breakMinutes;
      breakMin = shift.breakMinutes;
      flags.push('AUTO_BREAK_DEDUCTED');
    }
    if (firstIn !== null && firstIn > w.startMs + shift.graceMinutes * 60000) {
      late = minutes(firstIn - w.startMs);
      flags.push('LATE');
    }
    if (!incomplete && lastOut !== null && lastOut < w.endMs - shift.graceMinutes * 60000) {
      early = minutes(w.endMs - lastOut);
      flags.push('EARLY_DEPARTURE');
    }
  }

  let overtime = 0;
  if (shift && !incomplete) {
    const extra = worked - scheduled;
    if (extra >= rules.overtimeThresholdMinutes) {
      const step = Math.max(1, rules.overtimeRoundingMinutes);
      overtime = Math.floor(extra / step) * step;
    }
  }
  if (params.isHoliday && worked > 0 && !incomplete) {
    // Work on a holiday is all overtime; payroll applies the holiday multiplier.
    overtime = worked;
    flags.push('WORKED_ON_HOLIDAY');
  }

  let status: DayStatus;
  const hasEvents = kept.length > 0;
  if (params.onLeave) {
    status = 'ON_LEAVE';
    if (hasEvents) flags.push('WORKED_ON_LEAVE');
  } else if (!hasEvents) {
    status = params.isHoliday ? 'HOLIDAY' : shift ? 'ABSENT' : 'OFF';
  } else if (incomplete || firstIn === null) {
    status = 'INCOMPLETE';
  } else {
    status = 'PRESENT';
  }
  if (status === 'ON_LEAVE' || status === 'ABSENT' || status === 'HOLIDAY' || status === 'OFF') {
    late = 0;
    early = 0;
  }

  return {
    firstInMs: firstIn,
    lastOutMs: lastOut,
    scheduledMinutes: scheduled,
    workedMinutes: Math.max(0, worked),
    breakMinutes: breakMin,
    lateMinutes: late,
    earlyLeaveMinutes: early,
    overtimeMinutes: overtime,
    status,
    flags,
  };
}
