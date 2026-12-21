/**
 * Time-zone helpers. Shift times are local to the organization; events are stored in UTC.
 * Uses Intl to find the zone offset, so DST changes are handled when ICU data has the zone.
 */
const fmtCache = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat | null {
  if (fmtCache.has(tz)) return fmtCache.get(tz)!;
  try {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    } as Intl.DateTimeFormatOptions);
    fmtCache.set(tz, f);
    return f;
  } catch {
    return null;
  }
}

/** Offset of `tz` from UTC at instant `utcMs`, in minutes (e.g. +180 for UTC+3). */
export function tzOffsetMinutes(tz: string, utcMs: number): number {
  if (!tz || tz === 'UTC') return 0;
  const f = formatter(tz);
  if (!f) return 0;
  const parts: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(utcMs))) parts[p.type] = p.value;
  const hour = parts.hour === '24' ? 0 : Number(parts.hour);
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, hour, +parts.minute, +parts.second);
  return Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / 60000);
}

/** UTC epoch ms for local date `YYYY-MM-DD` and time `HH:MM[:SS]` in zone `tz`. */
export function localToUtcMs(date: string, time: string, tz: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm, ss] = time.split(':').map(Number);
  const naive = Date.UTC(y, m - 1, d, hh, mm, ss || 0);
  // Two passes settle the offset across DST boundaries.
  let off = tzOffsetMinutes(tz, naive);
  off = tzOffsetMinutes(tz, naive - off * 60000);
  return naive - off * 60000;
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function eachDate(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Local calendar date of a UTC instant. */
export function localDate(utcMs: number, tz: string): string {
  return new Date(utcMs + tzOffsetMinutes(tz, utcMs) * 60000).toISOString().slice(0, 10);
}

export function sqlToMs(sql: string): number {
  return Date.parse(`${sql.replace(' ', 'T')}Z`);
}

export function msToSql(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/** 0 = Sunday ... 6 = Saturday for a calendar date. */
export function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}
