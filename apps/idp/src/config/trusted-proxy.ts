/**
 * Whether a TLS-terminating proxy sits in front of this process, so forwarded
 * headers may be believed.
 *
 * `TRUST_PROXY=1` (or `true`) means yes; unset or anything else means no, which
 * is the safe default. With nothing in front, a caller that can set
 * `X-Forwarded-Proto: https` or `X-Forwarded-For: <anything>` would otherwise
 * pick its own scheme and address, and everything downstream — secure-cookie
 * decisions, per-address rate limits — would read the caller's claim as fact.
 *
 * The name is shared on purpose: the BFF reads the same `TRUST_PROXY` variable,
 * so both ends of the chain agree on whether forwarded headers are real.
 */
export function trustedProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.TRUST_PROXY?.trim();
  return flag === '1' || flag === 'true';
}
