import type { RateLimitOptions } from '@life/service-kit';

/**
 * The key namespace every IdP budget spends. A service name, never the process:
 * the shared Redis serves every service, so a guessed namespace would let one
 * service spend another's budget.
 */
const IDP = 'idp';

/** Window lengths, named so the budgets below read as sentences. */
const MINUTE_MS = 60_000;
const QUARTER_HOUR_MS = 15 * MINUTE_MS;

/**
 * Everything Nest serves, health probes included: a ceiling for a caller that is
 * not guessing passwords but simply never stops asking.
 */
export const APP_WIDE_BUDGET: RateLimitOptions = {
  service: IDP,
  scope: 'http',
  windowMs: MINUTE_MS,
  max: 240,
};

/**
 * The password form: ten submissions per address per quarter hour. Strict on
 * purpose — a person mistyping a password needs three or four tries, and the
 * lockout below ends that story long before this window does.
 */
export const LOGIN_BUDGET: RateLimitOptions = {
  service: IDP,
  scope: 'login',
  windowMs: QUARTER_HOUR_MS,
  max: 10,
};

/** The interaction form is the same credential door reached by the OIDC path. */
export const INTERACTION_BUDGET: RateLimitOptions = {
  service: IDP,
  scope: 'interaction',
  windowMs: QUARTER_HOUR_MS,
  max: 10,
};

/**
 * The token endpoint: thirty exchanges per address per minute. A browser
 * refreshes when its ten-minute access token expires, so thirty leaves room for
 * a handful of tabs and a retry, while a token-guessing loop gets nowhere.
 */
export const TOKEN_BUDGET: RateLimitOptions = {
  service: IDP,
  scope: 'token',
  windowMs: MINUTE_MS,
  max: 30,
};
