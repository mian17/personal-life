import 'reflect-metadata';
import { jest } from '@jest/globals';
import {
  Controller,
  Inject,
  ValidationPipe,
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { InjectDataSource, TypeOrmModule } from '@nestjs/typeorm';
import request from 'supertest';
import { DataSource, type EntityManager } from 'typeorm';
import {
  OUTBOX_SWEEP_BATCH,
  OutboxDeliveryController,
  OutboxService,
  type AuthenticatedRequest,
  type OutboxOutcome,
  type OwnerSwitchRevoker,
  type PendingIntent,
  type Principal,
} from '../src/index.js';

/**
 * The delivery routes a producer service inherits: `DELETE <area>`, `GET <area>/pending`
 * and `POST <area>/published` (`outbox-delivery.controller.ts`), and the body the write
 * accepts (`outbox-delivery.dto.ts`).
 *
 * Mounted the way a service mounts them — a concrete `@Controller` subclass, an
 * in-memory datasource, the kernel's own whitelisting pipe — over a fake outbox and a
 * fake switch. Those two are the seams: the writer's real behaviour over SQLite is
 * `outbox.test.ts`'s subject, and the route contract over a real database is
 * `apps/meal-service/test/outbox-drain.e2e-spec.ts`'s. What is left for this suite is
 * exactly what the extraction created: which member the routes read the owner from,
 * what they pass on, and what they answer.
 */

/** The authenticated caller of every request this suite makes. */
const PRINCIPAL: Principal = { sub: 'user-a', clientId: 'app' };

/** An owner no request may name: every route reads `@Principal()`, never a parameter. */
const OTHER_OWNER = 'user-b';

/** Injection tokens for the two fakes the test subclass is built from. */
const PRODUCER = Symbol('OwnerSwitchRevoker');
const OUTBOX = Symbol('OutboxService');

/**
 * The switch as the revoke route uses it: one spy and no behaviour. Each case asserts on
 * the call it made, so the fake never decides what the route answers.
 */
function fakeProducer() {
  return {
    revoke: jest.fn(async (_ownerSub: string, _manager: EntityManager): Promise<void> => undefined),
  };
}

type FakeProducer = ReturnType<typeof fakeProducer>;

/**
 * The queue as the two drain routes use it: read the owner's pending intents, record a
 * batch of outcomes. Two spies, no logic — `pending` and `updated` are what the case
 * wants the writer to answer with.
 */
function fakeOutbox({
  pending = [],
  updated = 0,
}: { pending?: PendingIntent[]; updated?: number } = {}) {
  return {
    pendingFor: jest.fn(
      async (_ownerSub: string, _limit: number): Promise<PendingIntent[]> => pending,
    ),
    recordOutcomes: jest.fn(
      async (_ownerSub: string, _records: OutboxOutcome[]): Promise<number> => updated,
    ),
  };
}

type FakeOutbox = ReturnType<typeof fakeOutbox>;

/**
 * A producer's controller, reduced to what the delivery routes need: a `@Controller`
 * prefix and the three members the base class leaves abstract. It declares none of the
 * three routes, and serves all three anyway.
 *
 * That is not magic, it is `@nestjs/core`'s registration path: `router/paths-explorer.js`
 * scans `metadataScanner.getAllMethodNames(instancePrototype)`, and `metadata-scanner.js`
 * walks `Reflect.getPrototypeOf` up from the concrete prototype until `Object.prototype`.
 * So the base class's handlers are registered under this class's own prefix, parameter
 * decorators included — the mechanism the controller's own docblock describes, proven
 * here over HTTP rather than restated.
 */
@Controller('api/test-todo')
class TestTodoController extends OutboxDeliveryController {
  constructor(
    @Inject(PRODUCER) protected readonly producer: OwnerSwitchRevoker,
    @Inject(OUTBOX) protected readonly outbox: OutboxService,
    @InjectDataSource() protected readonly dataSource: DataSource,
  ) {
    super();
  }
}

/**
 * Stands in for `AuthGuard`: `@Principal()` reads `request.principal`, which the real
 * guard sets once it has verified the token. Turning a token into an identity is
 * `auth.test.ts`'s subject; this suite varies only the identity that reached the route.
 */
class FixedPrincipalGuard implements CanActivate {
  constructor(private readonly principal: Principal) {}

  canActivate(context: ExecutionContext): boolean {
    context.switchToHttp().getRequest<AuthenticatedRequest>().principal = this.principal;
    return true;
  }
}

interface AppOptions {
  /** The identity `@Principal()` hands the handler. Defaults to `PRINCIPAL`. */
  principal?: Principal;
  /** What the pending read answers with. */
  pending?: PendingIntent[];
  /** How many rows the writer reports it wrote. */
  updated?: number;
}

interface DeliveryApp {
  app: INestApplication;
  /** The connection `@InjectDataSource()` hands the subclass. */
  dataSource: DataSource;
  producer: FakeProducer;
  outbox: FakeOutbox;
  close: () => Promise<void>;
}

/** Every app a case opened, closed after it so no in-memory database outlives a case. */
const opened: DeliveryApp[] = [];

/**
 * The app a service would serve: the test subclass over a real in-memory database (so
 * `dataSource.manager` is a real manager), the kernel's global `ValidationPipe`, and a
 * guard that arrived already authenticated.
 */
async function buildApp(options: AppOptions = {}): Promise<DeliveryApp> {
  const producer = fakeProducer();
  const outbox = fakeOutbox(options);

  const moduleRef = await Test.createTestingModule({
    imports: [
      TypeOrmModule.forRoot({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [],
        synchronize: true,
      }),
    ],
    controllers: [TestTodoController],
    providers: [
      { provide: PRODUCER, useValue: producer },
      { provide: OUTBOX, useValue: outbox },
    ],
  }).compile();

  const app = moduleRef.createNestApplication();
  app.useGlobalGuards(new FixedPrincipalGuard(options.principal ?? PRINCIPAL));
  // The pipe `createServiceApplication` installs, not a substitute: the 400s below are
  // the same ones a service answers, from the same decorations on the same classes.
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
  );
  await app.init();

  const built: DeliveryApp = {
    app,
    dataSource: app.get(DataSource),
    producer,
    outbox,
    close: () => app.close(),
  };
  opened.push(built);
  return built;
}

