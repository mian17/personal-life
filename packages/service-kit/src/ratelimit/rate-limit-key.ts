import type { RateLimitOptions } from './rate-limit-options.js';

/** The slice of a request the limiter reads: who is calling, from where. */
export interface RateLimitRequest {
  ip?: string;
  principal?: { sub?: string };
}

/** The bucket a request with no identity at all falls into — shared, so strictest. */
const UNKNOWN_CALLER = 'unknown';

/** Beyond this a caller id is noise in a key, and hostile callers pick its length. */
const MAX_CALLER_ID_LENGTH = 64;

/**
 * `<svc>:rl:<scope>:<id>:<window>` — the shape the limiter and an operator both
 * read. The window index is the clock made explicit: when it changes, so does the
 * key, which is why a fixed window needs no reset step and no `DEL`.
 */
export function rateLimitKey(options: RateLimitOptions, callerId: string, nowMs: number): string {
  const windowIndex = Math.floor(nowMs / options.windowMs);
  return `${options.service}:rl:${options.scope}:${callerId}:${windowIndex}`;
}

/**
 * The verified subject when an auth guard already resolved one, else the
 * connection address: a route behind `AuthGuard` counts per user, and a public
 * one (the IdP's login) counts per client.
 */
export function callerIdOf(request: RateLimitRequest): string {
  return sanitizeCallerId(request.principal?.sub ?? request.ip ?? UNKNOWN_CALLER);
}

/**
 * Keep a caller id to characters that cannot restructure the key. A `:` in a
 * client-supplied value would otherwise address another bucket, and an unbounded
 * one would grow the key with every request.
 */
export function sanitizeCallerId(callerId: string): string {
  const kept = callerId.replace(/[^A-Za-z0-9._@-]/g, '_').slice(0, MAX_CALLER_ID_LENGTH);
  return kept === '' ? UNKNOWN_CALLER : kept;
}
