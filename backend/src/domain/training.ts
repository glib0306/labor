/** Training and qualification rules (SRS 4.10). Pure functions so they can be unit-tested. */

/**
 * Adds whole months to a date, clamping to the end of a shorter month
 * (2026-01-31 + 1 month = 2026-02-28). Dates are YYYY-MM-DD strings in UTC.
 */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/** Certificate expiry: the day before the anniversary, or null for a certificate that does not expire. */
export function certificateExpiry(issuedOn: string, validityMonths: number | null): string | null {
  if (!validityMonths) return null;
  const end = new Date(`${addMonths(issuedOn, validityMonths)}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() - 1);
  return end.toISOString().slice(0, 10);
}

export type CertState = 'VALID' | 'EXPIRING' | 'EXPIRED' | 'REVOKED';

export function certificateState(cert: { status: string; expires_on: string | null }, today: string, warnDays = 60): CertState {
  if (cert.status === 'REVOKED') return 'REVOKED';
  if (!cert.expires_on) return 'VALID';
  if (cert.expires_on < today) return 'EXPIRED';
  const warn = new Date(`${today}T00:00:00Z`);
  warn.setUTCDate(warn.getUTCDate() + warnDays);
  return cert.expires_on <= warn.toISOString().slice(0, 10) ? 'EXPIRING' : 'VALID';
}

/** A course without a pass score is passed by attending; otherwise the score must reach it. */
export function hasPassed(score: string | number | null, passScore: string | number | null): boolean {
  if (passScore === null || passScore === undefined) return true;
  if (score === null || score === undefined || score === '') return false;
  return Number(score) >= Number(passScore);
}

/** Certificate numbers are unique per organization: COURSE-YYYY-000123. */
export function certificateNumber(courseCode: string, issuedOn: string, sequence: number): string {
  return `${courseCode}-${issuedOn.slice(0, 4)}-${String(sequence).padStart(6, '0')}`;
}
