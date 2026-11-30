import type { INestApplication } from '@nestjs/common';
import { rmSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { trustedProxy } from '../src/config/trusted-proxy.js';
import { OidcService } from '../src/oidc/oidc.service.js';
import { UsersService } from '../src/users/users.service.js';

const TEST_DB = join(import.meta.dirname, 'test-idp-proxy.db');
const TEST_KEYS = join(import.meta.dirname, 'test-idp-proxy-keys.json');
const PASSWORD = 'fixture-password-not-a-secret';
const SESSION_COOKIE = 'idp_session';

process.env.DB_PATH = TEST_DB;
process.env.KEYS_PATH = TEST_KEYS;

describe('Trusted proxy (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    rmSync(TEST_DB, { force: true });
    rmSync(TEST_KEYS, { force: true });
    delete process.env.TRUST_PROXY;
    delete process.env.APP_DEV_SKIP_ACCESS_GATE;
    const { createApp } = await import('../src/app.factory.js');
    app = await createApp();
    await app.init();
    await app.get(UsersService).createUser('proxy-user', PASSWORD);
    await app.get(UsersService).createUser('spoof-target', PASSWORD);
  });

  afterAll(async () => {
    await app.close();
    rmSync(TEST_DB, { force: true });
    rmSync(TEST_KEYS, { force: true });
  });

  it('is off by default and needs an explicit flag', () => {
    expect(trustedProxy({})).toBe(false);
    expect(trustedProxy({ TRUST_PROXY: '' })).toBe(false);
    expect(trustedProxy({ TRUST_PROXY: '0' })).toBe(false);
    expect(trustedProxy({ TRUST_PROXY: 'false' })).toBe(false);
    expect(trustedProxy({ TRUST_PROXY: '1' })).toBe(true);
    expect(trustedProxy({ TRUST_PROXY: 'true' })).toBe(true);
  });

  it('leaves the provider trusting the socket, not a forwarded header', () => {
    expect(app.get(OidcService).provider().proxy).toBe(false);
  });

  it('cannot be told it is on https by a spoofed X-Forwarded-Proto', async () => {
    const res = await request(app.getHttpServer())
      .post('/login')
      .type('form')
      .set('X-Forwarded-Proto', 'http')
      .set('X-Forwarded-For', '203.0.113.9')
      .send({ username: 'proxy-user', password: PASSWORD })
      .expect(200);

    const setCookie = res.headers['set-cookie'] as unknown as string[];
    const sessionCookie = setCookie.find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`));
    expect(sessionCookie).toBeDefined();
    // The header is a claim, not a decision: with the flag off, the cookie's
    // Secure attribute still comes from the deployment mode, never from what
    // the caller said about the connection.
    expect(sessionCookie).toContain('Secure');
  });

  it('cannot buy a fresh lockout bucket with a spoofed address', async () => {
    const login = (forwardedFor: string) =>
      request(app.getHttpServer())
        .post('/login')
        .type('form')
        .set('X-Forwarded-For', forwardedFor)
        .send({ username: 'spoof-target', password: 'not-the-password' });

    // Three failures, each claiming a different address. If the claim were
    // believed they would be three separate buckets and the fourth try would be
    // free; instead the socket address keys the ledger, so the pair is locked.
    await login('203.0.113.1').expect(401);
    await login('203.0.113.2').expect(401);
    await login('203.0.113.3').expect(401);

    const blocked = await login('203.0.113.4');
    expect(blocked.status).toBe(429);
  });
});
