import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { TOO_MANY_REQUESTS_MESSAGE, RateLimitGuard } from '@life/service-kit';
import { rmSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { INTERACTION_BUDGET, LOGIN_BUDGET, TOKEN_BUDGET } from '../src/limits/request-budgets.js';
import { InteractionController } from '../src/login/interaction.controller.js';
import { LoginController } from '../src/login/login.controller.js';
import { FAILURES_BEFORE_LOCKOUT } from '../src/login/password-gate.js';
import { UsersService } from '../src/users/users.service.js';

const TEST_DB = join(import.meta.dirname, 'test-idp-limits.db');
const TEST_KEYS = join(import.meta.dirname, 'test-idp-limits-keys.json');
const PASSWORD = 'fixture-password-not-a-secret';

process.env.DB_PATH = TEST_DB;
process.env.KEYS_PATH = TEST_KEYS;

describe('IdP credential and token budgets (e2e)', () => {
  let app: INestApplication;

  const server = () => app.getHttpServer();

  beforeAll(async () => {
    rmSync(TEST_DB, { force: true });
    rmSync(TEST_KEYS, { force: true });
    const { createApp } = await import('../src/app.factory.js');
    app = await createApp();
    await app.init();
    const users = app.get(UsersService);
    await users.createUser('alice', PASSWORD);
    await users.createUser('bob', PASSWORD);
  });

  afterAll(async () => {
    await app.close();
    rmSync(TEST_DB, { force: true });
    rmSync(TEST_KEYS, { force: true });
  });

  const login = (username: string, password: string) =>
    request(server()).post('/login').type('form').send({ username, password });

  it('locks one username at one address out on its fourth submission', async () => {
    const wrong = 'not-the-password';
    for (let attempt = 0; attempt < FAILURES_BEFORE_LOCKOUT; attempt += 1) {
      await login('alice', wrong).expect(401);
    }

    // The ledger trips before the hash is spent, so the correct password is
    // refused exactly like a wrong one — the attempt is what is blocked.
    const blocked = await login('alice', PASSWORD);
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('leaves another account at the same address free to sign in', async () => {
    await login('bob', PASSWORD).expect(200);
  });

  it('mounts a credential budget on the login form and the interaction form', async () => {
    const loginGuards = guardsOn(LoginController.prototype.login);
    const interactionGuards = guardsOn(InteractionController.prototype.submit);
    expect(loginGuards).toHaveLength(1);
    expect(interactionGuards).toHaveLength(1);

    // Each guard spends its own fresh window on its own address, so the numbers
    // asserted are the ones the routes carry rather than a shared counter.
    expect(await acceptedBeforeRefusal(loginGuards[0], '198.51.100.7', LOGIN_BUDGET.max)).toBe(
      LOGIN_BUDGET.max,
    );
    expect(
      await acceptedBeforeRefusal(interactionGuards[0], '198.51.100.8', INTERACTION_BUDGET.max),
    ).toBe(INTERACTION_BUDGET.max);
  });

  it('refuses the token endpoint past its window budget', async () => {
    for (let exchange = 0; exchange < TOKEN_BUDGET.max; exchange += 1) {
      const spent = await request(server()).post('/token').type('form').send({});
      expect(spent.status).not.toBe(429);
    }

    const refused = await request(server()).post('/token').type('form').send({});
    expect(refused.status).toBe(429);
    expect(refused.text).toBe(TOO_MANY_REQUESTS_MESSAGE);
  });
});

/** The guard instances `@UseGuards` attached to one handler. */
function guardsOn(handler: unknown): RateLimitGuard[] {
  const guards = Reflect.getMetadata(GUARDS_METADATA, handler as object) as unknown;
  return (guards ?? []) as RateLimitGuard[];
}

/**
 * How many calls the guard accepts for one address before refusing. Passes a
 * limit of `max` and fails loudly if the guard never refuses, so a guard wired
 * with a looser budget cannot slip through as a passing test.
 */
async function acceptedBeforeRefusal(
  guard: RateLimitGuard,
  address: string,
  limit: number,
): Promise<number> {
  for (let attempt = 1; attempt <= limit + 1; attempt += 1) {
    try {
      await guard.canActivate(requestFrom(address));
    } catch {
      return attempt - 1;
    }
  }
  throw new Error(`the guard accepted ${limit + 1} requests for one address`);
}

/** Only the slice `RateLimitGuard` reads, so the test needs no HTTP server. */
function requestFrom(address: string): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ ip: address }) }),
  } as unknown as ExecutionContext;
}
