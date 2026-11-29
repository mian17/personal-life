import type { INestApplication } from '@nestjs/common';
import { createHash } from 'crypto';
import { rmSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { SESSION_COOKIE } from '../src/login/cookies.js';
import { ACCESS_TOKEN_TTL_S } from '../src/oidc/access-token.policy.js';
import {
  GRANT_TTL_S,
  REFRESH_TOKEN_TTL_S,
  SESSION_TTL_S,
} from '../src/oidc/refresh-token.policy.js';
import { Session } from '../src/sessions/session.entity.js';
import {
  SESSION_IDLE_TTL_MS,
  SESSION_TTL_MS,
  SessionsService,
} from '../src/sessions/sessions.service.js';
import { User } from '../src/users/user.entity.js';
import { UsersService } from '../src/users/users.service.js';

const TEST_DB = join(import.meta.dirname, 'test-idp-lifetime.db');
const TEST_KEYS = join(import.meta.dirname, 'test-idp-lifetime-keys.json');
const PASSWORD = 'fixture-password-not-a-secret';
const HOUR_S = 60 * 60;
const DAY_S = 24 * HOUR_S;

process.env.DB_PATH = TEST_DB;
process.env.KEYS_PATH = TEST_KEYS;

describe('Session and token lifetimes (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let sessions: SessionsService;

  beforeAll(async () => {
    rmSync(TEST_DB, { force: true });
    rmSync(TEST_KEYS, { force: true });
    const { createApp } = await import('../src/app.factory.js');
    app = await createApp();
    await app.init();
    dataSource = app.get(DataSource);
    sessions = app.get(SessionsService);
    await app.get(UsersService).createUser('lifetime-user', PASSWORD);
  });

  afterAll(async () => {
    await app.close();
    rmSync(TEST_DB, { force: true });
    rmSync(TEST_KEYS, { force: true });
  });

  it('states the hardened lifetimes', () => {
    expect(SESSION_TTL_MS).toBe(12 * HOUR_S * 1000);
    expect(SESSION_IDLE_TTL_MS).toBe(30 * 60 * 1000);
    expect(SESSION_TTL_S).toBe(12 * HOUR_S);
    expect(REFRESH_TOKEN_TTL_S).toBe(7 * DAY_S);
    expect(GRANT_TTL_S).toBe(7 * DAY_S);
    expect(ACCESS_TOKEN_TTL_S).toBe(600);
  });

  it('ends a session that sat idle past the idle window', async () => {
    const token = await newSession();
    await homeWith(token).expect(200);

    await ageSession(token, { lastSeenAt: new Date(Date.now() - SESSION_IDLE_TTL_MS - 1_000) });

    await homeWith(token).expect(302).expect('Location', '/login');
    expect(await sessions.findValid(token)).toBeNull();
  });

  it('ends a session at its absolute cap even when it was used a moment ago', async () => {
    const token = await newSession();
    await homeWith(token).expect(200);

    await ageSession(token, { expiresAt: new Date(Date.now() - 1_000) });

    await homeWith(token).expect(302).expect('Location', '/login');
  });

  it('slides the idle window on use without ever moving the absolute cap', async () => {
    const token = await newSession();
    const created = await sessionRow(token);

    await homeWith(token).expect(200);
    const used = await sessionRow(token);

    expect(used.expiresAt.getTime()).toBe(created.expiresAt.getTime());
    expect(used.lastSeenAt.getTime()).toBeGreaterThanOrEqual(created.lastSeenAt.getTime());
    // The cap is a real twelve hours from creation, not a window that every
    // request quietly renews.
    expect(used.expiresAt.getTime() - Date.now()).toBeGreaterThan(SESSION_TTL_MS - 60_000);
  });

  async function newSession(): Promise<string> {
    const user = await dataSource
      .getRepository(User)
      .findOneByOrFail({ username: 'lifetime-user' });
    return sessions.create(user);
  }

  async function ageSession(token: string, patch: Partial<Session>): Promise<void> {
    await dataSource
      .getRepository(Session)
      .update({ tokenHash: hashOf(token) }, patch as Partial<Session>);
  }

  async function sessionRow(token: string): Promise<Session> {
    return dataSource.getRepository(Session).findOneByOrFail({ tokenHash: hashOf(token) });
  }

  function homeWith(token: string) {
    return request(app.getHttpServer()).get('/').set('Cookie', `${SESSION_COOKIE}=${token}`);
  }
});

/** Same digest the service stores, so a test can find the row it just created. */
function hashOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
