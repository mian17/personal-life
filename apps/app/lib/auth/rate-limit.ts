import 'server-only';
import { createBoundedRedisClient } from './redis-store';

/**
 * The BFF's rate limiter, spent once per request by `proxy.ts` — the one place
 * every route passes through, so page requests, server actions and route
 * handlers share the same choke point.
 *
 * Two buckets, because they defend different things:
 *
 *  - `auth` — `/auth/*` is the only surface reachable without a session
 *    (`gate.ts` makes it public), so login starts and callbacks are the flood an
 *    anonymous client can actually aim at the BFF.
 *  - `write` — every request that is not a read. These carry the expensive work:
 *    8 MB server-action bodies, and the meal photo estimate, the one path that
 *    spends inference. A signed-in client gets a generous budget, not an
 *    unlimited one.
 *
 * A bucket is a fixed window: `INCR` one counter per bucket per subject and set
 * its `EXPIRE` on the first hit, so the window is the counter's own TTL and no
 * sweep ever runs. Any error from the counter allows the request — see
 * `RedisRateLimiter.spend`.
 */

export type RateLimitScope = 'auth' | 'write';

/** One bucket: `limit` requests per `windowMs`, counted per subject. */
export interface RateLimitRule {
  scope: RateLimitScope;
  limit: number;
  windowMs: number;
}

/**
 * A human login is one start plus one callback, so twenty a minute leaves room
 * for a retry against a dead IdP while a flood of thousands is cut to twenty.
 */
export const AUTH_RATE_LIMIT: RateLimitRule = { scope: 'auth', limit: 20, windowMs: 60_000 };

/** Writes stay generous: a client retrying a batch is normal, a loop is not. */
export const WRITE_RATE_LIMIT: RateLimitRule = { scope: 'write', limit: 120, windowMs: 60_000 };

/** The subject of every request the proxy cannot attribute to a proved session. */
export const SHARED_SUBJECT = 'shared';

/** The request as the limiter sees it: what it asks for, and who has proved to be asking. */
export interface LimiterRequest {
  pathname: string;
  method: string;
  /** The id of the session the request proved — never a cookie value the store rejected. */
  validSessionId: string | undefined;
  /** The client address, filled only when a trusted proxy supplied it (`clientAddressFrom`). */
  clientAddress: string | undefined;
}

/** The bucket a request spends: the counter it increments and the rule that bounds it. */
export interface BucketCharge {
  key: string;
  rule: RateLimitRule;
}

/** The bucket one request spends. A read spends none, so it answers `undefined`. */
export function bucketChargeFor(request: LimiterRequest): BucketCharge | undefined {
  if (isLoginPath(request.pathname)) return bucketCharge(AUTH_RATE_LIMIT, request);
  if (isWriteMethod(request.method)) return bucketCharge(WRITE_RATE_LIMIT, request);
  return undefined;
}

/**
 * The address a bucket may be keyed on: the first hop of `x-forwarded-for`, and
 * only when a trusted proxy is the one setting that header (`TRUST_PROXY`).
 * Otherwise the value is the caller's own claim, which would be a fresh bucket
 * per request — so this answers `undefined` and that traffic shares one bucket.
 */
export function clientAddressFrom(
  forwardedFor: string | null,
  trustForwardedHeaders: boolean,
): string | undefined {
  if (!trustForwardedHeaders) return undefined;
  const firstHop = forwardedFor?.split(',')[0]?.trim();
  return firstHop === '' ? undefined : firstHop;
}

function isLoginPath(pathname: string): boolean {
  return pathname.startsWith('/auth/');
}

