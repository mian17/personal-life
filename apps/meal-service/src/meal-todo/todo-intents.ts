import type { CreateIntent, RenameIntent, TickIntent } from '@life/service-kit';
import type { MealGroup } from '../entries/dto/create-entry.dto.js';

/**
 * The payloads meal-service owes todo-service, as pure functions — no I/O, no
 * clock, no repository. `docs/roadmap/research/outbox-atomicity.md` §1 keeps the
 * shape here and the decision in `MealTodoProducerService`, so a payload can be
 * asserted without a database and a producer can change its mind without
 * touching the wire form.
 *
 * The wire half — the three destination names, the grant path, the intent shapes,
 * and the rename token — is `@life/service-kit`'s (`outbox/todo-intents.ts`), shared
 * with every other producer. What stays here is what only meals know: the groups a
 * task exists for, the origin it writes under, its `originId`, and its title
 * sentence.
 *
 * Every function takes `today` from its caller. The day is always the client's,
 * never this process's (lesson 0019), so nothing below reads `Date.now()`.
 */

/**
 * The shared wire contract, re-exported for the suites that read it from this module
 * rather than from `@life/service-kit`. Not a second declaration: the same symbols,
 * passed through.
 */
export {
  ORIGIN_GRANT_PATH,
  TODOS_COMPLETE,
  TODOS_CREATE,
  TODOS_RENAME,
  TODOS_RENAME_PRODUCER,
} from '@life/service-kit';

export type { CreateIntent, RenameIntent, TickIntent, TodoTitleRefresher } from '@life/service-kit';

/** The meal groups that earn a daily task; `snack` does not (it has no rhythm). */
export const TODO_GROUPS = ['breakfast', 'lunch', 'dinner'] as const;

/** One group this service produces tasks for. */
export type TodoGroup = (typeof TODO_GROUPS)[number];

/**
 * The origin this service writes under.
 *
 * Stated once here: the origin is the value `POST /api/todos/origin-grant` is asked
 * for, and a producer that hard-coded it at its call site would be a second opinion
 * about a fact that belongs to one place. The path beside it is the shared contract's.
 */
export const MEAL_ORIGIN_SERVICE = 'meal-service';

/**
 * The producer's own id for one group's todo: `meal:<group>`.
 *
 * Stable across days on purpose. The destination's `(ownerSub, originService,
 * originId)` unique index means one row per group forever, so a redelivered
 * create answers 409 instead of making a second task, and nothing accumulates
 * as days pass.
 */
export function originIdForGroup(group: TodoGroup): string {
  return `meal:${group}`;
}

/** `Eat Breakfast to reach 2200 kcal` — the group capitalised, the target a whole number. */
export function titleForGroup(group: TodoGroup, calories: number): string {
  return `Eat ${capitalise(group)} to reach ${Math.round(calories)} kcal`;
}

/** The create intent for one group on one day. */
export function createIntent(group: TodoGroup, calories: number, today: string): CreateIntent {
  return {
    title: titleForGroup(group, calories),
    originId: originIdForGroup(group),
    repeat: 'daily',
    dueDate: today,
  };
}

/**
 * The tick intent for one group on one day.
 *
 * It carries the title as well as the pin, so the tick does two jobs in one
 * call: it logs the day's task and it refreshes the task's calorie number in
 * place. Without the title a changed target reaches the todo row only when a
 * create happens to be re-enqueued, which leaves the user a stale goal. The
 * same `titleForGroup` sentence is used as on the create, so the two intents
 * can never disagree.
 *
 * The occurrence pin is what makes a redelivered tick safe: todo-service logs
 * the named occurrence and answers "already logged" as a no-op, so a second
 * delivery advances nothing. An unpinned tick would tick whatever is currently
 * due and walk the task a day forward per delivery — the one failure the pin
 * exists to prevent (`SPEC-todo-origin` §9.16).
 */
export function tickIntent(group: TodoGroup, calories: number, today: string): TickIntent {
  return {
    title: titleForGroup(group, calories),
    occurrence: today,
    originId: originIdForGroup(group),
  };
}

/**
 * The rename intent for one group: the same title sentence a create would write,
 * with no day attached.
 *
 * There is no `occurrence` here on purpose. A tick names a day because it logs one;
 * a rename names nothing but the row, so it cannot be pinned to a day that does not
 * exist and cannot move a due date. The task it means is `originIdForGroup`, which
 * is stable forever, so the intent needs no other identity.
 */
export function renameIntent(group: TodoGroup, calories: number): RenameIntent {
  return {
    title: titleForGroup(group, calories),
    originId: originIdForGroup(group),
  };
}

/** Whether a logged entry's group has a task to tick. */
export function isTodoGroup(group: MealGroup): group is TodoGroup {
  return (TODO_GROUPS as readonly string[]).includes(group);
}

/** `breakfast` -> `Breakfast`: the sentence's opening word, never the raw key. */
function capitalise(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}
