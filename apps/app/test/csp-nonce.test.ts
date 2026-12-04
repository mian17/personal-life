import { NextRequest } from 'next/server';

const mockGet = jest.fn();

jest.mock('@/lib/auth/session-store', () => ({
  sessionStore: { get: (id: string | undefined) => mockGet(id) },
}));

import { proxy } from '../proxy';
import { SESSION_COOKIE } from '@/lib/auth/cookies';
import {
  CONTENT_SECURITY_POLICY_HEADER,
  SCRIPT_NONCE_HEADER,
  contentSecurityPolicy,
} from '@/lib/auth/csp-nonce';

/**
 * The nonce's two halves meet on a rendered page: the CSP header the browser
 * enforces, and the attribute the layout stamps on the inline script. Rendering
 * that page here would need a server, so the test pins the same pair one hop
 * earlier — from one `proxy()` call, the CSP response header, and the request
 * header Next turns into the one `layout.tsx` reads back. Both assertions below
 * read a single response, so a header and a stamp that disagree fail here.
 */
function signedInRequest(): NextRequest {
  return new NextRequest('http://localhost/', {
    headers: { cookie: `${SESSION_COOKIE}=sess-1` },
  });
}

function policyOf(response: Response): string {
  return response.headers.get(CONTENT_SECURITY_POLICY_HEADER) ?? '';
}

function scriptDirective(policy: string): string {
  const directive = policy
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('script-src'));
  return directive ?? '';
}

function nonceIn(policy: string): string {
  return policy.match(/'nonce-([^']+)'/)?.[1] ?? '';
}

/** The request header Next forwards to the app, named for an overridden one. */
function forwardedHeader(response: Response, header: string): string | null {
  return response.headers.get(`x-middleware-request-${header}`);
}

describe('Content-Security-Policy nonce', () => {
  beforeEach(() => mockGet.mockResolvedValue({ id: 'sess-1', subject: 'me' }));

  it('allows the inline script by nonce, never by unsafe-inline', async () => {
    const policy = policyOf(await proxy(signedInRequest()));

    expect(scriptDirective(policy)).toBe(`script-src 'self' 'nonce-${nonceIn(policy)}'`);
    expect(scriptDirective(policy)).not.toContain('unsafe-inline');
  });

  it('hands the layout the very nonce the header names', async () => {
    const response = await proxy(signedInRequest());
    const policy = policyOf(response);

    expect(forwardedHeader(response, SCRIPT_NONCE_HEADER)).toBe(nonceIn(policy));
    // Next parses this one to sign the scripts it emits itself.
    expect(forwardedHeader(response, CONTENT_SECURITY_POLICY_HEADER)).toBe(policy);
  });

  it('mints a new nonce for every response', async () => {
    const first = nonceIn(policyOf(await proxy(signedInRequest())));
    const second = nonceIn(policyOf(await proxy(signedInRequest())));

    expect(first).not.toBe(second);
    // 16 bytes, base64: 24 characters, all of them legal in a CSP source.
    expect(first).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });

  it('leaves every channel that could exfiltrate closed', async () => {
    const policy = policyOf(await proxy(signedInRequest()));

    expect(policy).toBe(contentSecurityPolicy(nonceIn(policy)));
    for (const directive of [
      "default-src 'self'",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ]) {
      expect(policy).toContain(directive);
    }
    expect(policy).not.toContain('unsafe-eval');
  });
});
