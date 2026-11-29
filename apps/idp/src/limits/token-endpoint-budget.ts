import {
  chooseCounter,
  rateLimitKey,
  sanitizeCallerId,
  type RateLimitCounter,
  type RateLimitOptions,
} from '@life/service-kit';
import { TOKEN_BUDGET } from './request-budgets.js';

/**
 * The token endpoint's request budget, counted with the shared counter and key
 * shape so this route is limited by the same mechanism as every other door.
 *
 * It is a plain object rather than a Nest guard because the provider answers
 * `/token` in its own Koa chain, mounted ahead of Nest's router so it can read
 * the raw body — a request there never reaches a guard.
 *
 * Counting fails open, exactly as `RateLimitGuard` does: a limiter that cannot
 * count has no evidence against a request and must not be the thing that denies
 * it.
 */
export class TokenEndpointBudget {
  private readonly counter: RateLimitCounter;

  constructor(private readonly budget: RateLimitOptions = TOKEN_BUDGET) {
    this.counter = chooseCounter(budget);
  }

  /** True once this caller has spent the window; `nowMs` is the clock under test. */
  async isOverBudget(clientIp: string | undefined, nowMs: number = Date.now()): Promise<boolean> {
    const key = rateLimitKey(this.budget, sanitizeCallerId(clientIp ?? ''), nowMs);
    try {
      return (await this.counter.hit(key, this.budget.windowMs)) > this.budget.max;
    } catch {
      return false;
    }
  }
}
