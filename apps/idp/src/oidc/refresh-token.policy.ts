import type { Client, KoaContextWithOIDC } from 'oidc-provider';

/**
 * Refresh-token lifetime: seven days. A refresh token outlives the browser tab
 * and is the one credential a stolen device would keep using, so it lives days
 * — not the month it used to. Every successful use rotates it (below), and
 * presenting a consumed one revokes the whole family.
 */
export const REFRESH_TOKEN_TTL_S = 7 * 24 * 60 * 60;

/**
 * The provider's SSO session: twelve hours, matching the IdP's own session
 * cookie. Past it, a new authorization needs the password again — without this,
 * a browser profile left open would keep minting grants silently.
 */
export const SESSION_TTL_S = 12 * 60 * 60;

/**
 * The grant must outlive the refresh token: it is what a refresh is validated
 * against, so a shorter grant would cut a legitimate seven-day chain short. It
 * deliberately outlives the session: the refresh token is not bound to the
 * session (see `expiresWithSession`), which is what lets a client refresh after
 * the SSO window has closed.
 */
export const GRANT_TTL_S = REFRESH_TOKEN_TTL_S;

/**
 * Issue refresh tokens to any client allowed the `refresh_token` grant.
 *
 * The library default also requires the `offline_access` scope, but we removed
 * the `consent` prompt (single-user IdP), and the provider strips
 * `offline_access` when there is no consent prompt — so relying on that scope
 * would never issue a token. Scoping on the grant keeps issuance explicit:
 * only the code+PKCE clients that opted into `refresh_token` get one.
 */
export function issueRefreshToken(_ctx: KoaContextWithOIDC, client: Client): boolean {
  return client.grantTypeAllowed('refresh_token');
}

/**
 * Rotate on every use. `true` (rather than the default heuristic function)
 * matches the recorded decision exactly: every successful refresh returns a new
 * refresh token with a fresh seven-day TTL, the presented token is consumed, and
 * presenting a consumed token fails and revokes the whole grant family
 * (handled by the library's refresh_token grant).
 */
export const ROTATE_REFRESH_TOKEN = true;

/**
 * Do not bind opaque tokens to the provider session. The default binds them when
 * `offline_access` is absent, which would cap their life at `ttl.Session`; the
 * refresh token is meant to live its full seven days while the SSO session
 * closes after twelve hours.
 */
export function expiresWithSession(): boolean {
  return false;
}
