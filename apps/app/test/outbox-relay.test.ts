jest.mock('@/lib/client', () => ({ callService: jest.fn() }));
jest.mock('@/lib/auth/require-session', () => ({
  requireSession: jest.fn(async () => ({ accessToken: mockSessionToken })),
}));
// `after()` is the seam between "a kick" and "a drain that outlives the response", so a
// case states which side of it it is testing: no implementation means no request scope,
// which is exactly what the real one throws on.
const mockAfter = jest.fn();
jest.mock('next/server', () => ({ after: (task: () => unknown) => mockAfter(task) }));

import { callService } from '@/lib/client';
import { ApiError } from '@/lib/api-error';
import { deliverPendingTodos, kickPendingTodos } from '@/lib/outbox-relay';

/**
 * The relay's contract: it reads every producer's queue, sends each intent to
 * todo-service **with the caller's own token** (the only credential a grant names),
 * and reports each batch once.
 *
 * `callService` is mocked, so the assertions are on what the relay asked the BFF
 * transport to do — which is where the token lives (`lib/client.ts` attaches it, the
 * relay never touches it). That is why "the session token is attached" is asserted as
 * "the call went through `callService`, and the real transport it stands in for put the
 * session's bearer on every request": the relay has no other way to reach a service,
 * and a direct `fetch` here would bypass the session entirely.
 */

const mockSessionToken = 'session-token-from-the-cookie';

const mockCallService = callService as unknown as jest.Mock;

const MEAL_API_URL = process.env.MEAL_API_URL ?? 'http://127.0.0.1:3106';
const MEDITATION_API_URL = process.env.MEDITATION_API_URL ?? 'http://127.0.0.1:3109';
const TODO_API_URL = process.env.TODO_API_URL ?? 'http://127.0.0.1:3005';

/** One producer's queue: its base and the two routes the relay drains it through. */
interface Queue {
  base: string;
  pending: string;
  published: string;
}

const MEAL_QUEUE: Queue = {
  base: MEAL_API_URL,
  pending: '/api/meal-todo/pending',
  published: '/api/meal-todo/published',
};

const MEDITATION_QUEUE: Queue = {
  base: MEDITATION_API_URL,
  pending: '/api/meditation-todo/pending',
  published: '/api/meditation-todo/published',
};

/** One pending intent as a producer serves it. */
interface Intent {
  id: string;
  destination: string;
  payload: string;
}

function intent(id: string, destination: string, payload: Record<string, unknown>): Intent {
  return { id, destination, payload: JSON.stringify(payload) };
}

const createPayload = {
  title: 'Eat Breakfast to reach 2200 kcal',
  originId: 'meal:breakfast',
  repeat: 'daily',
  dueDate: '2026-09-03',
};

const tickPayload = {
  title: 'Eat Breakfast to reach 2200 kcal',
  occurrence: '2026-09-03',
  originId: 'meal:breakfast',
};

/** A rename carries the new number and no day: it refreshes a row, it logs nothing. */
const renamePayload = {
  title: 'Eat Breakfast to reach 2500 kcal',
  originId: 'meal:breakfast',
};

/** The meditation producer's one tick intent: the sitting that reached the day's goal. */
const meditationTickPayload = {
  title: 'Sit 20 min',
  occurrence: '2026-09-03',
  originId: 'meditation:daily',
};

/**
 * Answer both producers' queue reads, and accept their outcome reports.
 *
 * Routing by base and path rather than by call order means a test states which call
 * failed, instead of relying on the sequence two parallel drains happen to produce.
 */
function routeQueues(...queues: Array<[Queue, Intent[]]>): void {
  const pendingAnswers = new Map(
    queues.map(([queue, intents]) => [`${queue.base}${queue.pending}`, intents]),
  );
  const reportAnswers = new Set(queues.map(([queue]) => `${queue.base}${queue.published}`));

  mockCallService.mockImplementation((base: string, path: string) => {
    const route = `${base}${path}`;
    const intents = pendingAnswers.get(route);
    if (intents) return Promise.resolve({ intents });
    if (reportAnswers.has(route)) return Promise.resolve({ updated: 1 });
    return Promise.resolve({});
  });
}

