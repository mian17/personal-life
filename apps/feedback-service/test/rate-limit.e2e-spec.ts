import { jest } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { TOO_MANY_REQUESTS_MESSAGE } from '@life/service-kit';
import {
  JwtHarness,
  TEST_AUDIENCE,
  TEST_ISSUER,
  TEST_MASTER_KEY,
  canProvidePostgres,
  sleep,
  startThrowawayPostgres,
  type ThrowawayPostgres,
} from './feedback-harness.js';

/**
 * The request budget this service ships, spent over real HTTP.
 *
 * `packages/service-kit`'s suite proves the guard counts a window and refuses the
 * request after it; no test there can prove that *this* service installs the guard,
 * with *these* numbers, ahead of *this* controller. So the app boots through
 * `createApp()` — the factory that hands `REQUEST_BUDGET` to the kernel — and one
 * caller spends it in full.
 *
 * The harness's own `startFeedbackApp()` composes its guards by hand, so it boots
 * the app without the budget and proves nothing here.
 *
 * Skipped — never failed — when Docker is absent and no `FEEDBACK_TEST_DB_URL`
 * is configured; no data directory and no compose service is ever touched.
 */

jest.setTimeout(180_000);

const describeDb = canProvidePostgres() ? describe : describe.skip;

/**
 * `REQUEST_BUDGET` in `src/app.factory.ts`, spelled out as a value table: the
 * number a caller is actually allowed is the security property, so moving it in
 * production has to move it here in the same commit.
 */
const DECLARED_BUDGET = 120;
const BUDGET_WINDOW_MS = 60_000;

/** Spending the budget takes a couple of seconds; only start with this much left. */
const ROOM_TO_SPEND_MS = 20_000;

const FEEDBACK_PATH = '/api/feedback';
const READINESS_PATH = '/health/ready';

const CALLER_PAST_BUDGET = 'caller-past-budget';
const CALLER_WITH_A_BUDGET_LEFT = 'caller-with-its-own-budget';

describeDb('Request budget (e2e)', () => {
  let pg: ThrowawayPostgres;
  let jwt: JwtHarness;
  let app: INestApplication;
  let originalEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    originalEnv = { ...process.env };
    pg = await startThrowawayPostgres('budget');
    jwt = await new JwtHarness().start();
    process.env.FEEDBACK_DB_URL = pg.url;
    process.env.FEEDBACK_MASTER_KEY = TEST_MASTER_KEY;
    process.env.IDP_ISSUER = TEST_ISSUER;
    process.env.FEEDBACK_IDP_JWKS_URL = jwt.jwksUrl;
    process.env.FEEDBACK_SERVICE_AUDIENCE = TEST_AUDIENCE;
    // Pinned away from `development`, so the guard's dev bypass cannot stand in
    // for a caller the test never signed; and no broker, which the publisher
    // tolerates by staying unconfigured.
    process.env.NODE_ENV = 'test';
    delete process.env.REDIS_URL;
    delete process.env.RABBITMQ_URL;

    const { createApp } = await import('../src/app.factory.js');
    app = await createApp();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    process.env = originalEnv;
    await jwt?.stop();
    await pg?.stop();
  });

  it('refuses the caller past its budget, and only that caller', async () => {
    await ensureTheWindowHasRoomForTheBudget();
    const caller = await jwt.sign(CALLER_PAST_BUDGET);
    const neighbour = await jwt.sign(CALLER_WITH_A_BUDGET_LEFT);

    const statusesWithinBudget = await spendBudget(app, caller);
    expect(statusesWithinBudget.filter((status) => status !== 200)).toEqual([]);

    const pastBudget = await listFeedback(app, caller);
    expect(pastBudget.status).toBe(429);
    expect(pastBudget.body.message).toBe(TOO_MANY_REQUESTS_MESSAGE);

    const neighbourReply = await listFeedback(app, neighbour);
    expect(neighbourReply.status).toBe(200);

    const probe = await readinessProbe(app);
    expect(probe.status).toBe(200);
  });
});

/**
 * The limiter's window is the wall clock made explicit — `floor(now / 60s)` — so a
 * drive that straddles a boundary is counted in two windows and the budget refills
 * under it. Start with most of a window ahead instead.
 */
async function ensureTheWindowHasRoomForTheBudget(): Promise<void> {
  const remainingMs = BUDGET_WINDOW_MS - (Date.now() % BUDGET_WINDOW_MS);
  if (remainingMs >= ROOM_TO_SPEND_MS) return;
  await sleep(remainingMs + 100);
}

/** Every request the budget allows, one after another, as the same caller. */
async function spendBudget(app: INestApplication, token: string): Promise<number[]> {
  const statuses: number[] = [];
  for (let spent = 0; spent < DECLARED_BUDGET; spent += 1) {
    statuses.push((await listFeedback(app, token)).status);
  }
  return statuses;
}

/** One `GET /api/feedback`, through the real guard chain, as `token`'s owner. */
function listFeedback(app: INestApplication, token: string): Promise<request.Response> {
  return request(app.getHttpServer()).get(FEEDBACK_PATH).set('Authorization', `Bearer ${token}`);
}

/** The probe a load balancer keeps: it must answer while a caller is being refused. */
function readinessProbe(app: INestApplication): Promise<request.Response> {
  return request(app.getHttpServer()).get(READINESS_PATH);
}