/** The app's HTTP surface as supertest drives it. */
const http = (app: INestApplication) => request(app.getHttpServer());

/** `count` well-formed outcomes, each naming a distinct delivery id. */
function outcomeBatch(count: number): OutboxOutcome[] {
  return Array.from({ length: count }, (_unused, index) => ({
    id: `intent-${index}`,
    published: true,
  }));
}

/** The refusal body as one string, so an assertion can name the field it was about. */
const refusal = (body: unknown): string => JSON.stringify(body);

describe('OutboxDeliveryController', () => {
  afterEach(async () => {
    await Promise.all(opened.splice(0).map(({ close }) => close()));
  });

  it('serves the three delivery routes a subclass declares none of', async () => {
    const { app } = await buildApp();

    // The routes exist on the base prototype only — `router/paths-explorer.js` and
    // `metadata-scanner.js` reach them from the subclass, which is why the three
    // requests below answer at all.
    expect(Object.getOwnPropertyNames(TestTodoController.prototype)).toEqual(['constructor']);
    expect(Object.getOwnPropertyNames(OutboxDeliveryController.prototype)).toEqual(
      expect.arrayContaining(['revoke', 'pending', 'recordOutcomes']),
    );

    await http(app).delete('/api/test-todo').expect(200);
    await http(app).get('/api/test-todo/pending').expect(200);
    await http(app)
      .post('/api/test-todo/published')
      .send({ records: [{ id: 'intent-1', published: true }] })
      .expect(201);
  });

  it('answers the switch off, revoking this owner through the connection’s own manager', async () => {
    const { app, dataSource, producer } = await buildApp();

    const response = await http(app).delete('/api/test-todo').expect(200);

    expect(response.body).toEqual({ enabled: false });
    expect(producer.revoke).toHaveBeenCalledTimes(1);
    const [ownerSub, manager] = producer.revoke.mock.calls[0];
    expect(ownerSub).toBe(PRINCIPAL.sub);
    // Identity, not shape: the route must hand over the connection's manager, the one
    // it was injected with, so the delete runs outside any transaction.
    expect(manager).toBe(dataSource.manager);
  });

  it('serves this owner’s pending intents as `{ intents }`, capped by one sweep batch', async () => {
    const pending: PendingIntent[] = [
      { id: 'intent-1', destination: 'todos.create', payload: '{"title":"call mum"}' },
      { id: 'intent-2', destination: 'todos.rename', payload: '{"title":"call mum at 5"}' },
    ];
    const { app, outbox } = await buildApp({ pending });

    const response = await http(app).get('/api/test-todo/pending').expect(200);

    // Served verbatim, wrapper and payload unreshaped: the deliverer forwards
    // `payload` as the exact body the producer accepts.
    expect(response.body).toEqual({ intents: pending });
    expect(outbox.pendingFor).toHaveBeenCalledTimes(1);
    // The limit is the imported constant, not a literal: a service that hardcoded its
    // own batch size would drift from the DTO's cap with every test still green.
    expect(outbox.pendingFor.mock.calls[0]).toEqual([PRINCIPAL.sub, OUTBOX_SWEEP_BATCH]);
  });

  it('records a batch carrying both outcomes and answers with the writer’s count', async () => {
    const records: OutboxOutcome[] = [
      { id: 'intent-1', published: true },
      { id: 'intent-2', published: false, lastError: 'todos answered 500' },
    ];
    const { app, outbox } = await buildApp({ updated: 1 });

    const response = await http(app).post('/api/test-todo/published').send({ records }).expect(201);

    // `1`, not `records.length` (2): the count is the writer's, so a route that reported
    // the rows it was handed would call a foreign id updated.
    expect(response.body).toEqual({ updated: 1 });
    expect(outbox.recordOutcomes).toHaveBeenCalledTimes(1);
    expect(outbox.recordOutcomes.mock.calls[0][0]).toBe(PRINCIPAL.sub);
    // A failed outcome with its reason is valid input: both halves of a batch travel in
    // one body, so a stuck row learns why in the write that leaves it pending.
    expect(outbox.recordOutcomes.mock.calls[0][1]).toEqual(records);
  });

  it('scopes all three routes to the principal, never to an owner the request names', async () => {
    const { app, producer, outbox } = await buildApp();
    const smuggled = `/api/test-todo`;

    await http(app).delete(`${smuggled}?ownerSub=${OTHER_OWNER}`).expect(200);
    await http(app).get(`${smuggled}/pending?ownerSub=${OTHER_OWNER}`).expect(200);
    await http(app)
      .post(`${smuggled}/published?ownerSub=${OTHER_OWNER}`)
      .send({ records: [{ id: 'intent-1', published: true }] })
      .expect(201);

    const ownersTheServicesSaw = [
      producer.revoke.mock.calls[0][0],
      outbox.pendingFor.mock.calls[0][0],
      outbox.recordOutcomes.mock.calls[0][0],
    ];
    expect(ownersTheServicesSaw).toEqual([PRINCIPAL.sub, PRINCIPAL.sub, PRINCIPAL.sub]);
    expect(ownersTheServicesSaw).not.toContain(OTHER_OWNER);
  });

  it('refuses a body field the route does not declare, before the writer is asked', async () => {
    const { app, outbox } = await buildApp();

    const response = await http(app)
      .post('/api/test-todo/published')
      .send({ records: [{ id: 'intent-1', published: true, ownerSub: OTHER_OWNER }] })
      .expect(400);

    // The whitelist, not a lenient read: a smuggled owner fails the request instead of
    // being ignored, so nothing about whose row it is ever reaches the writer.
    expect(refusal(response.body)).toContain('ownerSub');
    expect(outbox.recordOutcomes).not.toHaveBeenCalled();
  });

  it('accepts a batch exactly at one sweep batch', async () => {
    const records = outcomeBatch(OUTBOX_SWEEP_BATCH);
    const { app, outbox } = await buildApp({ updated: records.length });

    await http(app).post('/api/test-todo/published').send({ records }).expect(201);

    expect(outbox.recordOutcomes).toHaveBeenCalledTimes(1);
    expect(outbox.recordOutcomes.mock.calls[0][1]).toHaveLength(OUTBOX_SWEEP_BATCH);
  });

  it('refuses one row over the cap, before the writer is asked', async () => {
    const { app, outbox } = await buildApp();

    const response = await http(app)
      .post('/api/test-todo/published')
      .send({ records: outcomeBatch(OUTBOX_SWEEP_BATCH + 1) })
      .expect(400);

    // Refused for the cap itself: no caller can report on more rows than one pending
    // read could have handed it, and the writer is never asked to try.
    expect(refusal(response.body)).toContain(`no more than ${OUTBOX_SWEEP_BATCH} elements`);
    expect(outbox.recordOutcomes).not.toHaveBeenCalled();
  });

  it('refuses a record that does not say whether it was published', async () => {
    const { app, outbox } = await buildApp();

    const response = await http(app)
      .post('/api/test-todo/published')
      .send({ records: [{ id: 'intent-1' }] })
      .expect(400);

    expect(refusal(response.body)).toContain('published must be a boolean');
    expect(outbox.recordOutcomes).not.toHaveBeenCalled();
  });

  it('refuses a record whose `published` is not a boolean', async () => {
    const { app, outbox } = await buildApp();

    const response = await http(app)
      .post('/api/test-todo/published')
      .send({ records: [{ id: 'intent-1', published: 'yes' }] })
      .expect(400);

    // A truthy string is not an outcome: the writer decides pending-or-closed from a
    // boolean, so a coerced `'yes'` would close a row the caller only meant to describe.
    expect(refusal(response.body)).toContain('published must be a boolean');
    expect(outbox.recordOutcomes).not.toHaveBeenCalled();
  });
});
