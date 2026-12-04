import type { RateLimitClient, RateLimitOptions } from './rate-limit-options.js';

/** One window's count, and the moment it stops mattering. */
interface WindowCount {
  count: number;
  expiresAtMs: number;
}

/** Distinct callers the in-process fallback tracks before it sweeps expired windows. */
const PRUNE_THRESHOLD = 10_000;

/**
 * The counting seam: one call per request, answering the running total for that
 * window. `null`-free on purpose — an error means "unknown", and the guard, not
 * the counter, decides what an unknown count is worth.
 */
export interface RateLimitCounter {
  hit(key: string, windowMs: number): Promise<number>;
}

/** The counter the service's own configuration asks for. */
export function chooseCounter(options: RateLimitOptions): RateLimitCounter {
  return options.client ? redisCounter(options.client) : memoryCounter();
}

/**
 * Redis counts the window: `INCR` is the atomic increment a limiter needs, and the
 * hit that creates the key owns its expiry, so the window retires itself.
 */
export function redisCounter(client: RateLimitClient): RateLimitCounter {
  return {
    async hit(key, windowMs) {
      const count = await client.incr(key);
      if (count === 1) await client.pExpire(key, windowMs);
      return count;
    },
  };
}

/**
 * The floor when no client was supplied: the same fixed window, held in this
 * process. Its ceiling is in `RateLimitOptions.client` — per instance, lost on
 * restart — and it exists so a service gets a working limiter without the kernel
 * reaching for a Redis connection of its own.
 */
export function memoryCounter(): RateLimitCounter {
  const windows = new Map<string, WindowCount>();
  return {
    async hit(key, windowMs) {
      const nowMs = Date.now();
      forgetExpiredWhenCrowded(windows, nowMs);
      const live = windows.get(key);
      if (live !== undefined && live.expiresAtMs > nowMs) {
        live.count += 1;
        return live.count;
      }
      windows.set(key, { count: 1, expiresAtMs: nowMs + windowMs });
      return 1;
    },
  };
}

/**
 * The fallback's only unbounded growth is the number of distinct callers, so the
 * sweep waits until that number is large: walking the map on every request would
 * cost more than the window it protects.
 */
function forgetExpiredWhenCrowded(windows: Map<string, WindowCount>, nowMs: number): void {
  if (windows.size < PRUNE_THRESHOLD) return;
  for (const [key, window] of windows) {
    if (window.expiresAtMs <= nowMs) windows.delete(key);
  }
}
