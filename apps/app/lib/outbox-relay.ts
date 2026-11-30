import 'server-only';
import { after } from 'next/server';
import { ApiError } from './api-error';
import { callService } from './client';
import { MEAL_TODO_PRODUCER } from './meal-api';
import { MEDITATION_TODO_PRODUCER } from './meditation-api';
import { completeTodoByOrigin, createTodoWithOrigin, type TodoOriginCreateBody } from './todo-api';

/**
 * The delivery leg of the producer → todo outbox, and the reason it lives in the BFF.
 *
 * An intent is not sendable by any service: `origin_grant` in todo-service is keyed
 * `(ownerSub, clientId, direction, originService)`, the grant is written for the client
 * the user's own token names (`app`, the BFF), and `clientCredentials` is disabled in the
 * IdP. So the only caller that can act on the grant is this one, holding the user's
 * session — and it must name the origin it acts for, which is the producer's own service
 * name (todo-service answers 403 for an origin the user never granted). Each producer
 * therefore exposes two routes over its own queue, and this module drains them:
 *
 * - `GET <area>/pending` — the rows it still owes, oldest first;
 * - `POST <area>/published` — how a whole batch went, one call.
 *
 * Three rules hold for every delivery, for every producer:
 * - one bad row never aborts the batch — each attempt is isolated and reported;
 * - the outcome is recorded in **one** call per batch per producer, successes and
 *   failures together, so a stuck row carries the reason it stuck (`lastError`);
 * - nothing here throws into the caller. The meal was logged, the sitting was recorded;
 *   the tick is best-effort, and a page must never fail because a todo could not be
 *   ticked.
 */

/** One service that owes todo-service intents, and the area its two queue routes sit under. */
export interface TodoProducer {
  /** The service's name, for the relay's log lines. */
  service: string;
  /** The service's base URL, as its client module spells it. */
  base: string;
  /** The queue's area: pending reads `GET <area>/pending`, outcomes `POST <area>/published`. */
  area: string;
}

/**
 * One intent a producer still owes: this service's delivery id, the logical destination
 * (`todos.create` / `todos.complete` / `todos.rename`), and the exact JSON body the
 * destination service accepts.
 *
 * The payload is forwarded verbatim — the relay reads two fields out of it to build a
 * route and sends nothing else, so there is no second place where the wire shape of an
 * intent is defined.
 */
export interface PendingIntent {
  id: string;
  destination: string;
  payload: string;
}

/**
 * One row's outcome after a delivery attempt. `published: false` keeps the row pending and
 * carries the reason, so a queue that cannot drain stays diagnosable instead of stuck.
 */
export interface IntentOutcome {
  id: string;
  published: boolean;
  lastError?: string;
}

/** The destinations this relay knows how to send. */
const TODOS_CREATE = 'todos.create';
const TODOS_COMPLETE = 'todos.complete';
const TODOS_RENAME = 'todos.rename';

/** The two suffixes a producer's queue answers on; a producer states only its area. */
const PENDING_SUFFIX = '/pending';
const PUBLISHED_SUFFIX = '/published';

/**
 * The todo-service origin, spelled exactly as `lib/todo-api.ts` spells it.
 *
 * It is repeated here rather than imported because that module exports no base and
 * its one helper for this route does not exist yet; a relay that could only reach
 * the rename by widening `todo-api` would be a bigger change than the destination
 * it needs. ponytail: one duplicated base; move the send into `lib/todo-api.ts`
 * beside the create/tick helpers when that file is next open.
 */
const TODO_API_URL = process.env.TODO_API_URL ?? 'http://127.0.0.1:3005';

/**
 * The reason recorded when todo-service answers `403`: the user revoked the grant or
 * was never given one, so this row is terminal and must stop occupying the queue.
 * Publishing it with this reason is the revocation semantics the roadmap left as a
 * project decision — the alternative (retrying forever) would keep a dead intent in
 * front of every live one.
 */
const REVOKED_REASON = 'rejected by todos: 403 (revoked or never granted)';

/**
 * Every service that owes todo-service intents. A producer is drained through the same
 * two routes and the same send path, so adding one is adding its descriptor here — the
 * relay's delivery rules stay stated once.
 */
const PRODUCERS: TodoProducer[] = [MEAL_TODO_PRODUCER, MEDITATION_TODO_PRODUCER];

/** What one drain did: rows closed, and rows still owed, summed over every producer. */
export interface DrainResult {
  delivered: number;
  failed: number;
}

/** The create body, read out of the payload the producer serialized. */
type CreatePayload = Partial<TodoOriginCreateBody> & Record<string, unknown>;

/** The fields a tick needs, read out of its payload. */
interface TickPayload {
  title?: string;
  occurrence?: string;
  originId?: string;
}