/** The meal queue holds these intents; the meditation queue holds none. */
function routeMealQueue(...intents: Intent[]): void {
  routeQueues([MEAL_QUEUE, intents], [MEDITATION_QUEUE, []]);
}

/** The meal queue holds `intents`, the meditation queue holds none, and todo-service answers by `send`. */
function routeMealQueueThrough(
  intents: Intent[],
  send: (path: string, init?: RequestInit) => Promise<unknown>,
): void {
  mockCallService.mockImplementation((base: string, path: string, init?: RequestInit) => {
    if (base === TODO_API_URL) return send(path, init);
    if (base === MEDITATION_API_URL) return Promise.resolve({ intents: [] });
    return Promise.resolve(path.endsWith('/pending') ? { intents } : { updated: intents.length });
  });
}

/** The published report one producer's drain sent, if any. */
function reportedRecords(queue: Queue = MEAL_QUEUE): Array<{
  id: string;
  published: boolean;
  lastError?: string;
}> {
  const call = mockCallService.mock.calls.find(
    ([base, path]: [string, string]) => base === queue.base && path === queue.published,
  ) as [string, string, RequestInit] | undefined;
  return call ? JSON.parse(String(call[2].body)).records : [];
}

/** The todo-service paths this drain called, in order. */
function todoCalls(): string[] {
  return mockCallService.mock.calls
    .filter(([base]: [string]) => base === TODO_API_URL)
    .map(([, path]: [string, string]) => path);
}

/** The body of the one todo-service call at `path`. */
function todoBody(path: string): unknown {
  const call = mockCallService.mock.calls.find(
    ([base, sentPath]: [string, string]) => base === TODO_API_URL && sentPath === path,
  ) as [string, string, RequestInit];
  return JSON.parse(String(call[2].body));
}

/** The queue reads this drain made, as `<base><path>` pairs. */
function queueReads(): string[] {
  return mockCallService.mock.calls
    .filter(([, path]: [string, string]) => path.endsWith('/pending'))
    .map(([base, path]: [string, string]) => `${base}${path}`);
}

/**
 * Let a fire-and-forget drain run to its end.
 *
 * `kickPendingTodos` returns before its promises settle — that is the point of the kick — so a
 * case that asserts what it did has to wait for the chain. Every link is a resolved promise, so
 * one macrotask boundary drains the whole queue.
 */
