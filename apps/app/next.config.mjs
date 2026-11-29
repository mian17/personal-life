/**
 * The policy is chosen once, at build time, from `NODE_ENV`. `next dev` compiles
 * modules with `eval` and its overlay depends on that, so only the development
 * branch allows it; a production bundle must not.
 */
const scriptSources =
  process.env.NODE_ENV === 'development'
    ? "'self' 'unsafe-inline' 'unsafe-eval'"
    : "'self' 'unsafe-inline'";

/**
 * Why `'unsafe-inline'` and not a nonce: a static header describes every response
 * in advance and cannot carry a per-request value. The root layout's inline theme
 * script (`app/layout.tsx`) reads `localStorage` before first paint, and Next's
 * own bootstrap scripts are inline too, so a nonce-less policy cannot ship
 * without this allowance. It is a documented ceiling, not a preference: the
 * upgrade path is a nonce minted in `proxy.ts` and read by the layout.
 *
 * Everything else is closed: no off-origin script, style, image or connection,
 * no plugin/object embedding, no base-uri rewrite to move same-origin scripts,
 * no cross-origin form post, and no framing (X-Frame-Options says it too).
 */
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src ${scriptSources}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Applied to every route. HSTS is a browser instruction over HTTPS only, so a
 * loopback http dev run ignores it; `preload` is deliberately absent because
 * joining the preload list outlives a deploy and is a human decision.
 */
const securityHeaders = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'X-Frame-Options', value: 'DENY' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  transpilePackages: [
    '@life/shared',
    '@life/ui',
    '@life/app-kit',
    '@life/nutrition',
    '@life/pomodoro',
  ],
  experimental: {
    serverActions: {
      /**
       * Next's 1 MB default is under a phone capture (2–5 MB); the number is not
       * ours — `JSON_BODY_LIMIT` in `apps/meal-service/src/app.factory.ts` owns it,
       * and equal values make that cap bind first (base64 is a third larger).
       * `test/server-action-body-limit.test.ts` fails if the two drift.
       */
      bodySizeLimit: '8mb',
    },
  },
  /** The headers every response carries; nothing here needs a request to decide. */
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
