import type { INestApplication } from '@nestjs/common';
import {
  createServiceApplication,
  resolveVerifierConfig,
  type RateLimitOptions,
} from '@life/service-kit';
import { AppModule } from './app.module.js';
import { VERIFIER_ENV } from './service-config.js';

/**
 * One caller's feedback budget, per minute.
 *
 * Feedback is write-mostly intake: a submission, then only the sender's own list.
 * Nothing here is read on every screen, so it takes the tightest budget in the
 * stack — 120 is still far more than a person sends while refusing a caller
 * looping on the form. A readiness probe every 30s stays well below it.
 */
const REQUEST_BUDGET: RateLimitOptions = {
  service: 'feedback-service',
  scope: 'http',
  windowMs: 60_000,
  max: 120,
};

/**
 * Build the application with the global kernel wiring: the shared logger, the
 * security headers, the JWT guard, the request budget and the whitelisting
 * validation pipe. Boot fails closed (`SPEC-feedback-service` Security): verifier
 * config is required up front, so a half-configured service never starts serving.
 * `FEEDBACK_DB_URL`, or the `FEEDBACK_DB_*` parts it is built from, is enforced by
 * `AppModule`, and `FEEDBACK_MASTER_KEY` by `KeysModule`'s key factory.
 */
export function createApp(): Promise<INestApplication> {
  resolveVerifierConfig(VERIFIER_ENV);
  return createServiceApplication(AppModule, {
    verifierEnv: VERIFIER_ENV,
    securityHeaders: true,
    rateLimit: REQUEST_BUDGET,
  });
}
