/** Performance evaluation rules (SRS 4.9). Pure functions so they can be unit-tested. */

export type Direction = 'HIGHER_BETTER' | 'LOWER_BETTER';
export const RATINGS = ['UNSATISFACTORY', 'NEEDS_IMPROVEMENT', 'MEETS', 'EXCEEDS', 'OUTSTANDING'] as const;
export type Rating = typeof RATINGS[number];

const r2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Target achievement in percent (FR-PER-007). For "lower is better" indicators
 * (absence, defects) meeting the target exactly is 100% and half the target is 200%.
 * Capped at 200% so one indicator cannot swamp the rest. Null when not measurable.
 */
export function achievementPct(target: string | number | null, actual: string | number | null, direction: Direction): number | null {
  if (target === null || actual === null || target === undefined || actual === undefined || target === '' || actual === '') return null;
  const t = Number(target);
  const a = Number(actual);
  if (!isFinite(t) || !isFinite(a)) return null;
  let pct: number;
  if (direction === 'HIGHER_BETTER') {
    if (t <= 0) return null;
    pct = (a / t) * 100;
  } else {
    if (a <= 0) pct = 200;
    else if (t <= 0) pct = 0;
    else pct = (t / a) * 100;
  }
  return r2(Math.max(0, Math.min(200, pct)));
}

/** Suggested 1-5 score for an achievement percentage; the reviewer may override it. */
export function scoreFromAchievement(pct: number | null): number | null {
  if (pct === null) return null;
  if (pct >= 120) return 5;
  if (pct >= 100) return 4;
  if (pct >= 90) return 3;
  if (pct >= 75) return 2;
  return 1;
}

export interface ResultRow { weight: string | number; reviewer_score: number | null; achievement_pct?: string | number | null }

/** Weights of the items in a review must add up to 100. Returns the problem, or null. */
export function weightProblem(rows: { weight: string | number }[]): string | null {
  if (!rows.length) return 'Add at least one KPI or competency to the review';
  const total = rows.reduce((s, r) => s + Number(r.weight), 0);
  if (rows.some((r) => Number(r.weight) < 0)) return 'Weights cannot be negative';
  if (Math.abs(total - 100) > 0.01) return `Weights add up to ${r2(total)}; they must add up to 100`;
  return null;
}

/**
 * Overall score: the weighted mean of the reviewer's 1-5 scores (FR-PER-005).
 * A KPI the reviewer did not score falls back to the score its achievement suggests.
 * Returns null while any weighted item has no score at all.
 */
export function overallScore(rows: ResultRow[]): number | null {
  let sum = 0;
  let weights = 0;
  for (const r of rows) {
    const w = Number(r.weight);
    if (!w) continue;
    const ach = r.achievement_pct === null || r.achievement_pct === undefined ? null : Number(r.achievement_pct);
    const s = r.reviewer_score !== null && r.reviewer_score !== undefined ? Number(r.reviewer_score) : scoreFromAchievement(ach);
    if (s === null) return null;
    sum += s * w;
    weights += w;
  }
  return weights ? r2(sum / weights) : null;
}

export function ratingFor(score: number): Rating {
  if (score >= 4.2) return 'OUTSTANDING';
  if (score >= 3.4) return 'EXCEEDS';
  if (score >= 2.6) return 'MEETS';
  if (score >= 1.8) return 'NEEDS_IMPROVEMENT';
  return 'UNSATISFACTORY';
}

/**
 * Promotion recommendations need evidence (FR-PER-011): a reviewer may recommend
 * promotion only from a rating of EXCEEDS or better, and the decision stays with a person.
 */
export function promotionProblem(recommendation: string, rating: Rating | null, note: string | null): string | null {
  if (recommendation === 'NONE') return null;
  if (!note) return 'promotionNote: explain the promotion recommendation';
  if (recommendation === 'RECOMMEND' && rating !== 'EXCEEDS' && rating !== 'OUTSTANDING') {
    return 'A promotion can only be recommended with a rating of exceeds or outstanding; use "consider" instead';
  }
  return null;
}
