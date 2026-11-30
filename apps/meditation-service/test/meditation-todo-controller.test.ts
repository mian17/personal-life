import { createServer, type Server } from 'http';
import { jest } from '@jest/globals';
import request from 'supertest';
import { DataSource } from 'typeorm';
import {
  MEDITATION_TODO_DISCLOSURE,
  OUTBOX_SWEEP_BATCH,
  Outbox,
  TODOS_CREATE,
  disclosureHash,
} from '@life/service-kit';
import { MeditationTodoToggle } from '../src/meditation-todo/meditation-toggle.entity.js';
import { MEDITATION_ORIGIN_SERVICE } from '../src/meditation-todo/todo-intents.js';
import { JwtTestHarness } from './jwt-harness.js';
import {
  startMeditationApp,
  startThrowawayDatabase,
  type MeditationApp,
  type ThrowawayDatabase,
} from './setup-env.js';

/**
 * `GET`/`POST`/`DELETE /api/meditation-todo` and the `pending`/`published` pair it
 * serves (`SPEC-meditation-todos` §8.1, §8.6).
 *
 * The grant call is the one thing this suite cannot let reach the wire: the route
 * forwards the caller's token to todo-service, so a local HTTP server stands in for it
 * and records what arrived — which is also how the assertion knows the bearer token was
 * forwarded rather than a service credential invented. The same stand-in is where the
 * ordering is proven: it asks this service's own outbox table what it held at the
 * moment the grant arrived.
 */
jest.setTimeout(60_000);

const OWNER = 'user-a';
const OTHER_OWNER = 'user-b';
const DAY = '2026-09-03';

interface GrantCall {
  authorization: string | undefined;
  body: unknown;
  outboxRowsAtGrantTime: number;
}

