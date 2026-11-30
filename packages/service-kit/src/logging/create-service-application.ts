import { ValidationPipe, type INestApplication, type NestApplicationOptions } from '@nestjs/common';
import { NestFactory, type IEntryNestModule } from '@nestjs/core';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { AuthGuard } from '../auth/auth.guard.js';
import type { VerifierEnvNames } from '../auth/jwt-verifier.js';
import {
  securityHeaders,
  type SecurityHeadersMiddleware,
  type SecurityHeadersOptions,
} from '../headers/security-headers.js';
import { RateLimitGuard } from '../ratelimit/rate-limit.guard.js';
import type { RateLimitOptions } from '../ratelimit/rate-limit-options.js';
import { ServiceLogger } from './service-logger.js';

export interface ServiceApplicationOptions {
  /** The service's SQLite file; its directory is created before TypeORM opens it. */
  sqlitePath?: string;
  /**
   * The env var names `AuthGuard` verifies tokens against. Omit only for the IdP,
   * which issues the tokens instead of accepting them.
   */
  verifierEnv?: VerifierEnvNames;
  /** Anything else the service passes to `NestFactory.create`, e.g. `bodyParser: false`. */
  nestOptions?: Omit<NestApplicationOptions, 'logger'>;
  /**
   * The browser-hardening headers, on every response. On by default so no service
   * has to remember them; `false` leaves responses untouched, and an object is the
   * relaxation hook for a service whose own pages cannot live under the default
   * policy.
   */
  securityHeaders?: boolean | SecurityHeadersOptions;
  /** This service's request budget. Omitted, the service serves unlimited requests. */
  rateLimit?: RateLimitOptions;
}

/**
 * Boot the shared service kernel: the `ServiceLogger` console, the security
 * headers, the JWT guard, the request budget and the whitelisting validation pipe,
 * in the order every service runs them.
 *
 * The steps are one function because every service runs them in the same order and
 * none of them varies — a copy per service is how the eight factories drifted
 * apart in the first place. What a service does vary arrives as options: its
 * SQLite path (created here, before the module opens the file), its verifier env
 * names, its own request limits, and any extra `NestFactory.create` settings.
 *
 * The IdP passes no `verifierEnv`: it mints the tokens the other seven verify, so
 * a global guard there would demand a bearer token from the login flow itself. It
 * passes no `rateLimit` unless someone decides its login door needs one — the
 * limiter is off until a service declares its own numbers.
 */
export async function createServiceApplication(
  module: IEntryNestModule,
  options: ServiceApplicationOptions = {},
): Promise<INestApplication> {
  const {
    sqlitePath,
    verifierEnv,
    nestOptions,
    securityHeaders: headerChoice,
    rateLimit,
  } = options;
  if (sqlitePath !== undefined) mkdirSync(dirname(sqlitePath), { recursive: true });

  const app = await NestFactory.create(module, { ...nestOptions, logger: new ServiceLogger() });
  if (headerChoice !== false) mountHeaders(app, securityHeaders(relaxationOf(headerChoice)));
  if (verifierEnv !== undefined) app.useGlobalGuards(new AuthGuard(verifierEnv));
  if (rateLimit !== undefined) app.useGlobalGuards(new RateLimitGuard(rateLimit));
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
  );
  return app;
}

/** `true` and "not given" both mean the strict defaults; only an object relaxes them. */
function relaxationOf(
  headerChoice: boolean | SecurityHeadersOptions | undefined,
): SecurityHeadersOptions {
  return typeof headerChoice === 'object' ? headerChoice : {};
}

/**
 * Mount the headers on the HTTP adapter before `init()` registers the router, so
 * every response carries them — including the 404s and 401s no route produces. The
 * call is optional because the kernel's own boot tests replace `NestFactory.create`
 * with a stub, which asserts the wiring and serves no response.
 */
function mountHeaders(app: INestApplication, headers: SecurityHeadersMiddleware): void {
  app.use?.(headers);
}
