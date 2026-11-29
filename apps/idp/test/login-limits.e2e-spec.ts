import { jest } from '@jest/globals';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { TOO_MANY_REQUESTS_MESSAGE, RateLimitGuard } from '@life/service-kit';
import { rmSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { INTERACTION_BUDGET, LOGIN_BUDGET, TOKEN_BUDGET } from '../src/limits/request-budgets.js';
import { InteractionController } from '../src/login/interaction.controller.js';
import { LoginController } from '../src/login/login.controller.js';
import {
  ACCOUNT_WINDOW_MS,
  ATTEMPTS_PER_ACCOUNT_WINDOW,
} from '../src/login/account-attempt-budget.js';
import {
  FAILURES_BEFORE_LOCKOUT,
  LOCKED_OUT_MESSAGE,
  PasswordGate,
  type PasswordVerdict,
} from '../src/login/password-gate.js';
import { OidcService } from '../src/oidc/oidc.service.js';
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
    await users.createUser('carol', PASSWORD);
    await users.createUser('dana', PASSWORD);
    await users.createUser('erin', PASSWORD);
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

  it('lets the owner back in after one wrong password', async () => {
    const attempt = await app
      .get(PasswordGate)
      .attempt('dana', 'not-the-password', '198.51.100.61');
    expect(attempt).toEqual({ kind: 'rejected' });

    await login('dana', PASSWORD).expect(200);
  });

  it('refuses a brand-new address once the account window is spent', async () => {
    const passwords = app.get(PasswordGate);
    await spendAccountWindow(passwords, 'carol');

    // Each address above was new to the pair ledger, so a rotation-only bound
    // would hand this one three more guesses. It hands out none: the account is
    // what is closed, and the hash is never spent.
    const verifyPassword = jest.spyOn(app.get(UsersService), 'verifyPassword');
    const refused = await passwords.attempt('carol', 'not-the-password', '198.51.100.99');
    expect(verifyPassword).not.toHaveBeenCalled();
    verifyPassword.mockRestore();

    expect(retryAfterOf(refused)).toBeGreaterThan(0);
    expect(retryAfterOf(refused)).toBeLessThanOrEqual(ACCOUNT_WINDOW_MS / 1000);

    // Knocking again on another untouched address cannot buy a longer wait, so
    // the denial an attacker can inflict stays one window wide.
    const knockingAgain = await passwords.attempt('carol', 'not-the-password', '198.51.100.98');
    expect(retryAfterOf(knockingAgain)).toBeLessThanOrEqual(retryAfterOf(refused));
  });

  it('holds the interaction form to the same account budget', async () => {
    const passwords = app.get(PasswordGate);
    await spendAccountWindow(passwords, 'erin');

    // The socket address has never failed for this account, so only the account
    // window can refuse the submission — and it refuses before the provider is
    // asked anything or a hash is spent.
    const provider = jest.spyOn(app.get(OidcService), 'provider').mockReturnValue({
      interactionDetails: async () => ({ prompt: { name: 'login' } }),
    } as unknown as ReturnType<OidcService['provider']>);

    const refused = await request(server())
      .post('/interaction/anything')
      .type('form')
      .send({ username: 'erin', password: PASSWORD });
    provider.mockRestore();

    expect(refused.status).toBe(429);
    expect(refused.text).toBe(LOCKED_OUT_MESSAGE);
    expect(refused.headers['retry-after']).toBeDefined();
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
 * Spends one account's whole window the way an attacker holding an address pool
 * would: a fresh address every time, each giving up exactly the free failures
 * the pair ledger allows, and the account counting every one of them.
 */
async function spendAccountWindow(passwords: PasswordGate, username: string): Promise<void> {
  const wrongPassword = 'not-the-password';
  let addressesUsed = 0;
  let failuresSpent = 0;

  while (failuresSpent < ATTEMPTS_PER_ACCOUNT_WINDOW) {
    const address = `198.51.100.${31 + addressesUsed}`;
    const thisAddressAllowance = Math.min(
      FAILURES_BEFORE_LOCKOUT,
      ATTEMPTS_PER_ACCOUNT_WINDOW - failuresSpent,
    );
    for (let attempt = 0; attempt < thisAddressAllowance; attempt += 1) {
      const verdict = await passwords.attempt(username, wrongPassword, address);
      expect(verdict).toEqual({ kind: 'rejected' });
    }
    addressesUsed += 1;
    failuresSpent += thisAddressAllowance;
  }
}

/** The wait a verdict names, failing loudly when the verdict was not a refusal. */
function retryAfterOf(verdict: PasswordVerdict): number {
  if (verdict.kind !== 'locked-out') {
    throw new Error(`expected a lockout, got ${verdict.kind}`);
  }
  return verdict.retryAfterSeconds;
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
