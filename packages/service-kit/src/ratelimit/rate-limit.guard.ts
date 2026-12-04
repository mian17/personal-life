import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { chooseCounter, type RateLimitCounter } from './rate-limit-counter.js';
import { callerIdOf, rateLimitKey, type RateLimitRequest } from './rate-limit-key.js';
import type { RateLimitOptions } from './rate-limit-options.js';

/** The body of a refused request; no counter state is echoed back to the caller. */
export const TOO_MANY_REQUESTS_MESSAGE = 'Too Many Requests';

/**
 * The shared request budget: one fixed window per caller, keyed per service.
 *
 * A guard rather than middleware because it runs *after* `AuthGuard`: the verified
 * subject is then available as the key, so one caller cannot spend another's
 * budget by sharing an address, and a request a guard has already refused never
 * reaches the counter.
 *
 * Fail-open is the contract, as it is for the cache: a limiter that cannot count
 * has no evidence against a request and must not be the thing that denies it. A
 * misconfigured limiter, by contrast, fails at boot — silently allowing everything
 * is the one outcome nobody would notice.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly counter: RateLimitCounter;

  constructor(private readonly options: RateLimitOptions) {
    rejectUnusableLimits(options);
    this.counter = chooseCounter(options);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RateLimitRequest>();
    const key = rateLimitKey(this.options, callerIdOf(request), Date.now());
    const count = await this.countWithinWindow(key);
    if (count === null || count <= this.options.max) return true;
    throw new HttpException(TOO_MANY_REQUESTS_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
  }

  /** `null` when the counter failed: the request proceeds uncounted, never refused. */
  private async countWithinWindow(key: string): Promise<number | null> {
    try {
      return await this.counter.hit(key, this.options.windowMs);
    } catch {
      return null;
    }
  }
}

/** A limit that cannot be expressed is a wiring mistake, so it stops the boot. */
function rejectUnusableLimits({ service, scope, windowMs, max }: RateLimitOptions): void {
  if (service.trim() === '' || scope.trim() === '') {
    throw new Error('rate limit needs a service and a scope: they name the key namespace');
  }
  if (!Number.isInteger(windowMs) || windowMs < 1) {
    throw new Error('rate limit windowMs must be a positive integer');
  }
  if (!Number.isInteger(max) || max < 1) {
    throw new Error('rate limit max must be a positive integer');
  }
}