describe('Meditation todo controller', () => {
  let database: ThrowawayDatabase;
  let jwt: JwtTestHarness;
  let service: MeditationApp;
  let ownerToken: string;
  let otherOwnerToken: string;
  let grantServer: Server;
  let grantCalls: GrantCall[] = [];
  let grantedStatus = 201;

  const server = () => service.app.getHttpServer();
  const authorize = (call: request.Test, token: string) =>
    call.set('Authorization', `Bearer ${token}`);

  const disable = (body: Record<string, unknown>, date = DAY, token = ownerToken) =>
    authorize(request(server()).post('/api/meditation-todo'), token).query({ date }).send(body);

  const enable = (date = DAY, token = ownerToken) => disable({ enabled: true }, date, token);

  const state = (token = ownerToken) =>
    authorize(request(server()).get('/api/meditation-todo'), token);

  const pending = (token = ownerToken) =>
    authorize(request(server()).get('/api/meditation-todo/pending'), token);

  const publish = (body: Record<string, unknown>, token = ownerToken) =>
    authorize(request(server()).post('/api/meditation-todo/published'), token).send(body);

  const toggleRows = () => service.dataSource.getRepository(MeditationTodoToggle).find();
  const outboxRows = () => service.dataSource.getRepository(Outbox).find();
  const creates = async () =>
    (await outboxRows()).filter((row) => row.destination === TODOS_CREATE);

  /** Stand-in for todo-service's grant route: records the call, answers what the test asked. */
  const recordGrantCall = async (
    authorization: string | undefined,
    chunks: Buffer[],
    response: import('http').ServerResponse,
  ): Promise<void> => {
    grantCalls.push({
      authorization,
      body: JSON.parse(Buffer.concat(chunks).toString() || '{}'),
      outboxRowsAtGrantTime: (await outboxRows()).length,
    });
    response.statusCode = grantedStatus;
    response.setHeader('content-type', 'application/json');
    response.end('{}');
  };

  beforeAll(async () => {
    grantServer = createServer((incoming, response) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('end', () => {
        void recordGrantCall(incoming.headers.authorization, chunks, response);
      });
    });
    await new Promise<void>((settle) => grantServer.listen(0, '127.0.0.1', settle));
    process.env.MEDITATION_TODOS_API_URL = `http://127.0.0.1:${
      (grantServer.address() as { port: number }).port
    }`;

    database = await startThrowawayDatabase('todo-controller');
    jwt = await new JwtTestHarness().start();
    process.env.REDIS_URL = '';
    service = await startMeditationApp({ databasePath: database.path, jwksUrl: jwt.jwksUrl });
    ownerToken = await jwt.sign(OWNER);
    otherOwnerToken = await jwt.sign(OTHER_OWNER);
  });

  afterEach(async () => {
    grantCalls = [];
    grantedStatus = 201;
    await service.dataSource.getRepository(MeditationTodoToggle).clear();
    await service.dataSource.getRepository(Outbox).clear();
  });

  afterAll(async () => {
    await service.close();
    await jwt.stop();
    await database.stop();
    await new Promise<void>((settle) => grantServer.close(() => settle()));
    delete process.env.MEDITATION_TODOS_API_URL;
    delete process.env.REDIS_URL;
  });

  describe('POST', () => {
    it('writes the consent row and enqueues the day it was handed', async () => {
      const response = await enable();

      expect(response.status).toBe(201);
      expect(response.body).toEqual({ enabled: true });

      const [consent] = await toggleRows();
      expect(consent).toMatchObject({
        ownerSub: OWNER,
        disclosure: MEDITATION_TODO_DISCLOSURE,
        disclosureHash: disclosureHash(MEDITATION_TODO_DISCLOSURE),
      });

      const [create] = await creates();
      expect(create.ownerSub).toBe(OWNER);
      expect(JSON.parse(create.payload)).toEqual({
        title: 'Sit 15 min',
        originId: 'meditation:daily',
        repeat: 'daily',
        dueDate: DAY,
      });
    });

    it("grants the origin first, forwarding the caller's bearer token", async () => {
      await enable();

      expect(grantCalls).toHaveLength(1);
      expect(grantCalls[0].body).toEqual({ originService: MEDITATION_ORIGIN_SERVICE });
      expect(grantCalls[0].authorization).toBe(`Bearer ${ownerToken}`);
      // The grant has to land before anything is owed, or the delivery layer retries
      // a create todo-service is about to refuse.
      expect(grantCalls[0].outboxRowsAtGrantTime).toBe(0);
    });

    it('keeps one consent row when the owner enables it twice', async () => {
      await enable();
      await enable();

      expect(await toggleRows()).toHaveLength(1);
      // One create per enable, for the same day: the second is todo-service's 409 to answer, so
      // the count has to be the intents' (two), not a set of the ids they share (one).
      const createsForTheDay = (await creates()).filter(
        (row) => JSON.parse(row.payload).dueDate === DAY,
      );
      expect(createsForTheDay).toHaveLength(2);
      expect(createsForTheDay.map((row) => JSON.parse(row.payload).originId)).toEqual([
        'meditation:daily',
        'meditation:daily',
      ]);
    });

    it('surfaces a refused grant as 502 and leaves no row of any kind behind', async () => {
      // 403 is todo-service's own answer to a caller it will not grant; the mapping under test is
      // this controller's 502, so a stubbed pass-through cannot pass this case.
      grantedStatus = 403;

      const response = await enable();

      expect(response.status).toBe(502);
      // The whole point of granting first: a refused grant leaves an unused permission at most,
      // never a consent row reporting an integration that cannot work and never an owed create.
      expect(await toggleRows()).toEqual([]);
      expect(await outboxRows()).toEqual([]);
      const { body } = await state();
      expect(body).toEqual({ enabled: false, consent: null });
    });

    it('revokes on {enabled:false} and leaves the origin grant standing', async () => {
      await enable();
      const grantedBefore = grantCalls.length;

      const response = await disable({ enabled: false });

      expect(response.body).toEqual({ enabled: false });
      expect(await toggleRows()).toEqual([]);
      // Nothing withdrew the grant: this route never calls todo-service on the way off.
      expect(grantCalls).toHaveLength(grantedBefore);
    });

    it('answers 400 for a missing or malformed day and writes nothing', async () => {
      const missing = await authorize(
        request(server()).post('/api/meditation-todo'),
        ownerToken,
      ).send({ enabled: true });
      const malformed = await enable('2026-9-3');

      expect(missing.status).toBe(400);
      expect(malformed.status).toBe(400);
      expect(await toggleRows()).toEqual([]);
      expect(grantCalls).toEqual([]);
    });
  });

  describe('DELETE', () => {
    it('is the explicit revoke spelling, stops producing, and leaves the grant standing', async () => {
      await enable();
      const grantedBefore = grantCalls.length;
      const createdBefore = await creates();

      const response = await authorize(
        request(server()).delete('/api/meditation-todo'),
        ownerToken,
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ enabled: false });
      expect(await toggleRows()).toEqual([]);
      // Same standing as `{enabled:false}`: going off is this service's own record to delete,
      // and the permission was granted elsewhere, so todo-service is not called and what it
      // already granted is exactly as it was.
      expect(grantCalls).toHaveLength(grantedBefore);
      expect(await creates()).toEqual(createdBefore);
    });
  });

  describe('GET', () => {
    it('reports the stored state', async () => {
      const off = await state();
      await enable();
      const on = await state();

      expect(off.body).toEqual({ enabled: false, consent: null });
      expect(on.body).toMatchObject({ enabled: true });
    });

    it('serves the consent sentence verbatim beside its hash and whether it still matches', async () => {
      await enable();

      const { body } = await state();

      expect(body.consent).toEqual({
        disclosure: MEDITATION_TODO_DISCLOSURE,
        disclosureHash: disclosureHash(MEDITATION_TODO_DISCLOSURE),
        matchesCurrentWording: true,
      });
    });

    it('reports a re-worded stored sentence as no longer current, still verbatim', async () => {
      await enable();
      const older = 'Let meditation write a task for you.';
      await service.dataSource
        .getRepository(MeditationTodoToggle)
        .update({ ownerSub: OWNER }, { disclosure: older, disclosureHash: disclosureHash(older) });

      const { body } = await state();

      expect(body.consent.disclosure).toBe(older);
      expect(body.consent.disclosureHash).toBe(disclosureHash(older));
      expect(body.consent.matchesCurrentWording).toBe(false);
    });
  });

  describe('the pending/published pair', () => {
    it('serves pending intents oldest first, owner-scoped', async () => {
      await enable();
      await enable();

      const response = await pending();
      const otherOwner = await pending(otherOwnerToken);

      expect(response.status).toBe(200);
      expect(response.body.intents).toHaveLength(2);
      expect(response.body.intents[0].destination).toBe(TODOS_CREATE);
      const ids = response.body.intents.map((intent: { id: string }) => intent.id);
      expect(ids).toEqual((await outboxRows()).map((row) => row.id));
      expect(otherOwner.body.intents).toEqual([]);
    });

    it('closes rows in one call and records lastError for the failures', async () => {
      await enable();
      await enable();
      const [published, failed] = await outboxRows();

      const response = await publish({
        records: [
          { id: published.id, published: true },
          { id: failed.id, published: false, lastError: 'todo-service said 503' },
        ],
      });

      expect(response.status).toBe(201);
      expect(response.body).toEqual({ updated: 2 });

      const rows = await outboxRows();
      const closed = rows.find((row) => row.id === published.id);
      const open = rows.find((row) => row.id === failed.id);
      expect(closed!.publishedAt).toBeInstanceOf(Date);
      expect(closed!.lastError).toBeNull();
      expect(open!.publishedAt).toBeNull();
      expect(open!.lastError).toBe('todo-service said 503');
      expect(open!.attempts).toBe(1);
    });

    it('ignores an id belonging to another owner', async () => {
      await enable();
      const [row] = await outboxRows();

      const response = await publish(
        { records: [{ id: row.id, published: true }] },
        otherOwnerToken,
      );

      expect(response.body).toEqual({ updated: 0 });
      expect((await outboxRows())[0].publishedAt).toBeNull();
    });

    it('refuses an empty batch', async () => {
      const response = await publish({ records: [] });

      expect(response.status).toBe(400);
    });

    it('refuses a batch one past the cap the pending read serves', async () => {
      const tooMany = Array.from({ length: OUTBOX_SWEEP_BATCH + 1 }, (_, index) => ({
        id: `row-${index}`,
        published: true,
      }));

      const response = await publish({ records: tooMany });

      expect(response.status).toBe(400);
    });
  });
});
