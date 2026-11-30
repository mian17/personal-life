import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import { pagePolicy } from './page-policy.js';

/**
 * 128 random bits, base64: the encoding a CSP nonce is written in, and enough
 * space that guessing this response's value is not a strategy.
 */
export function newNonce(): string {
  return randomBytes(16).toString('base64');
}

/**
 * Publish `scriptNonce` on the response that will carry it — the CSP header
 * naming it, and `res.locals.cspNonce` for anything that reads the response back.
 * The page is rendered from the same value, so the header and the script's
 * attribute cannot disagree.
 */
export function publishNonce(res: Response, scriptNonce: string): void {
  res.locals.cspNonce = scriptNonce;
  res.setHeader('Content-Security-Policy', pagePolicy(scriptNonce));
}
