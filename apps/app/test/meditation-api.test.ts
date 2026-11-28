jest.mock('@/lib/client', () => ({ callService: jest.fn() }));
// Neither function under test resolves a day, but the module does import `@/lib/today` for its
// settings write, and that would drag `next/headers` into a node test.
jest.mock('@/lib/today', () => ({ getToday: jest.fn() }));

import { callService } from '@/lib/client';
import {
  getMeditationTodos,
  setMeditationTodos,
  type MeditationTodoState,
} from '@/lib/meditation-api';
import { getMealTodos, setMealTodos } from '@/lib/meal-api';

/**
 * The todo-integration pair on each service client, exercised against the real module: every
 * other suite mocks it, so without this file nothing would notice the wire contract moving
 * under them. The day is the caller's and rides the query string (the service never reads its
 * own clock), the flag rides the body, and both directions go through the BFF transport rather
 * than a `fetch` of their own.
 *
 * `meal-api` carries the same pair for the meal integration, and is held to the same contract
 * in this file so the two cannot drift apart.
 */

const DAY = '2026-03-05';

const MEDITATION_API_URL = process.env.MEDITATION_API_URL ?? 'http://127.0.0.1:3109';
const MEAL_API_URL = process.env.MEAL_API_URL ?? 'http://127.0.0.1:3106';

const mockCallService = callService as unknown as jest.Mock;

/** What the transport answers; the module under test never reshapes it. */
function transportReturns(value: unknown): void {
  mockCallService.mockResolvedValueOnce(value);
}

/** The one call the last exercised function made: its base, its path, and how it asked. */
function lastCall(): [string, string, RequestInit | undefined] {
  return mockCallService.mock.calls[0] as [string, string, RequestInit | undefined];
}

/** The verb the transport would use — `fetch` reads no method as a GET. */
function methodOf(init: RequestInit | undefined): string {
  return init?.method ?? 'GET';
}

/** A stored state with its consent row, so the read is proven to pass the whole answer along. */
const STORED: MeditationTodoState = {
  enabled: true,
  consent: {
    disclosure: 'Meditation adds a task to your todo list each day.',
    disclosureHash: 'a'.repeat(64),
    matchesCurrentWording: true,
  },
};

beforeEach(() => {
  mockCallService.mockReset();
});

describe('getMeditationTodos', () => {
  it('reads the flag with a GET on the todo route', async () => {
    transportReturns(STORED);

    await getMeditationTodos();

    const [base, path, init] = lastCall();
    expect(base).toBe(MEDITATION_API_URL);
    expect(path).toBe('/api/meditation-todo');
    expect(methodOf(init)).toBe('GET');
  });

  it('returns the state and consent row the service sent', async () => {
    transportReturns(STORED);

    await expect(getMeditationTodos()).resolves.toEqual(STORED);
  });
});

describe('setMeditationTodos', () => {
  it('turns the integration on for the day the caller resolved', async () => {
    transportReturns({ enabled: true });

    await expect(setMeditationTodos(true, DAY)).resolves.toEqual({ enabled: true });

    const [base, path, init] = lastCall();
    expect(base).toBe(MEDITATION_API_URL);
    expect(path).toBe(`/api/meditation-todo?date=${DAY}`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ enabled: true });
  });

  it('turns it off through the same route and day, with the flag false in the body', async () => {
    transportReturns({ enabled: false });

    await expect(setMeditationTodos(false, DAY)).resolves.toEqual({ enabled: false });

    const [, path, init] = lastCall();
    expect(path).toBe(`/api/meditation-todo?date=${DAY}`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ enabled: false });
  });
});

describe('the meal pair, held to the same contract', () => {
  it('reads the flag with a GET on the meal service', async () => {
    transportReturns({ enabled: false });

    await expect(getMealTodos()).resolves.toEqual({ enabled: false });

    const [base, path, init] = lastCall();
    expect(base).toBe(MEAL_API_URL);
    expect(path).toBe('/api/meal-todo');
    expect(methodOf(init)).toBe('GET');
  });

  it('posts the day on the query string and the flag in the body', async () => {
    transportReturns({ enabled: true });

    await expect(setMealTodos(true, DAY)).resolves.toEqual({ enabled: true });

    const [, path, init] = lastCall();
    expect(path).toBe(`/api/meal-todo?date=${DAY}`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ enabled: true });
  });
});
