/**
 * The daily-goal range (`SPEC-meditation-app` §1): default 15 minutes, any whole minute
 * from 1 to 1440. The owner types the number, so the range is the whole rule — there is
 * no grid to land on, and 23 is stored as 23.
 *
 * The bounds are the sitting stepper's own (`MEDITATION_MINUTE_STEP` in
 * `apps/app/lib/meditation-clock.ts`), because a goal can ask for anything a single sitting
 * can be. Neither side imports the other, so the two ranges are kept equal by hand: changing
 * one is changing both.
 */
export const DEFAULT_GOAL_MINUTES = 15;
export const GOAL_MIN_MINUTES = 1;
export const GOAL_MAX_MINUTES = 1440;

/**
 * The goal as it is stored: the whole minute nearest the one given, inside 1–1440.
 * Out-of-range values are clamped rather than refused — the goal is a knob, not a
 * contract — so 0 reads back as 1 and 2000 as 1440.
 */
export function clampGoal(goalMinutes: number): number {
  return Math.min(Math.max(Math.round(goalMinutes), GOAL_MIN_MINUTES), GOAL_MAX_MINUTES);
}

/**
 * The sitting length's range: a minute to a day, on any whole minute — the same bounds the goal
 * uses. The stepper moves it a minute at a time, so the range is the whole rule — there is no grid
 * to land on.
 */
export const PLANNED_MIN_MINUTES = 1;
export const PLANNED_MAX_MINUTES = 1440;

/**
 * The planned length as it is stored: the whole minute nearest the one given, inside 1–1440.
 * Clamped rather than refused, the same way the goal is — a length is a knob, not a contract.
 */
export function clampPlannedMinutes(minutes: number): number {
  return Math.min(Math.max(Math.round(minutes), PLANNED_MIN_MINUTES), PLANNED_MAX_MINUTES);
}
