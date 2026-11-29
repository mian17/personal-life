import {
  AUTH_RATE_LIMIT,
  InProcessRateLimiter,
  RedisRateLimiter,
  SHARED_SUBJECT,
  bucketChargeFor,
  createRateLimiter,
  type RateLimitRedisClient,
  type RateLimitRule,
} from '@/lib/auth/rate-limit';

/**
 * The limiter's contract, from both ends. `bucketChargeFor` decides *what* a
 * request costs; the two backends decide whether the bucket is spent. The case
 * that matters is the last one in each block: request `limit + 1` must be
 * `blocked`, or the limiter is decoration.
 */

/** Three requests per minute, so one test can exhaust a window. */
const threePerMinute: RateLimitRule = { scope: 'write', limit: 3, windowMs: 60_000 };

/** Spends a bucket `times` over, returning the verdicts in order. */
async function spendTimes(
  limiter: { spend(key: string, rule: RateLimitRule): Promise<'allowed' | 'blocked'> },
  key: string,
  times: number,
): Promise<Array<'allowed' | 'blocked'>> {
  const verdicts: Array<'allowed' | 'blocked'> = [];
  for (let i = 0; i < times; i += 1) verdicts.push(await limiter.spend(key, threePerMinute));
  return verdicts;
}

describe('bucketChargeFor', () => {
  it('charges the unauthenticated login surface to the strict bucket', () => {
    expect(
      bucketChargeFor({ pathname: '/auth/callback', method: 'GET', validSessionId: undefined }),
    ).toEqual({ key: `app:rl:auth:${SHARED_SUBJECT}`, rule: AUTH_RATE_LIMIT });
  });

  it('charges a write to the session that proved it', () => {
    expect(
      bucketChargeFor({ pathname: '/meals', method: 'POST', validSessionId: 'sess-1' }),
    ).toEqual({ key: 'app:rl:write:sess-1', rule: expect.objectContaining({ scope: 'write' }) });
  });

  it('never lets two sessions share a write bucket', () => {
    const first = bucketChargeFor({ pathname: '/meals', method: 'POST', validSessionId: 'a' });
    const second = bucketChargeFor({ pathname: '/meals', method: 'POST', validSessionId: 'b' });
    expect(first?.key).not.toBe(second?.key);
  });

  it('leaves reads uncharged (the limiter is for work, not page views)', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(bucketChargeFor({ pathname: '/meals', method, validSessionId: 'sess-1' })).toBe(
        undefined,
      );
    }
  });
});

describe('RedisRateLimiter', () => {
  /** A counter that behaves like `INCR`: one monotonic number per key. */
  function fakeCounter(): RateLimitRedisClient & { incr: jest.Mock; expire: jest.Mock } {
    const counts = new Map<string, number>();
    return {
      incr: jest.fn(async (key: string) => {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      }),
      expire: jest.fn(async () => 1),
    };
  }

  it('blocks request limit + 1', async () => {
    const verdicts = await spendTimes(new RedisRateLimiter(fakeCounter()), 'probe', 4);
    expect(verdicts).toEqual(['allowed', 'allowed', 'allowed', 'blocked']);
  });

  it('sets the window on the first request only, so it can lapse', async () => {
    const counter = fakeCounter();
    await spendTimes(new RedisRateLimiter(counter), 'probe', 2);
    expect(counter.expire).toHaveBeenCalledTimes(1);
    expect(counter.expire).toHaveBeenCalledWith('probe', 60);
  });

  it('allows the request when the counter is unreachable (fail open)', async () => {
    const unreachable: RateLimitRedisClient = {
      incr: jest.fn(async () => {
        throw new Error('redis down');
      }),
      expire: jest.fn(async () => 1),
    };
    const verdicts = await spendTimes(new RedisRateLimiter(unreachable), 'probe', 4);
    expect(verdicts).toEqual(['allowed', 'allowed', 'allowed', 'allowed']);
  });
});

describe('InProcessRateLimiter', () => {
  it('blocks request limit + 1', async () => {
    const verdicts = await spendTimes(new InProcessRateLimiter(), 'probe', 4);
    expect(verdicts).toEqual(['allowed', 'allowed', 'allowed', 'blocked']);
  });

  it('reopens the window once it lapses', async () => {
    let nowMs = 1_000;
    const limiter = new InProcessRateLimiter(() => nowMs);
    expect(await spendTimes(limiter, 'probe', 4)).toContain('blocked');

    nowMs += threePerMinute.windowMs;
    expect(await limiter.spend('probe', threePerMinute)).toBe('allowed');
  });

  it('is the backend a deployment without REDIS_URL gets', () => {
    expect(createRateLimiter({})).toBeInstanceOf(InProcessRateLimiter);
  });
});