async function settleDrain(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Put the relay inside a request scope: `after()` takes the task and hands it back to the
 * case, which runs it the way Next runs it once the response has been sent.
 */
function scheduledByAfter(): Array<() => unknown> {
  const scheduled: Array<() => unknown> = [];
  mockAfter.mockImplementation((task: () => unknown) => {
    scheduled.push(task);
  });
  return scheduled;
}

/**
 * A rejection `reasonOf` cannot print. It is the only thing that escapes the relay's own
 * guards — every other failure becomes a row outcome or a warn line further in — so it is
 * what reaches the outer catch, which exists as a backstop.
 */
function unprintableRejection(): Error {
  const error = new Error('ignored');
  Object.defineProperty(error, 'message', {
    get() {
      throw new TypeError('this message cannot be read');
    },
  });
  return error;
}

beforeEach(() => {
  mockCallService.mockReset();
  // Outside a request scope, which is where every case below starts: `after()` throws and
  // the kick falls back to draining immediately.
  mockAfter.mockReset();
  mockAfter.mockImplementation(() => {
    throw new Error('`after` was called outside a request scope.');
  });
});

test('a create intent becomes POST /api/todos/origin with its payload intact', async () => {
  routeMealQueue(intent('i1', 'todos.create', createPayload));

  const result = await deliverPendingTodos();

  expect(result).toEqual({ delivered: 1, failed: 0 });
  expect(todoCalls()).toEqual(['/api/todos/origin']);
  expect(todoBody('/api/todos/origin')).toEqual({
    title: 'Eat Breakfast to reach 2200 kcal',
    originId: 'meal:breakfast',
    originService: 'meal-service',
    repeat: 'daily',
    dueDate: '2026-09-03',
  });
  expect(reportedRecords()).toEqual([{ id: 'i1', published: true }]);
});

test('a tick intent completes the origin task it names, pinned to its occurrence', async () => {
  routeMealQueue(intent('i2', 'todos.complete', tickPayload));

  await deliverPendingTodos();

  expect(todoBody('/api/todos/origin/meal%3Abreakfast/complete')).toEqual({
    originService: 'meal-service',
    title: 'Eat Breakfast to reach 2200 kcal',
    occurrence: '2026-09-03',
  });
});

test('a 409 counts as delivered, because a create is idempotent by origin id', async () => {
  routeMealQueueThrough([intent('i3', 'todos.create', createPayload)], () =>
    Promise.reject(new ApiError(409, 'API 409 on /api/todos/origin')),
  );

  const result = await deliverPendingTodos();

  expect(result).toEqual({ delivered: 1, failed: 0 });
  expect(reportedRecords()).toEqual([{ id: 'i3', published: true }]);
});

test('a 403 closes the row with a reason instead of retrying it forever', async () => {
  routeMealQueueThrough([intent('i4', 'todos.create', createPayload)], () =>
    Promise.reject(new ApiError(403, 'API 403 on /api/todos/origin')),
  );

  const result = await deliverPendingTodos();

  expect(result).toEqual({ delivered: 1, failed: 0 });
  const [record] = reportedRecords();
  expect(record.id).toBe('i4');
  expect(record.published).toBe(true);
  // The exact terminal reason: the generic failure branch produces a string containing 403 too,
  // so a substring check would pass for a row that stays pending forever.
  expect(record.lastError).toBe('rejected by todos: 403 (revoked or never granted)');
});

test('a transient 500 leaves the row pending with its reason', async () => {
  routeMealQueueThrough([intent('i5', 'todos.create', createPayload)], () =>
    Promise.reject(new ApiError(500, 'API 500 on /api/todos/origin')),
  );

  const result = await deliverPendingTodos();

  expect(result).toEqual({ delivered: 0, failed: 1 });
  expect(reportedRecords()).toEqual([
    { id: 'i5', published: false, lastError: 'API 500 on /api/todos/origin' },
  ]);
});

test('one failing row does not stop the rows behind it', async () => {
  const rows = [
    intent('bad', 'todos.create', { title: 'no origin id' }),
    intent('good', 'todos.create', createPayload),
  ];
  routeMealQueueThrough(rows, (_path, init) =>
    JSON.parse(String(init?.body)).originId === 'meal:breakfast'
      ? Promise.resolve({})
      : Promise.reject(new ApiError(500, 'API 500 on /api/todos/origin')),
  );

  const result = await deliverPendingTodos();

  expect(result).toEqual({ delivered: 1, failed: 1 });
  expect(reportedRecords()).toEqual([
    { id: 'bad', published: false, lastError: 'create intent is missing title or originId' },
    { id: 'good', published: true },
  ]);
});

test('a tick with no originId is skipped with a reason, never guessed at', async () => {
  routeMealQueue(intent('i6', 'todos.complete', { title: 't', occurrence: '2026-09-03' }));

  const result = await deliverPendingTodos();

  // Nothing was sent: a tick with no task to name would tick the wrong one.
  expect(todoCalls()).toEqual([]);
  expect(result).toEqual({ delivered: 0, failed: 1 });
  expect(reportedRecords()[0].lastError).toContain('originId');
});

test('a rename intent re-titles the task it names, and carries no occurrence', async () => {
  routeMealQueue(intent('i10', 'todos.rename', renamePayload));

  const result = await deliverPendingTodos();

  expect(result).toEqual({ delivered: 1, failed: 0 });
  expect(todoCalls()).toEqual(['/api/todos/origin/meal%3Abreakfast/rename']);
  expect(todoBody('/api/todos/origin/meal%3Abreakfast/rename')).toEqual({
    title: 'Eat Breakfast to reach 2500 kcal',
    originService: 'meal-service',
  });
  expect(reportedRecords()).toEqual([{ id: 'i10', published: true }]);
});

test('a 409 on a rename is published, because the task is done and must stay as it is', async () => {
  routeMealQueueThrough([intent('i11', 'todos.rename', renamePayload)], () =>
    Promise.reject(new ApiError(409, 'API 409 on /api/todos/origin/meal%3Abreakfast/rename')),
  );

  const result = await deliverPendingTodos();

  // Retrying would spin on a finished task forever: done is a final answer.
  expect(result).toEqual({ delivered: 1, failed: 0 });
  expect(reportedRecords()).toEqual([{ id: 'i11', published: true }]);
});

test('a rename refused with 403 still closes the row as terminal', async () => {
  routeMealQueueThrough([intent('i12', 'todos.rename', renamePayload)], () =>
    Promise.reject(new ApiError(403, 'API 403 on /api/todos/origin/meal%3Abreakfast/rename')),
  );

  const result = await deliverPendingTodos();

  expect(result).toEqual({ delivered: 1, failed: 0 });
  const [record] = reportedRecords();
  expect(record.published).toBe(true);
  expect(record.lastError).toBe('rejected by todos: 403 (revoked or never granted)');
});

test('a bad rename row does not abort the intents behind it', async () => {
  routeMealQueue(
    intent('no-title', 'todos.rename', { originId: 'meal:breakfast' }),
    intent('bad-row', 'todos.rename', { title: 'x' }),
    intent('good', 'todos.rename', renamePayload),
  );

  const result = await deliverPendingTodos();

  expect(result).toEqual({ delivered: 1, failed: 2 });
  const records = reportedRecords();
  expect(records.map((record) => record.id)).toEqual(['no-title', 'bad-row', 'good']);
  expect(records[0].lastError).toContain('title');
  expect(records[1].lastError).toContain('originId');
  expect(records[2].published).toBe(true);
});

test('one batch is reported per producer, not one call per row', async () => {
  routeQueues(
    [
      MEAL_QUEUE,
      [intent('i7', 'todos.create', createPayload), intent('i8', 'todos.complete', tickPayload)],
    ],
    [MEDITATION_QUEUE, [intent('i13', 'todos.complete', meditationTickPayload)]],
  );

  await deliverPendingTodos();

  const reportCalls = mockCallService.mock.calls.filter(([, path]: [string, string]) =>
    path.endsWith('/published'),
  );
  expect(reportCalls).toHaveLength(2);
  expect(reportedRecords(MEAL_QUEUE)).toHaveLength(2);
  expect(reportedRecords(MEDITATION_QUEUE)).toEqual([{ id: 'i13', published: true }]);
});

test('both producers are drained on one kick, through the same send path', async () => {
  routeQueues(
    [MEAL_QUEUE, [intent('m1', 'todos.complete', tickPayload)]],
    [MEDITATION_QUEUE, [intent('s1', 'todos.complete', meditationTickPayload)]],
  );

  const result = await deliverPendingTodos();

  expect(queueReads()).toEqual(
    expect.arrayContaining([
      `${MEAL_API_URL}/api/meal-todo/pending`,
      `${MEDITATION_API_URL}/api/meditation-todo/pending`,
    ]),
  );
  expect(todoCalls()).toEqual(
    expect.arrayContaining([
      '/api/todos/origin/meal%3Abreakfast/complete',
      '/api/todos/origin/meditation%3Adaily/complete',
    ]),
  );
  expect(result).toEqual({ delivered: 2, failed: 0 });
});

test('a producer whose queue is empty reports nothing and sends nothing', async () => {
  routeQueues(
    [MEAL_QUEUE, []],
    [MEDITATION_QUEUE, [intent('s2', 'todos.complete', meditationTickPayload)]],
  );

  await deliverPendingTodos();

  expect(reportedRecords(MEAL_QUEUE)).toEqual([]);
  expect(reportedRecords(MEDITATION_QUEUE)).toEqual([{ id: 's2', published: true }]);
});

test('one producer failing does not stop the other from draining', async () => {
  mockCallService.mockImplementation((base: string, path: string) => {
    if (base === MEDITATION_API_URL && path.endsWith('/pending')) {
      return Promise.reject(new ApiError(503, 'API 503 on /api/meditation-todo/pending'));
    }
    if (base === MEAL_API_URL && path.endsWith('/pending')) {
      return Promise.resolve({ intents: [intent('m2', 'todos.complete', tickPayload)] });
    }
    return Promise.resolve({});
  });
  jest.spyOn(console, 'warn').mockImplementation(() => {});

  const result = await deliverPendingTodos();

  expect(result).toEqual({ delivered: 1, failed: 0 });
  expect(reportedRecords(MEDITATION_QUEUE)).toEqual([]);
  jest.restoreAllMocks();
});

test('every call goes through callService, which is what attaches the session token', async () => {
  // The mocked transport stands in for the real one, so this case puts the real one back and
  // watches the wire: the relay supplies no credential of its own, and the only bearer any
  // request carries is the session's.
  const { callService: realCallService } =
    jest.requireActual<typeof import('@/lib/client')>('@/lib/client');
  mockCallService.mockImplementation(realCallService);

  const fetchMock = jest.fn(async (url: string, _init?: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith(MEDITATION_QUEUE.pending)
        ? { intents: [] }
        : { intents: [intent('i9', 'todos.create', createPayload)] },
  }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  try {
    await deliverPendingTodos();
  } finally {
    globalThis.fetch = originalFetch;
  }

  expect(fetchMock).toHaveBeenCalled();
  for (const [, init] of fetchMock.mock.calls) {
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: `Bearer ${mockSessionToken}`,
    });
  }
  // A direct `fetch` in the relay would have no session at all; the transport seam
  // is the assertion that the user's own token is what each call carries.
  const bases = new Set(mockCallService.mock.calls.map(([base]: [string]) => base));
  expect([...bases].sort()).toEqual([MEAL_API_URL, MEDITATION_API_URL, TODO_API_URL].sort());
});

