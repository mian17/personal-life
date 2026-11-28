import type { EntityManager } from 'typeorm';

/**
 * The wire contract every producer service shares with todo-service
 * (`SPEC-todo-origin` §7).
 *
 * It lives beside the outbox because the two are one seam: `OutboxService` stores the
 * destination and the payload, and this file states what those bytes are. A producer
 * that declared its own copy would be a second opinion about a route todo-service owns —
 * the kind of copy that silently drifts when a route moves. What stays with each
 * service is everything that is genuinely its own: the origin it writes under, its
 * `originId`, and the sentence its tasks carry.
 */

/** Logical destination for a create intent (`Outbox.destination`, not a URL). */
export const TODOS_CREATE = 'todos.create';

/** Logical destination for a tick intent. */
export const TODOS_COMPLETE = 'todos.complete';

/**
 * Logical destination for a rename intent: refresh an **open** task's title after the
 * value in it changed (`SPEC-todo-origin` §9.15 follow-up).
 */
export const TODOS_RENAME = 'todos.rename';

/**
 * The route a producer grants itself its origin through.
 *
 * Stated once, here, because both the request's path and the grant it names belong to
 * the destination: a producer that hard-coded the path at its call site would be a
 * second opinion about a route it does not own.
 */
export const ORIGIN_GRANT_PATH = '/api/todos/origin-grant';

/** `POST /api/todos/origin` body — the create-by-origin route's shape. */
export interface CreateIntent {
  title: string;
  originId: string;
  repeat: 'daily';
  dueDate: string;
}

/** `POST /api/todos/origin/:originId/complete` body, plus the task it means. */
export interface TickIntent {
  title: string;
  occurrence: string;
  /**
   * The task to tick. It travels *inside* the body because the BFF does the delivering
   * and has no other way to know which todo a bare tick names — the route's own path
   * parameter is built from this value.
   */
  originId: string;
}

/**
 * `POST /api/todos/origin/:originId/rename` body, plus the task it means.
 *
 * A rename is the tick's title refresh without the tick: same sentence, same task, no
 * occurrence — because a rename has no day.
 */
export interface RenameIntent {
  title: string;
  originId: string;
}

/**
 * DI token for the title refresh, declared here because it sits on neither side of the
 * cycle that forces it: a producer injects the service that owns the changed value, so
 * that service cannot import the producer's class — `emitDecoratorMetadata` would
 * evaluate that class while its own module is still initialising, which is a reference
 * error at boot. A token has no such problem: the write names only this constant and the
 * shape below.
 */
export const TODOS_RENAME_PRODUCER = Symbol('TODOS_RENAME_PRODUCER');

/** What a write that changed a task's title needs from its producer: re-title it. */
export interface TodoTitleRefresher {
  refreshTitles(ownerSub: string, day: string, manager: EntityManager): Promise<void>;
}
