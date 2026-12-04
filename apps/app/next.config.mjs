/**
 * Applied to every route. HSTS is a browser instruction over HTTPS only, so a
 * loopback http dev run ignores it; `preload` is deliberately absent because
 * joining the preload list outlives a deploy and is a human decision.
 *
 * No `Content-Security-Policy` lives here: a header table is built once, and the
 * policy's `script-src` names a nonce that belongs to one response. `proxy.ts`
 * emits it per request, from `lib/auth/csp-nonce.ts`.
 */
const securityHeaders = [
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
