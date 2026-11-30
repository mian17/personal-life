import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import {
  MEDITATION_TODO_DISCLOSURE,
  Outbox,
  OutboxService,
  KeysService,
  UserKeys,
  disclosureHash,
} from '@life/service-kit';
import { MeditationCache } from '../src/cache/meditation-cache.js';
import { MeditationTodoToggle } from '../src/meditation-todo/meditation-toggle.entity.js';
import { MeditationTodoProducerService } from '../src/meditation-todo/meditation-todo-producer.service.js';
import { GoalHistory } from '../src/settings/goal-history.entity.js';
import { GoalHistoryService } from '../src/settings/goal-history.service.js';
import { Settings } from '../src/settings/settings.entity.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.dto.js';
import { SettingsService } from '../src/settings/settings.service.js';

/**
 * The producer's contract (`SPEC-meditation-todos` §1, `SPEC-todo-origin` §7):
 * meditation-service enqueues the one task an enabled owner is owed, ticks it for the
 * day the sittings reached that day's goal, re-titles it when the goal moves, and
 * never lets any of that fail the save it accompanies.
 *
 * Hermetic: a throwaway SQLite file in a private `mkdtemp` directory, a real
 * `KeysService` over a real `user_keys` table (so the goal rows go through their
 * production envelope path), the service's own cache adapter with no client, and no
 * network — the poller is never built, so nothing is ever delivered.
 */

const TEST_DIR = mkdtempSync(join(tmpdir(), 'meditation-producer-'));
const TEST_DB = join(TEST_DIR, 'test-producer.db');

const OWNER = 'user-a';
const OTHER_OWNER = 'user-b';
const DAY = '2026-03-05';
const EARLIER_DAY = '2026-01-01';

