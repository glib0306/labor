/** Contractor rules (SRS 4.12). Pure functions so they can be unit-tested. */
import { addDays } from './time';

export type AgreementState = 'DRAFT' | 'ACTIVE' | 'EXPIRING' | 'EXPIRED' | 'TERMINATED' | 'NOT_STARTED';

/** Agreement state on a date (FR-CON-004/010); EXPIRING means it ends within `warnDays`. */
export function agreementState(a: { status: string; start_date: string; end_date: string }, today: string, warnDays = 30): AgreementState {
  if (a.status === 'DRAFT') return 'DRAFT';
  if (a.status === 'TERMINATED') return 'TERMINATED';
  if (a.end_date < today) return 'EXPIRED';
  if (a.start_date > today) return 'NOT_STARTED';
  if (a.end_date <= addDays(today, warnDays)) return 'EXPIRING';
  return 'ACTIVE';
}

/**
 * Site access check at the gate (FR-CON-005): the worker, their access, their company
 * and an agreement covering today must all be in order. Returns the reason entry is refused, or null.
 */
export function gateBlocker(
  w: { status: string; site_access: string; access_valid_until: string | null; induction_date: string | null },
  contractorStatus: string,
  agreement: { status: string; start_date: string; end_date: string } | null,
  today: string,
): string | null {
  if (w.status !== 'ACTIVE') return 'The worker record is inactive';
  if (contractorStatus !== 'ACTIVE') return `The contractor is ${contractorStatus.toLowerCase()}`;
  if (w.site_access !== 'GRANTED') return `Site access is ${w.site_access.toLowerCase()}`;
  if (w.access_valid_until && w.access_valid_until < today) return `Site access expired on ${w.access_valid_until}`;
  if (!w.induction_date) return 'The worker has not completed the site safety induction';
  if (!agreement) return 'The contractor has no active agreement covering today';
  const s = agreementState(agreement, today);
  if (s !== 'ACTIVE' && s !== 'EXPIRING') return `The agreement is ${s.toLowerCase().replace('_', ' ')}`;
  return null;
}

/** Days in a month for a YYYY-MM-DD date. */
function monthDays(date: string): number {
  const [y, m] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * Months covered by a payment period, prorated by calendar days, and limited to the
 * agreement's own dates. Used for FIXED_MONTHLY agreements.
 */
export function coveredMonths(periodStart: string, periodEnd: string, agreementStart: string, agreementEnd: string): number {
  const from = periodStart > agreementStart ? periodStart : agreementStart;
  const to = periodEnd < agreementEnd ? periodEnd : agreementEnd;
  if (from > to) return 0;
  let months = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) months += 1 / monthDays(d);
  return Math.round(months * 10000) / 10000;
}

export interface PaymentBasis { workerDays: number; hours: number; units: number; months: number }

/**
 * Contractor payment (FR-CON-008): rate x the quantity the agreement is paid on.
 * A value cap limits the total paid under the agreement, counting earlier payments.
 */
export function paymentAmount(rateBasis: string, rate: number, b: PaymentBasis, cap: number | null = null, paidBefore = 0) {
  const qty = rateBasis === 'DAILY' ? b.workerDays : rateBasis === 'HOURLY' ? b.hours : rateBasis === 'UNIT' ? b.units : b.months;
  let amount = Math.round(qty * rate * 100) / 100;
  let capped = false;
  if (cap !== null && cap !== undefined) {
    const left = Math.max(0, Math.round((cap - paidBefore) * 100) / 100);
    if (amount > left) { amount = left; capped = true; }
  }
  return { quantity: Math.round(qty * 1000) / 1000, amount, capped };
}

/** Contractor evaluation score (FR-CON-009): the mean of four 1-5 ratings. */
export function evaluationScore(e: { quality: number; safety: number; timeliness: number; compliance: number }): number {
  return Math.round(((e.quality + e.safety + e.timeliness + e.compliance) / 4) * 100) / 100;
}
