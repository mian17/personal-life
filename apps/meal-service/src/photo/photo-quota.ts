import { HttpException, HttpStatus } from '@nestjs/common';
import {
  chooseCounter,
  rateLimitKey,
  type RateLimitCounter,
  type RateLimitOptions,
} from '@life/service-kit';

/**
 * How many billable photo estimates one owner gets inside one window.
 *
 * An estimate is the only call in this stack that costs money per request: Gemini
 * reads the image and runs its tool loop against the catalog and USDA, and the
 * tokens are billed. The HTTP budget is far too loose to be a cost cap — it exists
 * so one caller cannot exhaust the service. 20 an hour is a person photographing
 * every meal of the day three times over; past that the meal is logged by hand.
 */
export const PHOTO_ESTIMATES_PER_WINDOW = 20;

/** One hour: long enough that a client cannot burst its way past the cap by waiting. */
export const PHOTO_QUOTA_WINDOW_MS = 60 * 60 * 1000;

/** The refusal the caller reads: plain, actionable, and free of any counter state. */
export const PHOTO_QUOTA_EXCEEDED_MESSAGE =
  'Photo estimate limit reached. Log the meal by hand, or try again later.';

/** What this service ships with: its own key namespace, window and ceiling. */
const DEFAULT_PHOTO_QUOTA: RateLimitOptions = {
  service: 'meal-service',
  scope: 'photo-estimate',
  windowMs: PHOTO_QUOTA_WINDOW_MS,
  max: PHOTO_ESTIMATES_PER_WINDOW,
};

/**
 * The per-owner cost cap in front of the one billable route.
 *
 * Counting is the kernel limiter's fixed window, not a second implementation of
 * one: `chooseCounter` gives the same increment-and-expire arithmetic and
 * `rateLimitKey` the same key shape (`meal-service:rl:photo-estimate:<sub>:<window>`).
 * It fails open like the limiter it counts with — a counter that cannot count has
 * no evidence against a request, so the estimate proceeds and the service stays up.
 *
 * ponytail: the counter is in process, so the ceiling is
 * `PHOTO_ESTIMATES_PER_WINDOW` per owner **per replica**, forgotten on restart, and
 * N replicas allow up to N×. That is a named ceiling, not an oversight:
 * `photo.module.ts` provides no `MEAL_CACHE` token on purpose (an estimate is never
 * cached) and this lane may not add one. The upgrade path is one provider — hand
 * this class the service's existing Redis client, whose `incr` + `pExpire` is the
 * whole `RateLimitClient` surface, and `chooseCounter({ client })` makes the budget
 * shared across replicas and durable across a deploy.
 */
export class PhotoQuota {
  private readonly counter: RateLimitCounter;

  constructor(private readonly limits: RateLimitOptions = DEFAULT_PHOTO_QUOTA) {
    this.counter = chooseCounter(limits);
  }

  /**
   * Counts one estimate against the owner's window and refuses the call that would
   * exceed the ceiling. Always answered before any model work, so a refused estimate
   * costs nothing but the request that carried it.
   */
  async admit(sub: string): Promise<void> {
    const count = await this.countInWindow(sub);
    if (count <= this.limits.max) return;
    throw new HttpException(PHOTO_QUOTA_EXCEEDED_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
  }

  /** This window's running total for the owner; a failed count reads as zero. */
  private async countInWindow(sub: string): Promise<number> {
    try {
      return await this.counter.hit(
        rateLimitKey(this.limits, sub, Date.now()),
        this.limits.windowMs,
      );
    } catch {
      return 0;
    }
  }
}
