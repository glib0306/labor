/** Productivity rules (SRS 4.8). Pure functions so they can be unit-tested. */

export const TASK_STATUSES = ['TODO', 'IN_PROGRESS', 'DONE', 'VERIFIED', 'CANCELLED'] as const;
export type TaskStatus = typeof TASK_STATUSES[number];

const NEXT: Record<TaskStatus, TaskStatus[]> = {
  TODO: ['IN_PROGRESS', 'DONE', 'CANCELLED'],
  IN_PROGRESS: ['TODO', 'DONE', 'CANCELLED'],
  // A completed task is verified, or sent back to work when the verifier rejects it.
  DONE: ['VERIFIED', 'IN_PROGRESS'],
  VERIFIED: [],
  CANCELLED: [],
};

export function canMoveTask(from: TaskStatus, to: TaskStatus): boolean {
  return NEXT[from].includes(to);
}

const r2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Hourly labor cost from a contract (FR-PRO-012). Monthly pay is spread over the
 * average hours in a month (52 weeks / 12); daily pay over a five-day week.
 */
export function hourlyCost(contract: { pay_basis: string; base_rate: string | number; hours_per_week: string | number } | null): number | null {
  if (!contract) return null;
  const rate = Number(contract.base_rate);
  const hpw = Number(contract.hours_per_week);
  if (!(rate > 0)) return null;
  if (contract.pay_basis === 'HOURLY') return rate;
  if (!(hpw > 0)) return null;
  if (contract.pay_basis === 'DAILY') return rate / (hpw / 5);
  return (rate * 12) / (hpw * 52);
}

/** Target rate in units per hour from a work order's target quantity and standard hours. */
export function targetRate(targetQuantity: string | number | null, standardHours: string | number | null): number | null {
  const q = Number(targetQuantity);
  const h = Number(standardHours);
  return q > 0 && h > 0 ? q / h : null;
}

export interface WorkTotals { minutes: number; quantity: number; rejected: number; cost?: number | null }

/**
 * Productivity metrics (FR-PRO-010/011/012): output per hour, efficiency against the
 * target rate, quality (good share of output) and labor cost per good unit.
 * Quantities are what was produced; rejected units are part of the quantity.
 */
export function productivityMetrics(t: WorkTotals, rate: number | null = null) {
  const hours = t.minutes / 60;
  const good = Math.max(0, t.quantity - t.rejected);
  const unitsPerHour = hours > 0 ? good / hours : null;
  return {
    hours: r2(hours),
    quantity: r2(t.quantity),
    goodQuantity: r2(good),
    rejectedQuantity: r2(t.rejected),
    unitsPerHour: unitsPerHour === null ? null : r2(unitsPerHour),
    efficiencyPct: unitsPerHour !== null && rate ? r2((unitsPerHour / rate) * 100) : null,
    qualityPct: t.quantity > 0 ? r2((good / t.quantity) * 100) : null,
    laborCost: t.cost === null || t.cost === undefined ? null : r2(t.cost),
    costPerUnit: t.cost && good > 0 ? r2(t.cost / good) : null,
  };
}

/** Progress of a task with a target quantity, from verified good output; capped at 100. */
export function progressFromOutput(goodQuantity: number, target: string | number | null): number | null {
  const t = Number(target);
  if (!(t > 0)) return null;
  return Math.min(100, Math.round((goodQuantity / t) * 100));
}

/** Checks a work-log entry; returns the reason it is invalid, or null. */
export function workLogProblem(e: { minutes: number; quantity: number; rejected: number; workDate: string }, today: string): string | null {
  if (e.workDate > today) return 'workDate cannot be in the future';
  if (e.minutes <= 0 && e.quantity <= 0) return 'Record time worked, an output quantity, or both';
  if (e.minutes > 24 * 60) return 'minutes: cannot exceed 24 hours in one day';
  if (e.rejected < 0 || e.quantity < 0) return 'Quantities cannot be negative';
  if (e.rejected > e.quantity) return 'rejectedQuantity cannot exceed quantity';
  return null;
}
