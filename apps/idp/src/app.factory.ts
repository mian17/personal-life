import type { INestApplication } from '@nestjs/common';
import type { Express } from 'express';
import { createServiceApplication } from '@life/service-kit';
import { AppModule } from './app.module.js';
import { resolveDbPath } from './config/db-path.js';
import { IDP_PAGE_HEADERS } from './config/page-policy.js';
import { APP_WIDE_BUDGET } from './limits/request-budgets.js';
import { OidcService } from './oidc/oidc.service.js';

/**
 * Build the application with the global kernel wiring. No `verifierEnv`: this is
 * the IdP that mints the tokens the other services verify, so it registers no
 * JWT guard. The request budget here is the app-wide ceiling; the credential
 * doors carry stricter budgets of their own (`limits/request-budgets.ts`). The
 * security headers are the kernel's, with the CSP this service's own pages
 * need (`config/page-policy.ts`).
 */
export async function createApp(): Promise<INestApplication> {
  const app = await createServiceApplication(AppModule, {
    sqlitePath: resolveDbPath(),
    rateLimit: APP_WIDE_BUDGET,
    securityHeaders: IDP_PAGE_HEADERS,
  });
  // Mount the OIDC protocol routes before init() so they precede Nest's body
  // parsers: oidc-provider reads the raw request body itself.
  const oidc = app.get(OidcService);
  (app.getHttpAdapter().getInstance() as Express).use(oidc.middleware());
  return app;
}