/** The fields a rename needs: the task it names and the title it should carry. */
interface RenamePayload {
  title?: string;
  originId?: string;
}

/**
 * Drain every producer's pending intents: send each to todo-service with the user's own
 * token, then report each batch's outcomes in one call.
 *
 * Never throws. A producer whose read fails contributes nothing and logs one line — the
 * caller is a page action that already succeeded, and delivery is not its concern.
 */
export async function deliverPendingTodos(): Promise<DrainResult> {
  const batches = await Promise.all(PRODUCERS.map(drainProducer));
  return {
    delivered: batches.reduce((total, batch) => total + batch.delivered, 0),
    failed: batches.reduce((total, batch) => total + batch.failed, 0),
  };
}

/**
 * Fire-and-forget the drain from a page action that has already saved the user's write.
 *
 * The write that matters is done; delivery is best-effort, so the page does not wait on
 * it. But "not awaited" is not "safe to abandon": a bare unawaited call loses its
 * request context the moment the action redirects, because `redirect()` throws Next's
 * control-flow error, the action returns, and the in-flight fetches die with the
 * request. That is how eleven `todos.complete` rows sat pending while every
 * `todos.create` row — kicked from a request that stayed alive — was published.
 *
 * `next/server`'s `after()` keeps the drain alive past the response: it schedules the
 * task to run once the response is sent, still inside the request's lifetime, so a
 * redirect or a revalidate can no longer cut it short.
 *
 * `after()` throws outside a request scope — a unit test, a script, a module import —
 * so that one case falls back to the plain unawaited call: a caller with no request to
 * keep alive still drains, and no call site has to know which kind it is.
 */
export function kickPendingTodos(): void {
  try {
    after(drainPendingTodos);
  } catch {
    void drainPendingTodos();
  }
}

/**
 * One drain, with its rejection turned into a warn line. Nothing here throws into the
 * caller: the meal was logged, the sitting was recorded, and a drain that fails inside
 * `after()` is a log entry rather than an unhandled rejection.
 */
async function drainPendingTodos(): Promise<void> {
  try {
    await deliverPendingTodos();
  } catch (error) {
    console.warn(`todo outbox relay: drain failed: ${reasonOf(error)}`);
  }
}

/** One producer's queue, drained and reported: rows closed, and rows still owed. */
async function drainProducer(producer: TodoProducer): Promise<DrainResult> {
  const intents = await readPendingQueue(producer);
  if (intents.length === 0) return { delivered: 0, failed: 0 };

  const outcomes = await attemptEach(producer, intents);
  await reportOutcomes(producer, outcomes);
  return tally(outcomes);
}

/**
 * One attempt per row, in queue order, each isolated from the rows behind it.
 *
 * The rows are chained rather than fanned out: the next attempt starts only once the
 * previous one has answered, so two intents naming the same task can never race.
 */
async function attemptEach(
  producer: TodoProducer,
  intents: PendingIntent[],
): Promise<IntentOutcome[]> {
  const outcomes: IntentOutcome[] = [];
  await intents.reduce<Promise<void>>(
    (previous, intent) =>
      previous.then(async () => {
        outcomes.push(await attempt(producer, intent));
      }),
    Promise.resolve(),
  );
  return outcomes;
}

/** Rows closed against rows still owed, for one producer's batch. */
function tally(outcomes: IntentOutcome[]): DrainResult {
  return {
    delivered: outcomes.filter((outcome) => outcome.published).length,
    failed: outcomes.filter((outcome) => !outcome.published).length,
  };
}

/**
 * One intent's attempt, as the outcome to report.
 *
 * `409` is success, for two different reasons that are both "the row is already in
 * the state this intent wanted": a create is idempotent by origin id, and a rename
 * refuses a **done** task — the owner finished it, so the task is a record of what
 * they did and must not be rewritten. Publishing either one is the honest outcome;
 * retrying it would spin forever. `403` publishes with the revocation reason
 * (terminal). Anything else leaves the row pending with its reason, so the next
 * drain retries it.
 */
async function attempt(producer: TodoProducer, intent: PendingIntent): Promise<IntentOutcome> {
  try {
    await send(producer, intent);
    return { id: intent.id, published: true };
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      return { id: intent.id, published: true };
    }
    if (error instanceof ApiError && error.status === 403) {
      return { id: intent.id, published: true, lastError: REVOKED_REASON };
    }
    return { id: intent.id, published: false, lastError: reasonOf(error) };
  }
}

/**
 * Send one intent to todo-service, naming the origin it acts for. An unknown
 * destination, or a payload that cannot name what it means, is a skip with a logged
 * reason rather than a guess: sending a tick at the wrong task would log the wrong day.
 *
 * The origin is the **producer's** own name, taken from its descriptor and never from
 * the payload — todo-service answers 403 unless the user's token holds a write grant
 * for exactly that origin, so a payload naming its own origin could only re-name a
 * capability the producer already has.
 */
