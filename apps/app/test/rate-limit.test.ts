import {
  AUTH_RATE_LIMIT,
  InProcessRateLimiter,
  RedisRateLimiter,
  SHARED_SUBJECT,
  WRITE_RATE_LIMIT,
  bucketChargeFor,
  clientAddressFrom,
  createRateLimiter,
  type RateLimitRedisClient,
  type RateLimitRule,
} from '@/lib/auth/rate-limit';

/**
 * The limiter's contract, from both ends. `bucketChargeFor` decides *what* a
 * request costs; the two backends decide whether the bucket is spent. The case
 * that matters is in each backend's block: request `limit + 1` must be
 * `blocked`, or the limiter is decoration.
 */

/** Three requests per minute, so one test can exhaust a window. */
const threePerMinute: RateLimitRule = { scope: 'write', limit: 3, windowMs: 60_000 };

/** A write from the browser, proved by its session and no address. */
const sessionWrite = {
  pathname: '/meals',
  method: 'POST',
  validSessionId: 'sess-1',
  clientAddress: undefined as string | undefined,
};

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
      bucketChargeFor({
        pathname: '/auth/callback',
        method: 'GET',
        validSessionId: undefined,
        clientAddress: undefined,
      }),
    ).toEqual({ key: `app:rl:auth:${SHARED_SUBJECT}`, rule: AUTH_RATE_LIMIT });
  });

  it('charges a write to the session that proved it', () => {
    expect(bucketChargeFor(sessionWrite)).toEqual({
      key: 'app:rl:write:sess-1',
      rule: WRITE_RATE_LIMIT,
    });
  });

  it('never lets two sessions share a write bucket', () => {
    const other = bucketChargeFor({ ...sessionWrite, validSessionId: 'sess-2' });
    expect(other?.key).not.toBe(bucketChargeFor(sessionWrite)?.key);
  });

  it('keys unauthenticated traffic on the address only when a proxy supplied one', () => {
    expect(
      bucketChargeFor({
        pathname: '/auth/login',
        method: 'GET',
        validSessionId: undefined,
        clientAddress: '203.0.113.7',
      })?.key,
    ).toBe('app:rl:auth:203.0.113.7');
  });

  it('leaves reads uncharged (the limiter is for work, not page views)', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(bucketChargeFor({ ...sessionWrite, pathname: '/meals', method })).toBe(undefined);
    }
  });
});

describe('clientAddressFrom', () => {
  it('reads the first hop when a trusted proxy set the header', () => {
    expect(clientAddressFrom('203.0.113.7, 10.0.0.1', true)).toBe('203.0.113.7');
  });

  it('ignores the header without the trusted-proxy flag, so it cannot be rotated for a fresh bucket', () => {
    expect(clientAddressFrom('203.0.113.7', false)).toBe(undefined);
  });

  it('answers nothing when the header is missing or empty', () => {
    expect(clientAddressFrom(null, true)).toBe(undefined);
    expect(clientAddressFrom('', true)).toBe(undefined);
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
