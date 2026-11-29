/**
 * Where a push subscription is allowed to point (F-07).
 *
 * The reminder sweep POSTs the stored `endpoint` from inside the service's own
 * network position, so an unchecked endpoint is a blind SSRF: `@IsUrl()` happily
 * accepts `http://169.254.169.254/latest`, the instance metadata service. The
 * control is therefore not "looks like a URL" but "names a host that actually
 * terminates Web Push" — an allowlist of the real push services.
 *
 * The rule is stated once, here, and enforced twice: `PushSubscribeDto` refuses
 * a non-conforming endpoint before it can be stored, and `WebPushSender`
 * re-checks every stored row, because a row written before this policy existed
 * is still in the table.
 */

/**
 * The hosts the browser vendors terminate Web Push on. An entry is either an
 * exact host, or a `*.`-prefixed domain that admits any subdomain of it — every
 * vendor puts the node in a subdomain (`updates.push.services.mozilla.com`,
 * `wns2-sg2p.notify.windows.com`, `web.push.apple.com`), and none serves the
 * bare apex.
 *
 * Adding an entry is how a new push service gets supported, and it needs the
 * reason: only a host that genuinely terminates push traffic belongs here, or
 * the allowlist becomes the open relay it was added to prevent.
 */
export const PUSH_HOST_ALLOWLIST = [
  'fcm.googleapis.com', // Chrome, Chromium, and Edge on Android (FCM)
  '*.push.services.mozilla.com', // Firefox (autopush)
  '*.notify.windows.com', // Edge on Windows (WNS)
  '*.push.apple.com', // Safari on macOS and iOS (APNs)
] as const;

/**
 * An endpoint judged against the policy. A refusal carries the reason, so the
 * DTO's 400 can say which rule the endpoint broke instead of a bare "invalid".
 */
export type PushEndpointVerdict = { allowed: true } | { allowed: false; reason: string };

/** Judges `endpoint` against the delivery policy. */
export function checkPushEndpoint(endpoint: unknown): PushEndpointVerdict {
  if (typeof endpoint !== 'string') return refused('is not a string');

  const url = asAbsoluteUrl(endpoint);
  if (!url) return refused('is not an absolute URL');
  if (url.protocol !== 'https:') return refused(`must use https, not ${url.protocol}//`);
  if (!hostIsAllowlisted(url.hostname)) return refused(hostIsNotAllowlisted(url.hostname));

  return { allowed: true };
}

/** Parses `endpoint` as an absolute URL, or answers `null` when it is not one. */
function asAbsoluteUrl(endpoint: string): URL | null {
  try {
    return new URL(endpoint);
  } catch {
    return null;
  }
}

/** Whether `host` is one of the allowlisted push-service hosts. */
function hostIsAllowlisted(host: string): boolean {
  return PUSH_HOST_ALLOWLIST.some((pattern) => patternMatchesHost(pattern, host));
}

/**
 * `*` is a subdomain wildcard, not a string prefix: `*.notify.windows.com`
 * admits `wns2-sg2p.notify.windows.com` and refuses `evilnotify.windows.com`,
 * which a bare `endsWith('notify.windows.com')` would have accepted.
 */
function patternMatchesHost(pattern: string, host: string): boolean {
  return pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern;
}

/** The refusal reason for a host no push service owns; names the accepted hosts. */
function hostIsNotAllowlisted(host: string): string {
  return `host ${host} is not an allowlisted push service: ${PUSH_HOST_ALLOWLIST.join(', ')}`;
}

function refused(reason: string): PushEndpointVerdict {
  return { allowed: false, reason };
}
