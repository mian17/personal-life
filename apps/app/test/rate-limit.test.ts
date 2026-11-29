import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AUTH_RATE_LIMIT,
  InProcessRateLimiter,
  LOCAL_SUBJECT,
  RedisRateLimiter,
  WRITE_RATE_LIMIT,
  allowsSharedBucket,
  bucketChargeFor,
  clientAddressFrom,
  createRateLimiter,
  type BucketDecision,
  type LimiterRequest,
  type RateLimitRedisClient,
  type RateLimitRule,
} from '@/lib/auth/rate-limit';

/**
 * The limiter's contract, from three ends. `bucketChargeFor` decides what a request
 * costs and who pays it; the two backends decide whether the bucket is spent; the
 * last block reads `compose.yaml`, because the defect was a shipped default — one
 * bucket for every anonymous `/auth/*` caller — so per-caller keying has to hold in
 * the stack this repo deploys, not only when a test hands it an address.
 *
 * The case that matters in each backend's block: request `limit + 1` must be
 * `blocked`, or the limiter is decoration.
 */

/** Three requests per minute, so one test can exhaust a window. */
const threePerMinute: RateLimitRule = { scope: 'write', limit: 3, windowMs: 60_000 };

/** A login start: `/auth/*` is the one surface an anonymous caller can aim at. */
function loginFrom(overrides: Partial<LimiterRequest> = {}): LimiterRequest {
  return {
    pathname: '/auth/login',
    method: 'GET',
    validSessionId: undefined,
    clientAddress: undefined,
    localStack: false,
    ...overrides,
  };
}

/** A write from the browser, proved by its session and carrying no address. */
const sessionWrite: LimiterRequest = {
  pathname: '/meals',
  method: 'POST',
  validSessionId: 'sess-1',
  clientAddress: undefined,
  localStack: false,
};

/** The bucket `proxy.ts` charges for a login start reporting `forwardedFor`. */
function loginBucket(forwardedFor: string): BucketDecision {
  return bucketChargeFor(loginFrom({ clientAddress: clientAddressFrom(forwardedFor) }));
}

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
    expect(loginBucket('203.0.113.7')).toEqual({
      kind: 'spend',
      key: 'app:rl:auth:203.0.113.7',
      rule: AUTH_RATE_LIMIT,
    });
  });

  it('never puts two anonymous callers in one bucket', () => {
    expect(loginBucket('203.0.113.7')).not.toEqual(loginBucket('198.51.100.9'));
  });

  it('charges a write to the session that proved it', () => {
    expect(bucketChargeFor(sessionWrite)).toEqual({
      kind: 'spend',
      key: 'app:rl:write:sess-1',
      rule: WRITE_RATE_LIMIT,
    });
  });

  it('never lets two sessions share a write bucket', () => {
    const other = bucketChargeFor({ ...sessionWrite, validSessionId: 'sess-2' });
    expect(other).not.toEqual(bucketChargeFor(sessionWrite));
  });

  it('shares a bucket only on a local run, where there is no other caller to share with', () => {
    expect(bucketChargeFor(loginFrom({ localStack: true }))).toEqual({
      kind: 'spend',
      key: `app:rl:auth:${LOCAL_SUBJECT}`,
      rule: AUTH_RATE_LIMIT,
    });
  });

  it('refuses a request a deployment cannot attribute instead of sharing one bucket', () => {
    expect(bucketChargeFor(loginFrom())).toEqual({ kind: 'refuse' });
  });

  it('leaves reads uncharged (the limiter is for work, not page views)', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(bucketChargeFor({ ...sessionWrite, pathname: '/meals', method })).toEqual({
        kind: 'pass',
      });
    }
  });
});

describe('clientAddressFrom', () => {
  it('reads the first hop the request reports', () => {
    expect(clientAddressFrom('203.0.113.7, 10.0.0.1')).toBe('203.0.113.7');
  });

  it('answers nothing for a missing or empty header, which is the only refuse path', () => {
    expect(clientAddressFrom(null)).toBe(undefined);
    expect(clientAddressFrom('')).toBe(undefined);
  });
});

describe('allowsSharedBucket', () => {
  it('is on for a local run, including the dev stack production build', () => {
    expect(allowsSharedBucket({ NODE_ENV: 'development' })).toBe(true);
    expect(allowsSharedBucket({ NODE_ENV: 'test' })).toBe(true);
    expect(allowsSharedBucket({ NODE_ENV: 'production', APP_DEV_SKIP_ACCESS_GATE: '1' })).toBe(
      true,
    );
  });

  it('is off in a deployment, which refuses what it cannot attribute', () => {
    expect(allowsSharedBucket({ NODE_ENV: 'production' })).toBe(false);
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

/**
 * The shipped stack has to be per-caller on its own, so read `compose.yaml` instead
 * of restating it. Three facts make the shared bucket unreachable there: the app is
 * published on host loopback (the proxy is the only way in, and the only reporter of
 * the caller), the dev-stack flag never appears (a deployment never counts as a local
 * run), and `TRUST_PROXY` keeps its empty default — keying per caller must not wait
 * for a flag. With the old subject rule these two callers both spent
 * `app:rl:auth:shared`.
 */
describe('the stack this repo ships', () => {
  const compose = readCompose();

  it('publishes the app on host loopback, so the proxy is the only way in', () => {
    expect(appService(compose)).toContain("- '127.0.0.1:3002:3002'");
  });

  it('never sets the dev-stack flag, so the shared bucket cannot be reached', () => {
    expect(compose).not.toContain('APP_DEV_SKIP_ACCESS_GATE');
  });

  it('keys two anonymous callers apart with TRUST_PROXY at its shipped, empty default', () => {
    expect(shippedTrustProxyDefault(compose)).toBe('');
    expect(loginBucket('203.0.113.7')).toEqual({
      kind: 'spend',
      key: 'app:rl:auth:203.0.113.7',
      rule: AUTH_RATE_LIMIT,
    });
    expect(loginBucket('198.51.100.9')).toEqual({
      kind: 'spend',
      key: 'app:rl:auth:198.51.100.9',
      rule: AUTH_RATE_LIMIT,
    });
  });
});

/** `compose.yaml` as the deployment contract, not a copy of it. */
function readCompose(): string {
  return readFileSync(join(__dirname, '../../../compose.yaml'), 'utf8');
}

/** The `app:` service block, from its header through to the next service header. */
function appService(compose: string): string {
  const header = '\n  app:\n';
  const start = compose.indexOf(header);
  if (start < 0) throw new Error('compose.yaml declares no `app` service');

  const block = compose.slice(start + 1);
  const bodyStart = header.length - 1;
  const nextService = /\n {2}[a-z][a-z-]*:\n/.exec(block.slice(bodyStart));
  if (!nextService) return block;
  return block.slice(0, bodyStart + nextService.index);
}

/** The app service's shipped default for `TRUST_PROXY` — empty unless a deploy sets one. */
function shippedTrustProxyDefault(compose: string): string {
  const forwarded = /TRUST_PROXY: \$\{TRUST_PROXY:-([^}]*)\}/.exec(appService(compose));
  if (!forwarded) throw new Error('the app service no longer forwards TRUST_PROXY');
  return forwarded[1];
}
