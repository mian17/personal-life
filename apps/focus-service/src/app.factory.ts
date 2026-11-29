import type { INestApplication } from '@nestjs/common';
import { join } from 'node:path';
import {
  createServiceApplication,
  resolveVerifierConfig,
  type RateLimitOptions,
} from '@life/service-kit';
import { AppModule } from './app.module.js';
import { VERIFIER_ENV } from './service-config.js';

/**
 * One caller's focus budget, per minute.
 *
 * A focus block is one session start, a handful of answers and a goal read — a few
 * requests per block, not per minute. 300 is therefore generous for the shape while
 * still refusing a caller looping, and a readiness probe every 30s stays far below
 * it.
 */
const REQUEST_BUDGET: RateLimitOptions = {
  service: 'focus-service',
  scope: 'http',
  windowMs: 60_000,
  max: 300,
};

/**
 * Build the application with the global kernel wiring: the shared logger, the
 * security headers, the JWT guard, the request budget and the whitelisting
 * validation pipe. Boot fails closed (`SPEC-focus-service` §2): verifier config
 * resolves up front, the SQLite directory is created before TypeORM opens the file,
 * and `FOCUS_MASTER_KEY` is enforced by `KeysModule`'s key factory.
 */
export function createApp(): Promise<INestApplication> {
  resolveVerifierConfig(VERIFIER_ENV);
  return createServiceApplication(AppModule, {
    sqlitePath: process.env.FOCUS_DB_PATH ?? join(process.cwd(), 'data', 'focus.db'),
    verifierEnv: VERIFIER_ENV,
    securityHeaders: true,
    rateLimit: REQUEST_BUDGET,
  });
}
