/** Occupational safety rules (SRS 4.11). Pure functions so they can be unit-tested. */

/** 5 x 5 risk matrix: likelihood and severity are each 1..5. */
export function riskScore(likelihood: number, severity: number): number {
  for (const [name, v] of [['likelihood', likelihood], ['severity', severity]] as const) {
    if (!Number.isInteger(v) || v < 1 || v > 5) throw new RangeError(`${name} must be a whole number from 1 to 5`);
  }
  return likelihood * severity;
}

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export function riskLevel(score: number): RiskLevel {
  if (score >= 15) return 'CRITICAL';
  if (score >= 10) return 'HIGH';
  if (score >= 5) return 'MEDIUM';
  return 'LOW';
}

/** Days within which a hazard at this level must be reviewed again. */
export function reviewIntervalDays(level: RiskLevel): number {
  return { LOW: 365, MEDIUM: 180, HIGH: 90, CRITICAL: 30 }[level];
}

/**
 * Injury frequency rates from hours worked:
 *   LTIFR = lost-time injuries x 1,000,000 / hours worked
 *   TRIR  = recordable injuries x 200,000 / hours worked
 * Returns null when no hours were worked, rather than dividing by zero.
 */
export function injuryRates(lostTimeInjuries: number, recordableInjuries: number, hoursWorked: number) {
  if (!(hoursWorked > 0)) return { ltifr: null, trir: null };
  const round2 = (x: number) => Math.round(x * 100) / 100;
  return { ltifr: round2((lostTimeInjuries * 1000000) / hoursWorked), trir: round2((recordableInjuries * 200000) / hoursWorked) };
}

/** Recordable = an injury or illness to a person, excluding near misses and pure property damage. */
export function isRecordable(type: string): boolean {
  return type === 'ACCIDENT' || type === 'OCCUPATIONAL_ILLNESS';
}

/**
 * An incident can be closed once it has been investigated (root cause recorded) and every
 * corrective action is verified or cancelled. Returns the reason it cannot close, or null.
 */
export function closeBlocker(incident: { root_cause: string | null; status: string }, actionStatuses: string[]): string | null {
  if (incident.status === 'CLOSED') return 'Incident is already closed';
  if (!incident.root_cause) return 'Record the investigation and root cause before closing';
  const open = actionStatuses.filter((s) => s !== 'VERIFIED' && s !== 'CANCELLED').length;
  if (open) return `${open} corrective action(s) are not yet verified`;
  return null;
}
