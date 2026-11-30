import { randomBytes } from 'node:crypto';

/**
 * One nonce, two headers: `proxy.ts` sets both from the value it minted,
 * `layout.tsx` reads the first back to stamp its inline script, and the browser is
 * given the second to check that stamp. Next parses the nonce out of the CSP
 * header itself and signs the scripts it emits, so the app's inline theme script
 * is the only one either side has to name.
 */
export const SCRIPT_NONCE_HEADER = 'x-nonce';
export const CONTENT_SECURITY_POLICY_HEADER = 'Content-Security-Policy';

/**
 * 128 random bits, base64: the encoding the CSP grammar accepts, and enough space
 * that guessing this response's value is not a strategy.
 */
export function newScriptNonce(): string {
  return randomBytes(16).toString('base64');
}

/**
 * The policy every response of this app lives under. `script-src` names exactly
 * one inline script — this response's, through the nonce. The directives that
 * close the exfiltration channels are unchanged: no off-origin script, style,
 * image, media, font or connection, no plugin or object embedding, no base-uri
 * rewrite to move a same-origin script, no cross-origin form post, no framing.
 */
export function contentSecurityPolicy(scriptNonce: string): string {
  return [
    "default-src 'self'",
    `script-src ${scriptSources(scriptNonce)}`,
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
}

/**
 * `next dev` compiles modules with `eval` and its overlay depends on that, so only
 * the development branch allows it. Neither branch needs `'unsafe-inline'`: the
 * nonce is what lets an inline script run.
 */
function scriptSources(scriptNonce: string): string {
  const sources = [`'self'`, `'nonce-${scriptNonce}'`];
  return process.env.NODE_ENV === 'development'
    ? [...sources, `'unsafe-eval'`].join(' ')
    : sources.join(' ');
}
