import type { SecurityHeadersOptions } from '@life/service-kit';

/**
 * The header policy the IdP's own documents live under.
 *
 * The kernel default (`default-src 'none'; frame-ancestors 'none'`) is written
 * for an API that serves no document, and it would break this service's pages:
 * the logout landing auto-submits with an inline `<script>`, and the sign-in
 * and home forms post back to this origin. So the policy names exactly those two
 * allowances and nothing else — the pages load no external asset, no style, no
 * image and no frame. Everything the kernel adds beside the CSP (nosniff, no
 * referrer, `X-Frame-Options: DENY`, `Permissions-Policy`, HSTS over https)
 * stays on.
 */
export const IDP_PAGE_HEADERS: SecurityHeadersOptions = {
  contentSecurityPolicy:
    "default-src 'none'; script-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};
