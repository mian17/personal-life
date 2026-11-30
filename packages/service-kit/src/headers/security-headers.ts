/**
 * The response header set every service ships: a document may load nothing, may
 * not be framed, must not be MIME-sniffed, must not leak a referrer, and gets no
 * camera, microphone or geolocation. An API serves no such need, which is why the
 * default policy is the strict one and relaxing it is the exception a service has
 * to state.
 */
export interface SecurityHeadersOptions {
  /**
   * The documented relaxation hook. A service that also serves browser documents
   * states the policy its pages need; everything else (nosniff, no-referrer,
   * `X-Frame-Options`, `Permissions-Policy`, HSTS) still applies.
   */
  contentSecurityPolicy?: string;
}

/** The slice of a request that decides whether HSTS may be sent. */
export interface SecurityHeadersRequest {
  secure?: boolean;
  protocol?: string;
}

/** The slice of a response the headers are stamped on. */
export interface SecurityHeadersResponse {
  setHeader(name: string, value: string): unknown;
}

/** What `app.use` receives: three arguments, and the response carries the headers. */
export type SecurityHeadersMiddleware = (
  request: SecurityHeadersRequest,
  response: SecurityHeadersResponse,
  next: () => void,
) => void;

/**
 * Stamp the strict defaults on every response, then hand the request on. Called
 * once per application — `createServiceApplication` mounts it before `init()`, so
 * it covers the responses no route or guard produces (404, 401, 500).
 */
export function securityHeaders(options: SecurityHeadersOptions = {}): SecurityHeadersMiddleware {
  const headers = headersFor(options);
  return (request, response, next) => {
    for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
    if (isHttps(request)) {
      response.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  };
}

/** Every header that does not depend on the request, in one readable table. */
function headersFor({ contentSecurityPolicy }: SecurityHeadersOptions): Record<string, string> {
  return {
    'Content-Security-Policy':
      contentSecurityPolicy ?? "default-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };
}

/**
 * HSTS only rides an https response: a browser ignores it over http, and what
 * counts as https behind a load balancer is what `trust proxy` decided, which
 * Express has already resolved into `secure`.
 */
function isHttps(request: SecurityHeadersRequest): boolean {
  return request.secure === true || request.protocol === 'https';
}