describe('Meditation todo producer', () => {
  let dataSource: DataSource;
  let producer: MeditationTodoProducerService;
  let goalHistory: GoalHistoryService;
  let settings: SettingsService;

  const outboxRows = () => dataSource.getRepository(Outbox).find();
  const payloads = async (destination: string) =>
    (await outboxRows())
      .filter((row) => row.destination === destination)
      .map((row) => JSON.parse(row.payload) as Record<string, unknown>);

  /** An enabled owner: the consent row's presence is what turns production on. */
  const enable = (ownerSub = OWNER) => producer.recordConsent(ownerSub, dataSource.manager);

  /** A producer whose outbox write always fails — its own step breaking, guard intact. */
  const producerWithFailingOutbox = () =>
    new MeditationTodoProducerService(
      {
        enqueue: () => Promise.reject(new Error('outbox write failed')),
      } as unknown as OutboxService,
      goalHistory,
      settings,
    );

  /** A producer whose goal read always fails — the read a decide step depends on. */
  const producerWithFailingGoals = () =>
    new MeditationTodoProducerService(
      new OutboxService(dataSource),
      {
        findAll: () => Promise.reject(new Error('goal read failed')),
      } as unknown as GoalHistoryService,
      settings,
    );

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'better-sqlite3',
      database: TEST_DB,
      entities: [Outbox, MeditationTodoToggle, GoalHistory, Settings, UserKeys],
      synchronize: true,
    });
    await dataSource.initialize();

    const cache = new MeditationCache(null);
    const keys = new KeysService(dataSource.getRepository(UserKeys), Buffer.alloc(32, 0x2c));
    goalHistory = new GoalHistoryService(dataSource.getRepository(GoalHistory), cache, keys);
    settings = new SettingsService(dataSource.getRepository(Settings), cache, keys, goalHistory);
    producer = new MeditationTodoProducerService(
      new OutboxService(dataSource),
      goalHistory,
      settings,
    );
  });

  afterEach(async () => {
    await dataSource.getRepository(Outbox).clear();
    await dataSource.getRepository(MeditationTodoToggle).clear();
    await dataSource.getRepository(GoalHistory).clear();
    await dataSource.getRepository(Settings).clear();
  });

  afterAll(async () => {
    await dataSource.destroy();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  describe('ensureDailyTasks', () => {
    it('enqueues nothing at all while the owner has not enabled the integration', async () => {
      await goalHistory.setGoal(OWNER, EARLIER_DAY, 30);

      await producer.ensureDailyTasks(OWNER, DAY, dataSource.manager);

      expect(await outboxRows()).toHaveLength(0);
    });

    it('enqueues one create titled from the goal valid on that day', async () => {
      await enable();
      await goalHistory.setGoal(OWNER, EARLIER_DAY, 30);

      await producer.ensureDailyTasks(OWNER, DAY, dataSource.manager);

      expect(await payloads('todos.create')).toEqual([
        { title: 'Sit 30 min', originId: 'meditation:daily', repeat: 'daily', dueDate: DAY },
      ]);
    });

    it('titles the task from the newest goal row on or before its day, not the newest row', async () => {
      await enable();
      await goalHistory.setGoal(OWNER, '2026-01-01', 20);
      await goalHistory.setGoal(OWNER, '2026-06-01', 60);

      // March sits between the two rows: a scan that took the last row written would say 60.
      await producer.ensureDailyTasks(OWNER, DAY, dataSource.manager);

      expect((await payloads('todos.create'))[0].title).toBe('Sit 20 min');
    });

    it('titles a day before every goal row from the settings goal', async () => {
      await enable();
      await settings.replace(OWNER, { ...DEFAULT_SETTINGS, goalMinutes: 25 });

      await producer.ensureDailyTasks(OWNER, DAY, dataSource.manager);

      expect((await payloads('todos.create'))[0].title).toBe('Sit 25 min');
    });

    it('re-enqueues the same create on a second call instead of deduplicating', async () => {
      await enable();
      await goalHistory.setGoal(OWNER, EARLIER_DAY, 30);

      await producer.ensureDailyTasks(OWNER, DAY, dataSource.manager);
      await producer.ensureDailyTasks(OWNER, DAY, dataSource.manager);

      expect(await payloads('todos.create')).toHaveLength(2);
    });

    it('enqueues nothing for another owner still to enable it', async () => {
      await enable(OTHER_OWNER);

      await producer.ensureDailyTasks(OWNER, DAY, dataSource.manager);

      expect(await outboxRows()).toHaveLength(0);
    });

    it('enqueues nothing when the goal read fails, without throwing', async () => {
      await enable();

      await expect(
        producerWithFailingGoals().ensureDailyTasks(OWNER, DAY, dataSource.manager),
      ).resolves.toBeUndefined();

      expect(await outboxRows()).toHaveLength(0);
    });

    it('enqueues nothing when the outbox write fails, without throwing', async () => {
      await enable();

      await expect(
        producerWithFailingOutbox().ensureDailyTasks(OWNER, DAY, dataSource.manager),
      ).resolves.toBeUndefined();

      expect(await outboxRows()).toHaveLength(0);
    });
  });

  describe('tick', () => {
    it('ticks the day it was handed, carrying the goal number', async () => {
      await enable();

      await producer.tick(OWNER, DAY, 30, dataSource.manager);

      expect(await payloads('todos.complete')).toEqual([
        { title: 'Sit 30 min', occurrence: DAY, originId: 'meditation:daily' },
      ]);
    });

    it('pins a backfilled day to that day, never to a later one', async () => {
      await enable();

      await producer.tick(OWNER, EARLIER_DAY, 20, dataSource.manager);

      expect((await payloads('todos.complete'))[0].occurrence).toBe(EARLIER_DAY);
    });

    it('enqueues no tick while the owner has not enabled the integration', async () => {
      await producer.tick(OWNER, DAY, 30, dataSource.manager);

      expect(await outboxRows()).toHaveLength(0);
    });
  });

  describe('refreshTitles', () => {
    it('re-titles with the same sentence a create carries, and names no day', async () => {
      await enable();
      await goalHistory.setGoal(OWNER, EARLIER_DAY, 45);

      await producer.refreshTitles(OWNER, DAY, dataSource.manager);

      const [rename] = await payloads('todos.rename');
      expect(rename).toEqual({ title: 'Sit 45 min', originId: 'meditation:daily' });
      expect(rename).not.toHaveProperty('occurrence');
      expect(rename).not.toHaveProperty('dueDate');
    });

    it('re-titles from the newest goal row on or before the day it reads for', async () => {
      await enable();
      await goalHistory.setGoal(OWNER, '2026-01-01', 20);
      await goalHistory.setGoal(OWNER, '2026-06-01', 60);

      await producer.refreshTitles(OWNER, DAY, dataSource.manager);

      // The same selection the create path makes: one rule, so a title can never disagree with
      // the task it re-titles.
      expect((await payloads('todos.rename'))[0].title).toBe('Sit 20 min');
    });

    it('enqueues no rename while the owner has not enabled the integration', async () => {
      await producer.refreshTitles(OWNER, DAY, dataSource.manager);

      expect(await outboxRows()).toHaveLength(0);
    });
  });

  describe('consent', () => {
    it('records the disclosure sentence verbatim beside its hash', async () => {
      await enable();

      const [toggle] = await dataSource.getRepository(MeditationTodoToggle).find();
      expect(toggle.ownerSub).toBe(OWNER);
      expect(toggle.disclosure).toBe(MEDITATION_TODO_DISCLOSURE);
      expect(toggle.disclosureHash).toBe(disclosureHash(MEDITATION_TODO_DISCLOSURE));
      expect(toggle.disclosureHash).toBe(
        createHash('sha256').update(MEDITATION_TODO_DISCLOSURE).digest('hex'),
      );
      expect(toggle.enabledAt).toBeInstanceOf(Date);
    });

    it('refreshes the one row when the owner enables it twice', async () => {
      await enable();
      await enable();

      expect(await dataSource.getRepository(MeditationTodoToggle).count()).toBe(1);
    });

    it('answers whether the owner has enabled it', async () => {
      expect(await producer.isEnabledFor(OWNER, dataSource.manager)).toBe(false);

      await enable();

      expect(await producer.isEnabledFor(OWNER, dataSource.manager)).toBe(true);
    });

    it('revokes its own consent row and leaves nothing else standing', async () => {
      await enable();
      await goalHistory.setGoal(OWNER, EARLIER_DAY, 30);
      await producer.ensureDailyTasks(OWNER, DAY, dataSource.manager);

      await producer.revoke(OWNER, dataSource.manager);

      expect(await dataSource.getRepository(MeditationTodoToggle).count()).toBe(0);
      // The queued intents are not this service's grant to withdraw: only the toggle goes.
      expect(await outboxRows()).toHaveLength(1);
    });

    it('stops producing once the owner revokes', async () => {
      await enable();
      await producer.revoke(OWNER, dataSource.manager);

      await producer.tick(OWNER, DAY, 30, dataSource.manager);

      expect(await outboxRows()).toHaveLength(0);
    });
  });
});
