jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@/lib/meditation-api', () => ({ recordSitting: jest.fn() }));
jest.mock('@/lib/today', () => ({ getToday: jest.fn() }));
jest.mock('@/lib/outbox-relay', () => ({ kickPendingTodos: jest.fn() }));

import { recordSitting } from '@/lib/meditation-api';
import { kickPendingTodos } from '@/lib/outbox-relay';
import { getToday } from '@/lib/today';
import { recordFinishedSitting } from '@/app/meditation/actions';

/**
 * The recorded-sitting debug line and the drain it kicks, at the server-action seam.
 *
 * The debug line is the only place the minutes that landed are visible before the log screen
 * exists, so it has to print outside production — and a production run has to keep the sitter's
 * activity out of the log. The kick is the other half of the same seam: the sitting may have
 * reached the day's goal, so the action asks the relay to deliver what the producer now owes —
 * after the save, never instead of it.
 *
 * `@/lib/outbox-relay` is mocked so this suite asserts the kick rather than performing a real
 * drain against a service that is not there.
 */

const env = process.env as Record<string, string | undefined>;

const recordMock = recordSitting as jest.Mock;
const todayMock = getToday as jest.Mock;
const kickMock = kickPendingTodos as jest.Mock;

/** A sitting of nine minutes that ran most of its planned ten. */
const REPORT = { startedAt: '2026-11-28T09:00:00.000Z', plannedMinutes: 10, elapsedSeconds: 540 };

const originalNodeEnv = env.NODE_ENV;

beforeEach(() => {
  jest.clearAllMocks();
  env.NODE_ENV = originalNodeEnv;
  todayMock.mockResolvedValue('2026-11-28');
  recordMock.mockResolvedValue({});
  jest.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  env.NODE_ENV = originalNodeEnv;
  jest.restoreAllMocks();
});

describe('announceRecordedSitting', () => {
  it('prints the day, the minutes that landed and the ending outside production', async () => {
    await recordFinishedSitting(REPORT);

    expect(console.debug).toHaveBeenCalledWith(
      'meditation: recorded 9 minutes (finished) for 2026-11-28',
    );
  });

  it('prints nothing in production, and still records the sitting', async () => {
    env.NODE_ENV = 'production';

    await recordFinishedSitting(REPORT);

    expect(console.debug).not.toHaveBeenCalled();
    expect(recordMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'finished' }));
  });
});

describe('the drain a recorded sitting kicks', () => {
  it('kicks it once, after the sitting has been saved', async () => {
    await recordFinishedSitting(REPORT);

    expect(kickMock).toHaveBeenCalledTimes(1);
    // The order is the finding: a drain that ran before the save would look for the intent the
    // save is what enqueues, and deliver nothing.
    expect(recordMock.mock.invocationCallOrder[0]).toBeLessThan(
      kickMock.mock.invocationCallOrder[0],
    );
  });

  it('does not kick it when the save rejects, because nothing was owed', async () => {
    recordMock.mockRejectedValue(new Error('meditation-service is down'));

    await expect(recordFinishedSitting(REPORT)).rejects.toThrow('meditation-service is down');

    expect(kickMock).not.toHaveBeenCalled();
  });
});