/** Reads are free: the proxy sees a verb and nothing else, and a read cannot cost a write. */
function isWriteMethod(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

/** `app:rl:<scope>:<subject>` — two scopes never share a counter, and neither do two subjects. */
function bucketCharge(rule: RateLimitRule, request: LimiterRequest): BucketCharge {
  const subject = request.validSessionId ?? request.clientAddress ?? SHARED_SUBJECT;
  return { key: `app:rl:${rule.scope}:${subject}`, rule };
}

export type RateLimitVerdict = 'allowed' | 'blocked';

/** The seam both backends satisfy: spend one request against one bucket. */
export interface RateLimiter {
  /** Spends one request against `key`; `blocked` means the bucket is exhausted. */
  spend(key: string, rule: RateLimitRule): Promise<RateLimitVerdict>;
}

/** The two commands a fixed-window counter needs; declared structurally, like the auth stores. */
export interface RateLimitRedisClient {
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
}

/**
 * The shared counter: every replica spends from one window, so the limit is the
 * app's limit rather than each replica's. Built on the same client the auth
 * stores use (`createBoundedRedisClient`), whose `ready` always settles — a cold
 * connect cannot hang a request, it only fails fast into the fail-open below.
 */
export class RedisRateLimiter implements RateLimiter {
  constructor(
    private readonly client: RateLimitRedisClient,
    private readonly ready: Promise<unknown> = Promise.resolve(),
  ) {}

  async spend(key: string, rule: RateLimitRule): Promise<RateLimitVerdict> {
    try {
      await this.ready;
      const spent = await this.client.incr(key);
      // Only the first request of a window sets the TTL: a later one would push
      // the window forward on every hit and never let it lapse.
      if (spent === 1) await this.client.expire(key, wholeSeconds(rule.windowMs));
      return spent > rule.limit ? 'blocked' : 'allowed';
    } catch {
      // Fail open, the shape every auth path uses for a Redis error: a counter
      // that cannot reach Redis may cost us a limit, never the app's
      // availability. Recovery needs no sweep — the next `INCR` starts at 1.
      return 'allowed';
    }
  }
}

/** One fixed window in this process: how many requests it counted, and when it lapses. */
interface Window {
  count: number;
  resetsAt: number;
}

/**
 * The Redis-free fallback, selected when `REDIS_URL` is unset (dev, e2e).
 *
 * ponytail: an in-process Map, so the ceiling is one replica's own view — N
 * replicas allow N× `rule.limit`, and a restart forgets every window, handing an
 * attacker who can bounce the app a fresh budget. Memory is bounded the same
 * way: one entry per live key, and a key is a proved session id or the shared
 * subject, so no caller can grow this map with a value it invents. Upgrade path:
 * set `REDIS_URL` and `createRateLimiter` hands the same rules to
 * `RedisRateLimiter` — no call site changes.
 */
export class InProcessRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(private readonly now: () => number = Date.now) {}

  async spend(key: string, rule: RateLimitRule): Promise<RateLimitVerdict> {
    const spent = this.countRequest(key, rule.windowMs);
    return spent > rule.limit ? 'blocked' : 'allowed';
  }

  /** Counts one request in the key's window, opening a new window once the last one lapsed. */
  private countRequest(key: string, windowMs: number): number {
    const nowMs = this.now();
    const current = this.windows.get(key);
    if (!current || current.resetsAt <= nowMs) {
      this.windows.set(key, { count: 1, resetsAt: nowMs + windowMs });
      return 1;
    }
    current.count += 1;
    return current.count;
  }
}

/** Redis `EXPIRE` counts whole seconds; round up so a sub-second window is never cut short. */
function wholeSeconds(windowMs: number): number {
  return Math.max(1, Math.ceil(windowMs / 1000));
}

/**
 * The process-wide limiter, chosen once at module init exactly as the session
 * store is: `REDIS_URL` set → one shared counter; unset → this process's map.
 */
export function createRateLimiter(
  env: Record<string, string | undefined> = process.env,
): RateLimiter {
  const url = env.REDIS_URL;
  if (!url) return new InProcessRateLimiter();
  const { client, ready } = createBoundedRedisClient(url);
  return new RedisRateLimiter(client, ready);
}

/** Process-wide limiter; `proxy.ts` is its only caller. */
export const rateLimiter: RateLimiter = createRateLimiter();
