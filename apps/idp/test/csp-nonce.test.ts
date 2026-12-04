import type { Response } from 'express';
import { IDP_PAGE_HEADERS, pagePolicy } from '../src/config/page-policy.js';
import { newNonce, publishNonce } from '../src/config/csp-nonce.js';
import { homePage, loginPage, logoutPage } from '../src/login/login.view.js';

/** The slice of an express response `publishNonce` writes to. */
function recordingResponse() {
  const headers = new Map<string, string>();
  return {
    headers,
    locals: {} as Record<string, unknown>,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
  };
}

function asResponse(response: ReturnType<typeof recordingResponse>): Response {
  return response as unknown as Response;
}

function nonceInPolicy(policy: string): string {
  return policy.match(/'nonce-([^']+)'/)?.[1] ?? '';
}

function nonceOnScript(page: string): string {
  return page.match(/<script nonce="([^"]+)">/)?.[1] ?? '';
}

describe('the IdP page nonce', () => {
  it('names the nonce in script-src and drops unsafe-inline', () => {
    const policy = pagePolicy('dGVzdC1ub25jZQ==');

    expect(policy).toBe(
      "default-src 'none'; script-src 'self' 'nonce-dGVzdC1ub25jZQ=='; form-action 'self'; " +
        "base-uri 'none'; frame-ancestors 'none'",
    );
    expect(policy).not.toContain('unsafe-inline');
  });

  it('names no nonce on a page that runs no script', () => {
    expect(pagePolicy()).toContain("script-src 'self'");
    expect(pagePolicy()).not.toContain('nonce-');
    // What the kernel stamps on every response before a page mints its own.
    expect(IDP_PAGE_HEADERS.contentSecurityPolicy).toBe(pagePolicy());
  });

  it('mints 128 fresh random bits per response', () => {
    const first = newNonce();

    expect(first).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(newNonce()).not.toBe(first);
  });

  it('puts one nonce on the header and on the page that response serves', () => {
    const response = recordingResponse();
    const scriptNonce = newNonce();
    publishNonce(asResponse(response), scriptNonce);
    const page = logoutPage(scriptNonce);

    expect(nonceOnScript(page)).toBe(scriptNonce);
    expect(nonceInPolicy(response.headers.get('content-security-policy') ?? '')).toBe(
      nonceOnScript(page),
    );
    expect(response.locals.cspNonce).toBe(scriptNonce);
  });

  it('ships no inline script on the pages that need none', () => {
    expect(loginPage()).not.toContain('<script');
    expect(homePage('me')).not.toContain('<script');
  });
});
