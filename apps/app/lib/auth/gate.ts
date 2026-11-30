/**
 * Pure middleware gate decision logic. Kept free of Next/DOM types so it is
 * trivially unit-testable; `proxy.ts` adapts a `NextRequest` into this shape.
 * Two independent concerns, evaluated in order:
 *
 *  0. TRUST — forwarded headers are believed only when `TRUST_PROXY` says a
 *     TLS-terminating proxy actually sets them (`lib/auth/env.ts`). Unset, which
 *     is the default, the ACCESS gate below reads none of them: a client that can
 *     set `x-forwarded-host` can also set a `tailscale-user-login` that matches
 *     the owner, so header evidence decides nothing and identity is the only
 *     thing that lets a request through.
 *  1. ACCESS (Tailscale): only the owner's device may reach the app. Identity is
 *     NOT derived from this — it is purely reachability. This is the only gate
 *     that is ever switched off, and the switch is the dev-stack flag
 *     (`APP_DEV_SKIP_ACCESS_GATE=1`), not `NODE_ENV`: `next build` forces
 *     production on the dev stack too, so `NODE_ENV` cannot mark it.
 *  2. IDENTITY (IdP): a valid app session is required; otherwise start the login
 *     dance. Who the user is comes only from the IdP-backed session. This runs
 *     in **every** environment — localhost is no exception.
 */

export type GateDecision = 'next' | 'forbidden' | 'redirect-login';

/**
 * Directory prefixes that must be reachable without a session: `/auth/` starts or
 * finishes login, and `/sounds/` is a folder of meditation recordings that a
 * sitting fetches through a plain `<audio>` element, which carries no session.
 * A prefix, not a path per file, is what keeps a new recording from needing a
 * second gate edit.
 */
const PUBLIC_PREFIXES = ['/auth/', '/sounds/'];
/** Public static assets not worth gating (the app HTML only renders when authed). */
const PUBLIC_EXACT = new Set([
  '/favicon.ico',
  '/manifest-notes.json',
  '/manifest-todos.json',
  '/manifest-feedback.json',
  '/manifest-meals.json',
  '/manifest-pomodoro.json',
  '/manifest-meditation.json',
  '/icon-notes.png',
  '/icon-todos.png',
  '/icon-feedback.png',
  '/icon-meals.png',
  '/icon-pomodoro.png',
  '/icon-meditation.png',
  '/icon.svg',
]);
export function isPublicPath(pathname: string): boolean {
  if (PUBLIC_EXACT.has(pathname)) return true;
  return PUBLIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export interface GateInput {
  /**
   * Whether the Tailscale ACCESS gate runs at all. Defaults to `true` when
   * omitted, so every caller and test keeps the fail-closed behavior.
   * `proxy.ts` passes `false` only when `APP_DEV_SKIP_ACCESS_GATE=1` — the one
   * dev-stack switch. A `dev:build` run needs it because `next start` forces
   * `NODE_ENV=production` on its process and would otherwise 403 header-less
   * localhost. The opt-out is a command-line flag, never a deployed env value.
   */
  accessGate?: boolean;
  /**
   * Whether the forwarded headers below may be believed: `TRUST_PROXY` set.
   * Defaults to `false`, so a caller that omits it — or a deployment that never
   * sets the flag — is fail-closed rather than trusting the client.
   */
  trustForwardedHeaders?: boolean;
  pathname: string;
  /** Tailscale/Serve traffic marker (Next sets this in production). */
  hasForwardedHost: boolean;
  /** The `tailscale-user-login` header, if any. */
  tailscaleLogin: string | null;
  /** The configured owner login (env). */
  ownerLogin: string | undefined;
  /** Whether the request carries a live app session. */
  hasValidSession: boolean;
}

export function decideGate(input: GateInput): GateDecision {
  if (isAccessDenied(input)) return 'forbidden';
  if (isPublicPath(input.pathname)) return 'next';
  return input.hasValidSession ? 'next' : 'redirect-login';
}

/**
 * The ACCESS gate, and the answer to "can a client talk its way in?". Three
 * reasons it stays shut, in order: the dev stack switched it off, no trusted
 * proxy is configured to make the headers mean anything, or the request never
 * came through a proxy at all (no `x-forwarded-host`).
 */
function isAccessDenied(input: GateInput): boolean {
  if (input.accessGate === false) return false;
  if (input.trustForwardedHeaders !== true) return false;
  if (!input.hasForwardedHost) return false;
  return !isOwner(input);
}

/** The owner's device: the one login `OWNER_LOGIN` names, compared case-insensitively. */
function isOwner(input: GateInput): boolean {
  const owner = input.ownerLogin;
  const login = input.tailscaleLogin;
  if (!owner || !login) return false;
  return login.toLowerCase() === owner.toLowerCase();
}