test("one producer's failed send does not abort the other producer's batch", async () => {
  mockCallService.mockImplementation((base: string, path: string) => {
    if (base === MEAL_API_URL && path === MEAL_QUEUE.pending) {
      return Promise.resolve({ intents: [intent('m3', 'todos.complete', tickPayload)] });
    }
    if (base === MEDITATION_API_URL && path === MEDITATION_QUEUE.pending) {
      return Promise.resolve({ intents: [intent('s3', 'todos.complete', meditationTickPayload)] });
    }
    if (base === TODO_API_URL && path.includes('meal%3Abreakfast')) {
      return Promise.reject(
        new ApiError(500, 'API 500 on /api/todos/origin/meal%3Abreakfast/complete'),
      );
    }
    return Promise.resolve({ updated: 1 });
  });

  const result = await deliverPendingTodos();

  // The meal row keeps its place in the queue with the reason; the meditation batch behind it
  // is sent and reported as though the failure had not happened.
  expect(result).toEqual({ delivered: 1, failed: 1 });
  expect(reportedRecords(MEAL_QUEUE)).toEqual([
    {
      id: 'm3',
      published: false,
      lastError: 'API 500 on /api/todos/origin/meal%3Abreakfast/complete',
    },
  ]);
  expect(reportedRecords(MEDITATION_QUEUE)).toEqual([{ id: 's3', published: true }]);
});

