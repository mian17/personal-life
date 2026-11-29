import type { INestApplication } from '@nestjs/common';
import { rmSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { IDP_PAGE_HEADERS } from '../src/config/page-policy.js';

const TEST_DB = join(import.meta.dirname, 'test-idp-headers.db');
const TEST_KEYS = join(import.meta.dirname, 'test-idp-headers-keys.json');

process.env.DB_PATH = TEST_DB;
process.env.KEYS_PATH = TEST_KEYS;

/** Every header the kernel stamps, as these pages must carry it. */
const HARDENING_HEADERS: Record<string, string> = {
  'content-security-policy': IDP_PAGE_HEADERS.contentSecurityPolicy!,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

/** The responses the IdP produces, including the ones no route answers. */
const RESPONSES: ReadonlyArray<[path: string, status: number]> = [
  ['/login', 200],
  ['/logout', 200],
  ['/', 302],
  ['/health/ready', 200],
  ['/no-such-route', 404],
];

describe('Security headers (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    rmSync(TEST_DB, { force: true });
    rmSync(TEST_KEYS, { force: true });
    const { createApp } = await import('../src/app.factory.js');
    app = await createApp();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    rmSync(TEST_DB, { force: true });
    rmSync(TEST_KEYS, { force: true });
  });

  it('carries the policy on the sign-in, home and logout pages', async () => {
    for (const [path, expectedStatus] of RESPONSES) {
      const res = await request(app.getHttpServer()).get(path);
      expect(res.status).toBe(expectedStatus);
      for (const [name, value] of Object.entries(HARDENING_HEADERS)) {
        expect(`${path} ${name}: ${res.headers[name]}`).toBe(`${path} ${name}: ${value}`);
      }
      // Plain http in this test: HSTS would be a lie, and the kernel only sends
      // it on a connection it knows is secure.
      expect(res.headers['strict-transport-security']).toBeUndefined();
    }
  });

  it('lets the pages do the one thing they need and nothing more', () => {
    const policy = IDP_PAGE_HEADERS.contentSecurityPolicy!;
    // The logout landing auto-submits with an inline script.
    expect(policy).toContain("script-src 'unsafe-inline'");
    // The sign-in and sign-out forms post back to this origin.
    expect(policy).toContain("form-action 'self'");
    // Everything else stays shut: no external script, style, image or frame.
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
  });
});
