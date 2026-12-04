import type { INestApplication } from '@nestjs/common';
import { rmSync } from 'fs';
import { join } from 'path';
import request from 'supertest';

const TEST_DB = join(import.meta.dirname, 'test-idp-headers.db');
const TEST_KEYS = join(import.meta.dirname, 'test-idp-headers-keys.json');

process.env.DB_PATH = TEST_DB;
process.env.KEYS_PATH = TEST_KEYS;

/**
 * The policy of a page that runs no script: `script-src 'self'` names no nonce,
 * so an inline script injected into such a page still cannot run.
 */
const SCRIPTLESS_POLICY =
  "default-src 'none'; script-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/** The one page whose document carries an inline script, so the one that mints a nonce. */
const LOGOUT_LANDING = '/logout';

/** Every response the kernel hardens the same way, whichever page answers it. */
const HARDENING_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

/** The responses the IdP produces, including the ones no route answers. */
const RESPONSES: ReadonlyArray<[path: string, status: number]> = [
  ['/login', 200],
  [LOGOUT_LANDING, 200],
  ['/', 302],
  ['/health/ready', 200],
  ['/no-such-route', 404],
];

/** Every response above except the logout landing, which is the one that runs a script. */
const SCRIPTLESS_RESPONSES = RESPONSES.filter(([path]) => path !== LOGOUT_LANDING);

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

  it('carries the hardening headers on every response it produces, answered or not', async () => {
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

  it('holds every page that runs no script to script-src self alone', async () => {
    for (const [path] of SCRIPTLESS_RESPONSES) {
      const res = await request(app.getHttpServer()).get(path);
      expect(`${path} ${res.headers['content-security-policy']}`).toBe(
        `${path} ${SCRIPTLESS_POLICY}`,
      );
    }
  });

  it('accepts the logout landing script by the nonce the page itself carries', async () => {
    const res = await request(app.getHttpServer()).get(LOGOUT_LANDING);
    expect(res.status).toBe(200);

    const servedScriptNonce = res.text.match(/<script nonce="([^"]+)">/)?.[1] ?? '';
    expect(servedScriptNonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);

    const policyNamingTheServedNonce =
      `default-src 'none'; script-src 'self' 'nonce-${servedScriptNonce}'; ` +
      `form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;
    expect(res.headers['content-security-policy']).toBe(policyNamingTheServedNonce);
  });
});
