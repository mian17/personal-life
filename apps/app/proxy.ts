import { NextResponse, type NextRequest } from 'next/server';
import {
  CONTENT_SECURITY_POLICY_HEADER,
  SCRIPT_NONCE_HEADER,
  contentSecurityPolicy,
  newScriptNonce,
} from '@/lib/auth/csp-nonce';
import { SESSION_COOKIE } from '@/lib/auth/cookies';
import { sessionStore } from '@/lib/auth/session-store';
import { decideGate } from '@/lib/auth/gate';
import { absoluteUrl } from '@/lib/auth/origin';
import { trustsForwardedHeaders } from '@/lib/auth/env';
import {
  allowsSharedBucket,
  bucketChargeFor,
  clientAddressFrom,
  rateLimiter,
  type RateLimitRule,
} from '@/lib/auth/rate-limit';

/**
 * Four concerns run here, cheapest first:
 *
 *  0. RATE — an exhausted bucket is answered with 429 before anything else is
 *     read (`lib/auth/rate-limit.ts`). `/auth/*` is unauthenticated, so that is
 *     the bucket an anonymous client can aim at; writes cost real work. Each
 *     caller spends its own bucket, keyed on the address it reports, so a flood
 *     spends the flood's budget and never the owner's.
 *  1. ACCESS (Tailscale) — unchanged semantics: only the owner's device may
 *     reach the app. It never establishes identity. Forwarded headers say who the
 *     caller is only when `TRUST_PROXY` says a proxy set them, so without the flag
 *     this gate reads nothing the client sent and identity is the only gate left.
 *  2. IDENTITY (IdP) — a valid app session (from the Task 7 code+PKCE flow) is
 *     required; otherwise the user is sent to start the login dance. Identity
 *     comes only from the IdP-backed session.
 *  3. HEADERS — the CSP is emitted on the response that carries a document, here
 *     rather than in `next.config.mjs`, because its `script-src` names a nonce
 *     that does not exist until a request does.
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
  // The one question the header trust turns on: is there a proxy in front of this
  // process, or is the caller describing itself? Unset — the default — means
  // nothing below reads a forwarded header as fact. The limiter reads the reported
  // address either way: a bucket key is not an access decision, and one bucket for
  // every anonymous caller is how one attacker holds the login door.
  const trustForwardedHeaders = trustsForwardedHeaders();

  // The single dev-stack switch: it skips the ACCESS gate here and is passed as
  // the cookie `secure` flag by every route handler that writes one. Set ONLY on
  // a dev command line (`dev`, `dev:build`), never in a deployed service's
  // environment — a leaked flag would drop the Tailscale gate (identity stays).
  const devStack = process.env.APP_DEV_SKIP_ACCESS_GATE === '1';

  const bucketDecision = bucketChargeFor({
    pathname: req.nextUrl.pathname,
    method: req.method,
    validSessionId: session?.id,
    clientAddress: clientAddressFrom(req.headers.get('x-forwarded-for')),
    localStack: allowsSharedBucket(),
  });
  if (bucketDecision.kind === 'refuse') return unattributable();
  if (
    bucketDecision.kind === 'spend' &&
    (await rateLimiter.spend(bucketDecision.key, bucketDecision.rule)) === 'blocked'
  ) {
    return tooManyRequests(bucketDecision.rule);
  }

  const decision = decideGate({
    accessGate: !devStack,
    trustForwardedHeaders,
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
  return serveDocument(req);
}

/**
 * Hand the request on under this response's policy. The nonce rides both ways on
 * purpose: the request header is what `layout.tsx` reads to stamp its inline
 * script, and the response header is what the browser enforces. Next parses the
 * CSP header from the request too, so the scripts it emits carry the same nonce.
 */
function serveDocument(req: NextRequest): NextResponse {
  const scriptNonce = newScriptNonce();
  const policy = contentSecurityPolicy(scriptNonce);

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set(SCRIPT_NONCE_HEADER, scriptNonce);
  requestHeaders.set(CONTENT_SECURITY_POLICY_HEADER, policy);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set(CONTENT_SECURITY_POLICY_HEADER, policy);
  return response;
}

/** The one answer an exhausted bucket gets; `Retry-After` is the whole window, in seconds. */
function tooManyRequests(rule: RateLimitRule): NextResponse {
  return new NextResponse('Too Many Requests', {
    status: 429,
    headers: { 'Retry-After': String(Math.ceil(rule.windowMs / 1000)) },
  });
}

/**
 * The answer to a request a deployment cannot attribute: no proved session, and no
 * address reported. 503 rather than a shared bucket — the shared bucket is exactly
 * what let one caller spend another's budget — and a status no one plans for, so a
 * deployment that lost its proxy is noticed on its first request.
 */
function unattributable(): NextResponse {
  return new NextResponse('Service Unavailable: no client address to rate-limit on', {
    status: 503,
  });
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
