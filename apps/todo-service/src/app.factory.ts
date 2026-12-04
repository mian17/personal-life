import type { INestApplication } from '@nestjs/common';
import { join } from 'node:path';
import { createServiceApplication, type RateLimitOptions } from '@life/service-kit';
import { AppModule } from './app.module.js';
import { VERIFIER_ENV } from './service-config.js';

/**
 * One caller's todo budget, per minute.
 *
 * A todo write is not cheap: each one enqueues an outbox intent the BFF then
 * delivers to a second service (`todos.create` / `complete` / `rename`), so one
 * request costs this service a write plus a downstream call. 240 caps that
 * amplification while leaving ordinary use — a list read and a few toggles a
 * minute — untouched, and a readiness probe every 30s stays far below it.
 */
const REQUEST_BUDGET: RateLimitOptions = {
  service: 'todo-service',
  scope: 'http',
  windowMs: 60_000,
  max: 240,
};

/**
 * Build the application with the global kernel wiring: the shared logger, the
 * security headers, the JWT guard, the request budget and the whitelisting
 * validation pipe. The SQLite directory exists before TypeORM opens the file, and
 * the master key that `MASTER_KEY_ENV` names is enforced by `KeysModule`.
 */
export function createApp(): Promise<INestApplication> {
  return createServiceApplication(AppModule, {
    sqlitePath: process.env.DB_PATH ?? join(process.cwd(), 'data', 'todo.db'),
    verifierEnv: VERIFIER_ENV,
    securityHeaders: true,
    rateLimit: REQUEST_BUDGET,
  });
}
