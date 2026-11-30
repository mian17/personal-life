import type { SecurityHeadersOptions } from '@life/service-kit';

/**
 * The policy the IdP's own documents live under.
 *
 * The kernel default (`default-src 'none'; frame-ancestors 'none'`) is written for
 * an API that serves no document, and it would break these pages: the sign-in and
 * sign-out forms post back to this origin, so `form-action 'self'` is named.
 * Nothing else opens — the pages load no external script, style, image or frame,
 * and `base-uri 'none'` stops an injected `<base>` from moving a same-origin
 * script under an attacker's path.
 *
 * A page that carries an inline script passes the nonce its response minted. A
 * page that carries none passes nothing, and then the header names no nonce at
 * all, so no inline script could run there even if one appeared.
 */
export function pagePolicy(scriptNonce?: string): string {
  return [
    "default-src 'none'",
    scriptDirective(scriptNonce),
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * The header table the kernel stamps on every response — every route, including
 * the ones no page answers (404s, `/token`, the protocol endpoints). A page that
 * mints a nonce replaces this one value for its own response
 * (`config/csp-nonce.ts`). Everything the kernel adds beside the CSP (nosniff, no
 * referrer, `X-Frame-Options: DENY`, `Permissions-Policy`, HSTS over https) stays
 * on.
 */
export const IDP_PAGE_HEADERS: SecurityHeadersOptions = {
  contentSecurityPolicy: pagePolicy(),
};

/** Only the logout landing runs a script, and only that page mints a nonce. */
function scriptDirective(scriptNonce?: string): string {
  return scriptNonce ? `script-src 'self' 'nonce-${scriptNonce}'` : "script-src 'self'";
}
