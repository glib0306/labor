/** Application pipeline rules (SRS 4.3). Pure functions so they can be unit-tested. */
export const STAGES = ['APPLIED', 'SCREENING', 'INTERVIEW', 'EXAMINATION', 'SELECTED', 'OFFERED', 'HIRED', 'REJECTED', 'WITHDRAWN'] as const;
export type Stage = typeof STAGES[number];

const NEXT: Record<Stage, Stage[]> = {
  APPLIED: ['SCREENING', 'INTERVIEW', 'EXAMINATION', 'REJECTED', 'WITHDRAWN'],
  SCREENING: ['INTERVIEW', 'EXAMINATION', 'REJECTED', 'WITHDRAWN'],
  INTERVIEW: ['EXAMINATION', 'SELECTED', 'REJECTED', 'WITHDRAWN'],
  EXAMINATION: ['INTERVIEW', 'SELECTED', 'REJECTED', 'WITHDRAWN'],
  SELECTED: ['OFFERED', 'REJECTED', 'WITHDRAWN'],
  // An offer that is declined or withdrawn returns the candidate to SELECTED, so a new offer can be made.
  OFFERED: ['HIRED', 'SELECTED', 'REJECTED', 'WITHDRAWN'],
  HIRED: [],
  REJECTED: [],
  WITHDRAWN: [],
};

/** OFFERED and HIRED are reached only through the offer and hire actions, never by a plain stage move. */
export const SYSTEM_STAGES: Stage[] = ['OFFERED', 'HIRED'];

export function canMove(from: Stage, to: Stage): boolean {
  return NEXT[from].includes(to);
}

export function isClosed(stage: Stage): boolean {
  return NEXT[stage].length === 0;
}

/**
 * Selection must rest on recorded evidence (FR-REC-008..010): at least one interview
 * evaluation or an examination result. Returns the reason it is blocked, or null.
 */
export function selectionBlocker(evaluations: number, examScore: string | number | null, passMark: number | null = null): string | null {
  const hasExam = examScore !== null && examScore !== undefined && examScore !== '';
  if (!evaluations && !hasExam) return 'Record an interview evaluation or an examination result before selecting the candidate';
  if (hasExam && passMark !== null && Number(examScore) < passMark && !evaluations) {
    return `Examination score ${examScore} is below the pass mark ${passMark}`;
  }
  return null;
}

/** Average evaluation score (1-5) to one decimal, and the count of each recommendation. */
export function summarizeEvaluations(rows: { score: number; recommendation: string }[]) {
  const counts: Record<string, number> = { HIRE: 0, MAYBE: 0, NO_HIRE: 0 };
  let total = 0;
  for (const r of rows) {
    total += Number(r.score);
    counts[r.recommendation] = (counts[r.recommendation] || 0) + 1;
  }
  return { count: rows.length, average: rows.length ? Math.round((total / rows.length) * 10) / 10 : null, recommendations: counts };
}

/** Default onboarding checklist created when a candidate is hired (FR-REC-012). Offsets are days from the start date. */
export const ONBOARDING_TASKS: [string, number][] = [
  ['Signed contract and personal details on file', -1],
  ['Identity and right-to-work documents verified', -1],
  ['Bank details for payroll recorded', 0],
  ['System account and access card issued', 0],
  ['Workplace induction and safety briefing', 1],
  ['Protective equipment issued (if the role needs it)', 1],
  ['Introduced to supervisor and team', 1],
  ['Probation review scheduled', 7],
];
