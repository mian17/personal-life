import type { INestApplication } from '@nestjs/common';
import { join } from 'node:path';
import { createServiceApplication, type RateLimitOptions } from '@life/service-kit';
import { AppModule } from './app.module.js';
import { VERIFIER_ENV } from './service-config.js';

/**
 * One caller's tags budget, per minute.
 *
 * Tag reads and `resolve` are the cheapest and most frequent calls in the stack —
 * `resolve` runs on every note save — so tags tolerates as much as notes do. 600
 * refuses a caller looping while leaving that traffic untouched, and a readiness
 * probe every 30s stays far below it.
 */
const REQUEST_BUDGET: RateLimitOptions = {
  service: 'tags-service',
  scope: 'http',
  windowMs: 60_000,
  max: 600,
};

/**
 * Build the application with the global kernel wiring: the shared logger, the
 * security headers, the JWT guard, the request budget and the whitelisting
 * validation pipe. The SQLite directory exists before TypeORM opens the file, and
 * `TAGS_MASTER_KEY` is enforced by `KeysModule`.
 */
export function createApp(): Promise<INestApplication> {
  return createServiceApplication(AppModule, {
    sqlitePath: process.env.DB_PATH ?? join(process.cwd(), 'data', 'tags.db'),
    verifierEnv: VERIFIER_ENV,
    securityHeaders: true,
    rateLimit: REQUEST_BUDGET,
  });
}
