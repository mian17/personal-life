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
 * Every bucket belongs to one caller. A proved session names itself; an anonymous
 * request is named by the address it reports. There is deliberately no bucket for
 * "anonymous": twenty requests a minute was then the whole app's login budget, so
 * one attacker spent it and the owner could not reach the login door.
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

/**
 * The one shared subject, and the only one: a local run with nothing in front of
 * it, so no address to key on and no other machine to share with.
 *
 * ponytail: every anonymous caller on a local run spends this bucket, and the
 * ceiling is a developer's own browser plus the test harness. A deployment cannot
 * reach it — `allowsSharedBucket` answers false under `NODE_ENV=production`, which
 * every compose service sets, and such a process refuses the requests it cannot
 * attribute instead. Upgrade path: none to buy, because a deployment always
 * reports an address (`clientAddressFrom`).
 */
export const LOCAL_SUBJECT = 'local';

/** The request as the limiter sees it: what it asks for, and who has proved to be asking. */
export interface LimiterRequest {
  pathname: string;
  method: string;
  /** The id of the session the request proved — never a cookie value the store rejected. */
  validSessionId: string | undefined;
  /** The address the request reports: the proxy's hop, or the socket Next filled in. */
  clientAddress: string | undefined;
  /** Whether this process is a local run (`allowsSharedBucket`), the one posture that may share. */
  localStack: boolean;
}

/** What one request owes the limiter: a bucket to spend, nothing at all, or a refusal. */
export type BucketDecision =
  { kind: 'spend'; key: string; rule: RateLimitRule } | { kind: 'pass' } | { kind: 'refuse' };

/**
 * The bucket one request spends. A read spends none, so it passes uncharged.
 *
 * An anonymous request is charged to the address it reports. A request reporting
 * none cannot be charged to anyone in particular: a local run spends its own
 * shared bucket, and a deployment refuses instead of handing one attacker the
 * budget every caller needs.
 */
export function bucketChargeFor(request: LimiterRequest): BucketDecision {
  const rule = ruleForRequest(request);
  if (!rule) return { kind: 'pass' };

  const subject = subjectOf(request);
  if (!subject) return { kind: 'refuse' };

  return { kind: 'spend', key: `app:rl:${rule.scope}:${subject}`, rule };
}

/** `/auth/*` is the anonymous door, so it gets the strict bucket; a write costs real work. */
function ruleForRequest(request: LimiterRequest): RateLimitRule | undefined {
  if (isLoginPath(request.pathname)) return AUTH_RATE_LIMIT;
  if (isWriteMethod(request.method)) return WRITE_RATE_LIMIT;
  return undefined;
}

/** The proved session names itself; an anonymous request is named by the address it reports. */
function subjectOf(request: LimiterRequest): string | undefined {
  if (request.validSessionId) return request.validSessionId;
  if (request.clientAddress) return request.clientAddress;
  return request.localStack ? LOCAL_SUBJECT : undefined;
}

/**
 * The address a bucket is keyed on: the first hop of `x-forwarded-for`.
 *
 * A running server always reports one — Next fills the header from the socket
 * when nothing set it (`base-server.js`: `req.headers['x-forwarded-for'] ??=
 * req.socket.remoteAddress`), and the stack this repo ships sits behind the proxy
 * that sets it (`compose.yaml`). Reading it without `TRUST_PROXY` is deliberate:
 * that flag decides whether a forwarded header may decide *access*, where a
 * forgery would be a way in. Here a forged value only spends the forger's own
 * bucket, and refusing the header is what gave every anonymous caller one bucket.
 */
export function clientAddressFrom(forwardedFor: string | null): string | undefined {
  const firstHop = forwardedFor?.split(',')[0]?.trim();
  return firstHop || undefined;
}

/**
 * Whether this process may share one bucket between anonymous callers: only a run
 * that is not a deployment. Every compose service sets `NODE_ENV=production` (and
 * `next start` forces it), so a deployed process answers false and refuses what it
 * cannot attribute. `APP_DEV_SKIP_ACCESS_GATE` is the repo's explicit dev-stack
 * marker and covers the dev stack's production build, where `next start` would
 * otherwise look like a deployment.
 */
export function allowsSharedBucket(env: Record<string, string | undefined> = process.env): boolean {
  if (env.APP_DEV_SKIP_ACCESS_GATE === '1') return true;
  return env.NODE_ENV !== 'production';
}

function isLoginPath(pathname: string): boolean {
  return pathname.startsWith('/auth/');
}

/** Reads are free: the proxy sees a verb and nothing else, and a read cannot cost a write. */
function isWriteMethod(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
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
 * attacker who can bounce the app a fresh budget. Memory is the other ceiling: one
 * entry per live key, and a lapsed window is overwritten rather than swept, so a
 * caller who rotates `x-forwarded-for` can grow this map until the process
 * restarts. Both ceilings are dev-shaped and neither is deployable: compose gives
 * the app `REDIS_URL`, whose counters carry their own TTL. Upgrade path: set
 * `REDIS_URL` and `createRateLimiter` hands the same rules to `RedisRateLimiter`
 * — no call site changes.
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
