import { jest } from '@jest/globals';
import { HttpException, HttpStatus } from '@nestjs/common';
import {
  PHOTO_ESTIMATES_PER_WINDOW,
  PHOTO_QUOTA_EXCEEDED_MESSAGE,
  PHOTO_QUOTA_WINDOW_MS,
  PhotoQuota,
} from '../src/photo/photo-quota.js';

/**
 * The per-owner cost cap in front of the billable photo estimate
 * (`src/photo/photo-quota.ts`), driven straight through `PhotoQuota` — no HTTP, no
 * Gemini, no Redis.
 *
 * The claims proved here are the ones the cap stands on:
 *
 * - the ceiling is a **ceiling**: the estimate numbered `max + 1` inside one window
 *   is refused with 429 and the plain message, which is the whole point — a quota
 *   that admits the call past its limit bills exactly the request it exists to stop;
 * - the budget is **per owner**: one exhausted owner never spends another's;
 * - a window **retires itself**: the hour after the cap was reached starts empty,
 *   without any reset step;
 * - a counter that **cannot count** fails open, so the cap never becomes the thing
 *   that takes the estimate down.
 */

/** One owner's identity in the key namespace. */
const OWNER = 'owner-under-test';

/** Another owner, sharing nothing but the service name. */
const OTHER_OWNER = 'owner-across-the-hall';

/** A fixed instant, so the window index is a constant rather than the wall clock. */
const NOON = new Date('2026-03-01T12:00:00.000Z');

describe('PhotoQuota', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOON);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('admits the ceiling of estimates and refuses the one past it', async () => {
    const quota = new PhotoQuota();

    for (let estimate = 1; estimate <= PHOTO_ESTIMATES_PER_WINDOW; estimate += 1) {
      await expect(quota.admit(OWNER)).resolves.toBeUndefined();
    }

    const refusal = await refusalFrom(quota, OWNER);
    expect(refusal.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(refusal.message).toBe(PHOTO_QUOTA_EXCEEDED_MESSAGE);
  });

  it('counts each owner separately', async () => {
    const quota = new PhotoQuota();
    await exhaust(quota, OWNER);

    await expect(quota.admit(OTHER_OWNER)).resolves.toBeUndefined();
  });

  it('starts a fresh budget once the window has passed', async () => {
    const quota = new PhotoQuota();
    await exhaust(quota, OWNER);
    expect((await refusalFrom(quota, OWNER)).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);

    jest.setSystemTime(new Date(NOON.getTime() + PHOTO_QUOTA_WINDOW_MS));

    await expect(quota.admit(OWNER)).resolves.toBeUndefined();
  });

  it('admits the estimate when the counter cannot count', async () => {
    const quota = new PhotoQuota({
      service: 'meal-service',
      scope: 'photo-estimate',
      windowMs: PHOTO_QUOTA_WINDOW_MS,
      max: 1,
      client: {
        incr: async () => {
          throw new Error('READONLY replica');
        },
        pExpire: async () => 1,
      },
    });

    await expect(quota.admit(OWNER)).resolves.toBeUndefined();
  });
});

/** Spend every estimate this owner has, so the next call is over the ceiling. */
async function exhaust(quota: PhotoQuota, owner: string): Promise<void> {
  for (let estimate = 1; estimate <= PHOTO_ESTIMATES_PER_WINDOW; estimate += 1) {
    await quota.admit(owner);
  }
}

/**
 * The refusal `admit` throws, or a failure that says the cap let the call through —
 * the assertion the suite exists for reads better than a bare `rejects.toThrow`.
 */
async function refusalFrom(quota: PhotoQuota, owner: string): Promise<HttpException> {
  try {
    await quota.admit(owner);
  } catch (error) {
    if (error instanceof HttpException) return error;
    throw error;
  }
  throw new Error('the quota admitted an estimate past its ceiling');
}
