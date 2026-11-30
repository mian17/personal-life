import type { CreateIntent, RenameIntent, TickIntent } from '@life/service-kit';

/**
 * The payloads meditation-service owes todo-service, as pure functions — no I/O,
 * no clock, no repository. The same seam `meal-service/src/meal-todo/todo-intents.ts`
 * draws: the decision belongs to `MeditationTodoProducerService`, so a payload can be
 * asserted without a database and a producer can change its mind without touching the
 * wire form.
 *
 * The wire half — the three destination names, the grant path, the intent shapes, and
 * the rename token — is `@life/service-kit`'s (`outbox/todo-intents.ts`), shared with
 * every other producer. What stays here is what only meditation knows: the origin it
 * writes under, its one `originId`, and its title sentence.
 *
 * Every function takes the day from its caller. The day is always the client's, never
 * this process's (lesson 0019), so nothing below reads `Date.now()`.
 */

/**
 * The origin this service writes under.
 *
 * Stated once here: the origin is the value `POST /api/todos/origin-grant` is asked for,
 * and a producer that hard-coded it at its call site would be a second opinion about a
 * fact that belongs to one place.
 */
export const MEDITATION_ORIGIN_SERVICE = 'meditation-service';

/**
 * This service's own id for the one todo it produces, `meditation:daily`.
 *
 * Stable across days on purpose. The destination's `(ownerSub, originService, originId)`
 * unique index means one row per owner forever, so a redelivered create answers 409
 * instead of making a second task, and nothing accumulates as days pass.
 */
export const MEDITATION_ORIGIN_ID = 'meditation:daily';

/** `Sit 20 min` — the goal as a whole number of minutes. */
export function titleForMinutes(minutes: number): string {
  return `Sit ${Math.round(minutes)} min`;
}

/** The create intent for the owner's one task on one day. */
export function createIntent(minutes: number, day: string): CreateIntent {
  return {
    title: titleForMinutes(minutes),
    originId: MEDITATION_ORIGIN_ID,
    repeat: 'daily',
    dueDate: day,
  };
}

/**
 * The tick intent for one day.
 *
 * It carries the title as well as the pin, so the tick does two jobs in one call: it
 * logs the day's task and it refreshes the task's goal number in place. Without the
 * title a changed goal would reach the todo row only when a create happens to be
 * re-enqueued, which leaves the user a stale goal. The same `titleForMinutes` sentence
 * is used as on the create, so the two intents can never disagree.
 *
 * The occurrence pin is what makes a redelivered tick safe: todo-service logs the named
 * occurrence and answers "already logged" as a no-op, so a second delivery advances
 * nothing. An unpinned tick would tick whatever is currently due and walk the task a day
 * forward per delivery — the one failure the pin exists to prevent
 * (`SPEC-todo-origin` §9.16).
 */
export function tickIntent(minutes: number, day: string): TickIntent {
  return {
    title: titleForMinutes(minutes),
    occurrence: day,
    originId: MEDITATION_ORIGIN_ID,
  };
}

/**
 * The rename intent: the same title sentence a create would write, with no day attached.
 *
 * There is no `occurrence` here on purpose. A tick names a day because it logs one; a
 * rename names nothing but the row, so it cannot be pinned to a day that does not exist
 * and cannot move a due date.
 */
export function renameIntent(minutes: number): RenameIntent {
  return {
    title: titleForMinutes(minutes),
    originId: MEDITATION_ORIGIN_ID,
  };
}
