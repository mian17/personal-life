import type { INestApplication } from '@nestjs/common';
import {
  createServiceApplication,
  resolveVerifierConfig,
  type RateLimitOptions,
} from '@life/service-kit';
import { AppModule } from './app.module.js';
import { resolveDatabasePath, VERIFIER_ENV } from './service-config.js';

/**
 * One caller's meditation budget, per minute.
 *
 * A session log or a settings save is a single write and the day lists are read on
 * open, so a real minute holds only a few requests. 300 is generous for that shape
 * and still refuses a caller looping, and a readiness probe every 30s stays far
 * below it.
 */
const REQUEST_BUDGET: RateLimitOptions = {
  service: 'meditation-service',
  scope: 'http',
  windowMs: 60_000,
  max: 300,
};

/**
 * Build the application with the global kernel wiring: the shared logger, the
 * security headers, the JWT guard, the request budget and the whitelisting
 * validation pipe. Boot fails closed (`SPEC-service-kernel`): verifier config
 * resolves up front, and the SQLite directory exists before TypeORM opens the file.
 */
export function createApp(): Promise<INestApplication> {
  resolveVerifierConfig(VERIFIER_ENV);
  return createServiceApplication(AppModule, {
    sqlitePath: resolveDatabasePath(),
    verifierEnv: VERIFIER_ENV,
    securityHeaders: true,
    rateLimit: REQUEST_BUDGET,
  });
}