test('kickPendingTodos drains every producer and never throws into the page action', async () => {
  routeQueues(
    [MEAL_QUEUE, [intent('k1', 'todos.complete', tickPayload)]],
    [MEDITATION_QUEUE, [intent('k2', 'todos.complete', meditationTickPayload)]],
  );

  expect(() => kickPendingTodos()).not.toThrow();
  await settleDrain();

  expect(queueReads()).toEqual(
    expect.arrayContaining([
      `${MEAL_API_URL}/api/meal-todo/pending`,
      `${MEDITATION_API_URL}/api/meditation-todo/pending`,
    ]),
  );
  expect(reportedRecords(MEAL_QUEUE)).toEqual([{ id: 'k1', published: true }]);
  expect(reportedRecords(MEDITATION_QUEUE)).toEqual([{ id: 'k2', published: true }]);
});

test('a kick inside a request scope schedules the drain with after(), not beside it', async () => {
  routeMealQueue(intent('a1', 'todos.complete', tickPayload));
  const scheduled = scheduledByAfter();

  kickPendingTodos();

  expect(mockAfter).toHaveBeenCalledTimes(1);
  expect(scheduled).toHaveLength(1);
  // Nothing has been sent yet: the drain waits for the response, which is how a
  // redirect thrown afterwards can no longer cut it short.
  expect(queueReads()).toEqual([]);

  await scheduled[0]();

  expect(reportedRecords()).toEqual([{ id: 'a1', published: true }]);
});

