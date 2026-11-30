/**
 * What a service declares to get a request budget: its own limits, its own key
 * namespace, and — when it has one — the Redis client its cache already uses.
 */
export interface RateLimitOptions {
  /**
   * The `<svc>` component of the key. Required, not derived from the process:
   * every service shares one Redis, so a namespace guessed from the environment
   * would let one service spend another's budget.
   */
  service: string;
  /** The bucket inside the service (`http`, `login`, `upload`). */
  scope: string;
  /** Fixed window length in milliseconds; each window is its own counter. */
  windowMs: number;
  /** Requests one caller may make inside one window. */
  max: number;
  /**
   * The service's Redis client, when it has one — the same instance its
   * read-through cache was built from. Omitted, the limiter counts in process.
   *
   * ponytail: an in-process counter is per instance and forgotten on restart, so
   * N replicas allow up to N×`max`, and a deploy mid-window hands every caller a
   * fresh budget. The upgrade path is to pass the client: `incr` + `pExpire` is
   * the whole surface the counter needs, which every node-redis client already
   * has, and no dependency is added here for it.
   */
  client?: RateLimitClient | null;
}

/**
 * The slice of a Redis client a fixed window needs. Declared narrowly — like
 * `@life/cache`'s `CacheClient` — so the seam is testable with a fake and the
 * code adds no dependency on the `redis` package.
 */
export interface RateLimitClient {
  /** `INCR <key>`: raise this window's count and answer the new total. */
  incr(key: string): Promise<number>;
  /** `PEXPIRE <key> <ms>`: retire the counter one window later. */
  pExpire(key: string, milliseconds: number): Promise<unknown>;
}
