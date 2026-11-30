import type { INestApplication } from '@nestjs/common';
import { join } from 'node:path';
import { createServiceApplication, type RateLimitOptions } from '@life/service-kit';
import { AppModule } from './app.module.js';
import { VERIFIER_ENV } from './service-config.js';

/**
 * One caller's notes budget, per minute.
 *
 * A notes UI reads far more than it writes: the editor reloads a list, a note and
 * the trash on most screens, while a save is a single PATCH. 600 is the loosest
 * budget in the stack for that reason — it exists to stop a caller looping, not to
 * ration ordinary use, and a readiness probe every 30s stays far below it.
 */
const REQUEST_BUDGET: RateLimitOptions = {
  service: 'note-service',
  scope: 'http',
  windowMs: 60_000,
  max: 600,
};

/**
 * Build the application with the global kernel wiring: the shared logger, the
 * security headers, the JWT guard, the request budget and the whitelisting
 * validation pipe. The SQLite directory exists before TypeORM opens the file, and
 * `NOTE_MASTER_KEY` is enforced by `KeysModule`.
 */
export function createApp(): Promise<INestApplication> {
  return createServiceApplication(AppModule, {
    sqlitePath: process.env.DB_PATH ?? join(process.cwd(), 'data', 'life.db'),
    verifierEnv: VERIFIER_ENV,
    securityHeaders: true,
    rateLimit: REQUEST_BUDGET,
  });
}