test('a kick outside a request scope still drains, when after() refuses to schedule', async () => {
  routeMealQueue(intent('a2', 'todos.complete', tickPayload));

  expect(() => kickPendingTodos()).not.toThrow();
  await settleDrain();

  // The `after()` call was tried and threw; the fallback is what delivered the row.
  expect(mockAfter).toHaveBeenCalledTimes(1);
  expect(reportedRecords()).toEqual([{ id: 'a2', published: true }]);
});

test('a drain that fails inside after() is warned, never rethrown', async () => {
  const scheduled = scheduledByAfter();
  routeMealQueueThrough([intent('e1', 'todos.complete', tickPayload)], () =>
    Promise.reject(unprintableRejection()),
  );
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

  kickPendingTodos();
  await expect(scheduled[0]()).resolves.toBeUndefined();

  expect(String(warn.mock.calls[0][0])).toBe(
    'todo outbox relay: drain failed: this message cannot be read',
  );
  jest.restoreAllMocks();
});

test('kickPendingTodos is quiet when no producer can be read', async () => {
  mockCallService.mockRejectedValue(new ApiError(503, 'API 503 on /api/meal-todo/pending'));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

  expect(() => kickPendingTodos()).not.toThrow();
  await settleDrain();

  // The page action already succeeded, so two warn lines are the whole record of the miss.
  expect(warn).toHaveBeenCalledTimes(2);
  jest.restoreAllMocks();
});

test('empty queues report nothing at all, beyond the two reads', async () => {
  routeQueues([MEAL_QUEUE, []], [MEDITATION_QUEUE, []]);

  const result = await deliverPendingTodos();

  expect(result).toEqual({ delivered: 0, failed: 0 });
  expect(todoCalls()).toEqual([]);
  expect(mockCallService).toHaveBeenCalledTimes(2);
});

test('an unreadable queue is a quiet empty result plus one warn line, never a throw', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockCallService.mockRejectedValue(new ApiError(503, 'API 503 on /api/meal-todo/pending'));

  await expect(deliverPendingTodos()).resolves.toEqual({ delivered: 0, failed: 0 });

  expect(warn).toHaveBeenCalledTimes(2);
  expect(String(warn.mock.calls[0][0])).toContain('meal-service');
  jest.restoreAllMocks();
});