async function send(producer: TodoProducer, intent: PendingIntent): Promise<void> {
  switch (intent.destination) {
    case TODOS_CREATE:
      return sendCreate(intent.payload, producer.service);
    case TODOS_COMPLETE:
      return sendTick(intent.payload, producer.service);
    case TODOS_RENAME:
      return sendRename(intent.payload, producer.service);
    default:
      throw new Error(`unknown destination: ${intent.destination}`);
  }
}

/**
 * `POST /api/todos/origin` with the producer's body, unreshaped, plus the origin it
 * acts for. Only the fields that must be present are validated; the rest is forwarded
 * verbatim, so a field the producer adds later reaches todo-service without a change here.
 */
async function sendCreate(raw: string, originService: string): Promise<void> {
  const payload = parse<CreatePayload>(raw);
  const { title, originId } = payload;
  if (typeof title !== 'string' || typeof originId !== 'string') {
    throw new TypeError('create intent is missing title or originId');
  }
  await createTodoWithOrigin({ ...payload, title, originId, originService });
}

/**
 * `POST /api/todos/origin/:originId/complete`, pinned to the payload's occurrence and
 * carrying its title. A row written before ticks carried `originId` has no task to
 * name, so it is skipped with a logged reason — never guessed at.
 */
async function sendTick(raw: string, originService: string): Promise<void> {
  const payload = parse<TickPayload>(raw);
  if (!payload.originId) {
    throw new Error('tick intent carries no originId: skipped');
  }
  await completeTodoByOrigin(payload.originId, {
    originService,
    ...(payload.title === undefined ? {} : { title: payload.title }),
    ...(payload.occurrence === undefined ? {} : { occurrence: payload.occurrence }),
  });
}

/**
 * `POST /api/todos/origin/:originId/rename`, carrying the payload's title.
 *
 * A rename names a title or it is not one, so a payload without it is a skip with a
 * logged reason rather than a request that would do nothing.
 */
async function sendRename(raw: string, originService: string): Promise<void> {
  const payload = parse<RenamePayload>(raw);
  if (!payload.originId) {
    throw new Error('rename intent carries no originId: skipped');
  }
  if (typeof payload.title !== 'string') {
    throw new TypeError('rename intent is missing title');
  }
  await callService(
    TODO_API_URL,
    `/api/todos/origin/${encodeURIComponent(payload.originId)}/rename`,
    { method: 'POST', body: JSON.stringify({ title: payload.title, originService }) },
  );
}

/**
 * The intents this producer still owes its owner, or none when the read fails — a failed
 * read is a warn line, never a throw, because the caller already did its write.
 */
async function readPendingQueue(producer: TodoProducer): Promise<PendingIntent[]> {
  try {
    const { intents } = await callService<{ intents: PendingIntent[] }>(
      producer.base,
      `${producer.area}${PENDING_SUFFIX}`,
    );
    return Array.isArray(intents) ? intents : [];
  } catch (error) {
    console.warn(`todo outbox: ${producer.service} pending read failed: ${reasonOf(error)}`);
    return [];
  }
}

/**
 * Record a whole batch's outcomes in one call. The service writes each row owner-scoped, so
 * an id from another owner is ignored.
 *
 * A failure here is logged and swallowed: the sends happened but the bookkeeping did not,
 * so the rows stay pending and the next drain re-sends them. At-least-once, which is this
 * pattern's promise.
 */
async function reportOutcomes(producer: TodoProducer, outcomes: IntentOutcome[]): Promise<void> {
  try {
    await callService<{ updated: number }>(producer.base, `${producer.area}${PUBLISHED_SUFFIX}`, {
      method: 'POST',
      body: JSON.stringify({ records: outcomes }),
    });
  } catch (error) {
    console.warn(`todo outbox: ${producer.service} outcome report failed: ${reasonOf(error)}`);
  }
}

function parse<T>(raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error('intent payload is not JSON');
  }
}

/** One capped line, never a stack — the same rule the outbox's own `lastError` follows. */
function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : textOf(error);
  return message.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * A rejection that did not arrive as an `Error`, as text.
 *
 * A thrown string is already its own reason. Anything else is serialized, because
 * `String(value)` would report `[object Object]` and spend the whole cap saying nothing
 * about why the row is still pending.
 */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return value.toString();
  }
  if (typeof value !== 'object' || value === null) return 'a rejection that is not printable';
  try {
    return JSON.stringify(value) || 'a rejection that carries no text';
  } catch {
    return 'a rejection that could not be serialized';
  }
}
