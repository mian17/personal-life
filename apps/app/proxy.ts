import { NextResponse, type NextRequest } from 'next/server';
import { SESSION_COOKIE } from '@/lib/auth/cookies';
import { sessionStore } from '@/lib/auth/session-store';
import { decideGate } from '@/lib/auth/gate';
import { absoluteUrl } from '@/lib/auth/origin';
import { bucketChargeFor, rateLimiter, type RateLimitRule } from '@/lib/auth/rate-limit';

/**
 * Three concerns run here, cheapest first:
 *
 *  0. RATE — an exhausted bucket is answered with 429 before anything else is
 *     read (`lib/auth/rate-limit.ts`). `/auth/*` is unauthenticated, so that is
 *     the bucket an anonymous client can aim at; writes cost real work.
 *  1. ACCESS (Tailscale) — unchanged semantics: only the owner's device may
 *     reach the app. It never establishes identity.
 *  2. IDENTITY (IdP) — a valid app session (from the Task 7 code+PKCE flow) is
 *     required; otherwise the user is sent to start the login dance. Identity
 *     comes only from the IdP-backed session.
 *
 * Runs on the Node.js runtime. With `REDIS_URL` unset it reads the same
 * in-process session store the callback route writes to (they share
 * `globalThis`, not module scope); with it set both go through one shared Redis.
 *
 * ⚠️ `sessionStore.get` is a `MaybePromise` — with a Redis store it returns a
 * Promise. The `await` below is load-bearing for security: `Boolean(promise)` is
 * always `true`, so a bare `Boolean(sessionStore.get(...))` would pass every
 * unauthenticated request. `middleware.test.ts` pins “no session → login”.
 *
 * The login redirect carries the requested path as `returnTo` when it is safe to
 * resume (a GET navigation outside `/api/*`); the value is validated downstream
 * by `sanitizeReturnTo`, so it can never move the browser off-origin.
 */
export async function proxy(req: NextRequest) {
  const session = await sessionStore.get(req.cookies.get(SESSION_COOKIE)?.value);
  const hasValidSession = Boolean(session);

  const charge = bucketChargeFor({
    pathname: req.nextUrl.pathname,
    method: req.method,
    validSessionId: session?.id,
  });
  if (charge && (await rateLimiter.spend(charge.key, charge.rule)) === 'blocked') {
    return tooManyRequests(charge.rule);
  }

  // The single dev-stack switch: it skips the ACCESS gate here and is passed as
  // the cookie `secure` flag by every route handler that writes one. Set ONLY on
  // a dev command line (`dev`, `dev:build`), never in a deployed service's
  // environment — a leaked flag would drop the Tailscale gate (identity stays).
  const devStack = process.env.APP_DEV_SKIP_ACCESS_GATE === '1';

  const decision = decideGate({
    accessGate: !devStack,
    pathname: req.nextUrl.pathname,
    hasForwardedHost: req.headers.has('x-forwarded-host'),
    tailscaleLogin: req.headers.get('tailscale-user-login'),
    ownerLogin: process.env.OWNER_LOGIN,
    hasValidSession,
  });

  if (decision === 'forbidden') {
    return new NextResponse('Forbidden', { status: 403 });
  }
  if (decision === 'redirect-login') {
    // Built on the request's external origin, canonicalized to `localhost`. Next
    // emits this as a *relative* Location once its loopback rewrite makes the hop
    // same-origin, so it does NOT move the browser between spellings —
    // `/auth/login` performs that hop itself, before writing the attempt cookie.
    const login = absoluteUrl(req, '/auth/login');
    // Resume where the user was headed, but only for a safe navigation: a GET to
    // a page (not a POST-only BFF route), and never for API calls.
    if (req.method === 'GET' && !req.nextUrl.pathname.startsWith('/api/')) {
      login.searchParams.set('returnTo', `${req.nextUrl.pathname}${req.nextUrl.search}`);
    }
    return NextResponse.redirect(login);
  }
  return NextResponse.next();
}

/** The one answer an exhausted bucket gets; `Retry-After` is the whole window, in seconds. */
function tooManyRequests(rule: RateLimitRule): NextResponse {
  return new NextResponse('Too Many Requests', {
    status: 429,
    headers: { 'Retry-After': String(Math.ceil(rule.windowMs / 1000)) },
  });
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
