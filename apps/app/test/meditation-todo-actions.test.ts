jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/navigation', () => ({ unstable_rethrow: jest.fn() }));
jest.mock('@/lib/today', () => ({ getToday: jest.fn() }));
jest.mock('@/lib/meditation-api', () => ({ setMeditationTodos: jest.fn() }));
jest.mock('@/lib/outbox-relay', () => ({ kickPendingTodos: jest.fn() }));

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { setMeditationTodos } from '@/lib/meditation-api';
import { kickPendingTodos } from '@/lib/outbox-relay';
import { getToday } from '@/lib/today';
import { setMeditationTodosAction } from '@/app/meditation-todo-actions';

/**
 * The meditation switch's write seam (`SPEC-meditation-todos` §8.1): the flag and the client's
 * day reach the service, the five effects of the write land in order, and a refusal comes back as
 * a message the row can render.
 *
 * The day is the client's (`getToday()`), which is the whole reason the action resolves it rather
 * than letting the service read its own clock. The kick matters only when turning on — enabling
 * seeds the day's create, so the drain is what turns it into a task, while turning off owes
 * nothing — and both screens are revalidated, because the switch lives on one and its effect
 * appears on the other.
 */

const setTodosMock = setMeditationTodos as jest.Mock;
const todayMock = getToday as jest.Mock;
const kickMock = kickPendingTodos as jest.Mock;
const revalidateMock = revalidatePath as jest.Mock;
const rethrowMock = unstable_rethrow as jest.Mock;

const CLIENT_DAY = '2026-11-28';

beforeEach(() => {
  jest.clearAllMocks();
  // Cleared, not just counted: one case below gives the rethrow a throwing implementation, and
  // every other case needs the guard to behave like Next's pass-through for a plain error.
  rethrowMock.mockReset();
  todayMock.mockResolvedValue(CLIENT_DAY);
  setTodosMock.mockResolvedValue({ enabled: true });
});

describe('turning the daily task on', () => {
  it("writes the flag with the client's own day", async () => {
    await setMeditationTodosAction(true);

    expect(setTodosMock).toHaveBeenCalledWith(true, CLIENT_DAY);
  });

  it('kicks the drain once, so the create it seeds becomes a task', async () => {
    await setMeditationTodosAction(true);

    expect(kickMock).toHaveBeenCalledTimes(1);
  });

  it('revalidates the switch screen and the todo screen', async () => {
    await expect(setMeditationTodosAction(true)).resolves.toEqual({ ok: true });

    expect(revalidateMock).toHaveBeenCalledWith('/meditation/settings');
    expect(revalidateMock).toHaveBeenCalledWith('/todos');
  });
});

describe('turning the daily task off', () => {
  it('writes the flag with the client day and kicks nothing, because nothing is owed', async () => {
    await setMeditationTodosAction(false);

    expect(setTodosMock).toHaveBeenCalledWith(false, CLIENT_DAY);
    expect(kickMock).not.toHaveBeenCalled();
  });

  it('still revalidates both screens, since the task it leaves behind must stop being seeded', async () => {
    await setMeditationTodosAction(false);

    expect(revalidateMock).toHaveBeenCalledWith('/meditation/settings');
    expect(revalidateMock).toHaveBeenCalledWith('/todos');
  });
});

describe('a refused write', () => {
  it('answers the message the row renders, and changes nothing else', async () => {
    setTodosMock.mockRejectedValue(new Error('meditation-service is down'));

    await expect(setMeditationTodosAction(true)).resolves.toEqual({
      ok: false,
      message: "Couldn't turn on your daily task. Try again.",
    });

    expect(kickMock).not.toHaveBeenCalled();
    expect(revalidateMock).not.toHaveBeenCalled();
  });

  it('says off could not be turned off, in its own words', async () => {
    setTodosMock.mockRejectedValue(new Error('meditation-service is down'));

    await expect(setMeditationTodosAction(false)).resolves.toEqual({
      ok: false,
      message: "Couldn't turn off your daily task. Try again.",
    });
  });

  it("lets Next's own control-flow errors through instead of reporting them as a refusal", async () => {
    const redirecting = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;/x' });
    setTodosMock.mockRejectedValue(redirecting);
    rethrowMock.mockImplementation((error: unknown) => {
      throw error;
    });

    await expect(setMeditationTodosAction(true)).rejects.toBe(redirecting);

    expect(rethrowMock).toHaveBeenCalledWith(redirecting);
  });
});
