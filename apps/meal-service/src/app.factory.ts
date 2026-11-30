import type { INestApplication } from '@nestjs/common';
import { join } from 'node:path';
import { json } from 'express';
import { createServiceApplication, type RateLimitOptions } from '@life/service-kit';
import { AppModule } from './app.module.js';
import { VERIFIER_ENV } from './service-config.js';

/**
 * JSON body ceiling. This is the only service that receives an image, and a
 * base64 meal photo (a 3 MB JPEG is ~4 MB encoded) blows past Express's 100 kb
 * default — the photo door would 413 on a real photo. 8 MB covers a phone
 * capture with headroom; `ponytail:` the Gemini model's per-image byte limit is
 * enforced client-side by `GeminiClient`, so this is only the transport cap.
 */
const JSON_BODY_LIMIT = '8mb';

/**
 * One caller's meal budget, per minute.
 *
 * This service writes more than the read-mostly ones — entries, foods, saved meals
 * and eight batch routes — and its photo route accepts an 8 MB body, so the budget is
 * tighter than theirs. 240 leaves a diary screen's reads and a day of logging
 * untouched, and the billable estimate is capped far lower, per owner and per hour,
 * by `PhotoQuota`. A readiness probe every 30s stays far below it.
 */
const REQUEST_BUDGET: RateLimitOptions = {
  service: 'meal-service',
  scope: 'http',
  windowMs: 60_000,
  max: 240,
};

/**
 * Build the application with the global kernel wiring — the shared logger, the
 * security headers, the JWT guard, the request budget and the validation pipe —
 * plus this service's own body parser: `bodyParser: false` keeps Nest's 100 kb
 * default off, and the 8 MB JSON parser below replaces it so a meal photo fits.
 */
export async function createApp(): Promise<INestApplication> {
  const app = await createServiceApplication(AppModule, {
    sqlitePath: process.env.DB_PATH ?? join(process.cwd(), 'data', 'life.db'),
    verifierEnv: VERIFIER_ENV,
    securityHeaders: true,
    rateLimit: REQUEST_BUDGET,
    nestOptions: { bodyParser: false },
  });
  app.use(json({ limit: JSON_BODY_LIMIT }));
  return app;
}
