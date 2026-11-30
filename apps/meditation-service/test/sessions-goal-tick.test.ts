import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { Outbox, OutboxService, KeysService, UserKeys } from '@life/service-kit';
import { MeditationCache } from '../src/cache/meditation-cache.js';
import { MeditationTodoToggle } from '../src/meditation-todo/meditation-toggle.entity.js';
import { MeditationTodoProducerService } from '../src/meditation-todo/meditation-todo-producer.service.js';
import { Session } from '../src/sessions/session.entity.js';
import { SessionsService } from '../src/sessions/sessions.service.js';
import { GoalHistory } from '../src/settings/goal-history.entity.js';
import { GoalHistoryService } from '../src/settings/goal-history.service.js';
import { Settings } from '../src/settings/settings.entity.js';
import { SettingsService } from '../src/settings/settings.service.js';
import { FakeRedisClient } from './fake-redis.js';

/**
 * The goal test inside `SessionsService.record()`'s one transaction
 * (`SPEC-meditation-todos` §1, §8 criteria 3, 4, 7, 9).
 *
 * Hermetic: a throwaway SQLite file in a private `mkdtemp` directory, a real
 * `KeysService` over a real `user_keys` table (so sittings and goal rows go through
 * their production envelope path), the service's own cache adapter with no client, and
 * no network — the poller is never built, so nothing is ever delivered.
 */

const TEST_DIR = mkdtempSync(join(tmpdir(), 'meditation-goal-tick-'));
const TEST_DB = join(TEST_DIR, 'test-goal-tick.db');

const OWNER = 'user-a';
const DAY = '2026-03-05';
const PAST_DAY = '2026-01-01';
const GOAL_MINUTES = 20;

/** A sitting of `minutes` finished on its own planned length, filed on `day`. */
function sittingOn(day: string, minutes: number) {
  const startedAt = `${day}T06:00:00.000Z`;
  return {
    day,
    startedAt,
    endedAt: `${day}T06:${String(minutes).padStart(2, '0')}:00.000Z`,
    plannedMinutes: minutes,
    elapsedSeconds: minutes * 60,
    outcome: 'finished' as const,
  };
}

describe('SessionsService.record() goal tick', () => {
  let dataSource: DataSource;
  let sessions: SessionsService;
  let producer: MeditationTodoProducerService;
  let goalHistory: GoalHistoryService;
  let settings: SettingsService;

  const outboxRows = () => dataSource.getRepository(Outbox).find();
  const ticks = async () =>
    (await outboxRows())
      .filter((row) => row.destination === 'todos.complete')
      .map((row) => JSON.parse(row.payload) as Record<string, unknown>);

  /** An enabled owner: the consent row's presence is what turns production on. */
  const enable = () => producer.recordConsent(OWNER, dataSource.manager);

  /** A service whose producer throws before its own guard — the seam a rollback must cover. */
  const sessionsWithBrokenProducer = () =>
    new SessionsService(
      dataSource.getRepository(Session),
      new MeditationCache(null),
      new KeysService(dataSource.getRepository(UserKeys), Buffer.alloc(32, 0x2c)),
      settings,
      goalHistory,
      {
        tick: () => Promise.reject(new Error('producer seam failed')),
      } as unknown as MeditationTodoProducerService,
    );

  /** A service whose producer cannot reach the outbox — the failure its own guard covers. */
  const sessionsWithFailingOutbox = () =>
    new SessionsService(
      dataSource.getRepository(Session),
      new MeditationCache(null),
      new KeysService(dataSource.getRepository(UserKeys), Buffer.alloc(32, 0x2c)),
      settings,
      goalHistory,
      new MeditationTodoProducerService(
        {
          enqueue: () => Promise.reject(new Error('outbox write failed')),
        } as unknown as OutboxService,
        goalHistory,
        settings,
      ),
    );

  /** A service over a cache that actually stores: the only way a read can ever be a hit. */
  const sessionsWithStoringCache = (client: FakeRedisClient) =>
    new SessionsService(
      dataSource.getRepository(Session),
      new MeditationCache(client),
      new KeysService(dataSource.getRepository(UserKeys), Buffer.alloc(32, 0x2c)),
      settings,
      goalHistory,
      producer,
    );

  /** The one key a day's sum is read through: the window, at the generation a read saw. */
  const windowKey = (generation: number, day = DAY) =>
    `meditation:${OWNER}:v${generation}:sessions:${day}:${day}`;

  /**
   * Every day-window store this service caused, in order — the one thing a write must not add to.
   *
   * The goals and settings entries are written by the same reads and are not the subject here:
   * only a row set carrying an in-flight sitting is, and that can only arrive through a window.
   */
  const sessionStores = (redis: FakeRedisClient) =>
    redis.setCalls.filter((key) => key.includes('sessions:'));

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'better-sqlite3',
      database: TEST_DB,
      entities: [Outbox, MeditationTodoToggle, GoalHistory, Settings, Session, UserKeys],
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
    sessions = new SessionsService(
      dataSource.getRepository(Session),
      cache,
      keys,
      settings,
      goalHistory,
      producer,
    );
  });

  beforeEach(async () => {
    await goalHistory.setGoal(OWNER, PAST_DAY, GOAL_MINUTES);
    await enable();
  });

  afterEach(async () => {
    await dataSource.getRepository(Outbox).clear();
    await dataSource.getRepository(MeditationTodoToggle).clear();
    await dataSource.getRepository(GoalHistory).clear();
    await dataSource.getRepository(Settings).clear();
    await dataSource.getRepository(Session).clear();
  });

  afterAll(async () => {
    await dataSource.destroy();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('records a sitting below the day goal and enqueues nothing', async () => {
    await sessions.record(OWNER, sittingOn(DAY, 10));

    expect(await outboxRows()).toHaveLength(0);
  });

  it('enqueues exactly one tick for the day when the sum reaches the goal exactly', async () => {
    await sessions.record(OWNER, sittingOn(DAY, 12));
    await sessions.record(OWNER, sittingOn(DAY, 8));

    expect(await ticks()).toEqual([
      { title: `Sit ${GOAL_MINUTES} min`, occurrence: DAY, originId: 'meditation:daily' },
    ]);
  });

  it('enqueues exactly one tick for the save that carries the sum past the goal', async () => {
    await sessions.record(OWNER, sittingOn(DAY, 15));
    await sessions.record(OWNER, sittingOn(DAY, 10));

    expect(await ticks()).toEqual([
      { title: `Sit ${GOAL_MINUTES} min`, occurrence: DAY, originId: 'meditation:daily' },
    ]);
  });

  it('enqueues no second tick for a further sitting on a day already at its goal', async () => {
    await sessions.record(OWNER, sittingOn(DAY, GOAL_MINUTES));
    await sessions.record(OWNER, sittingOn(DAY, 10));

    // The day crossed its goal once, on the first sitting: the second crosses nothing, so
    // the outbox holds the one tick the pin makes idempotent rather than a second copy of it.
    expect(await ticks()).toHaveLength(1);
    expect((await ticks())[0].occurrence).toBe(DAY);
  });

  it('still ticks a backfilled sitting whose own day it lifts over the goal', async () => {
    await sessions.record(OWNER, sittingOn(PAST_DAY, 12));
    await sessions.record(OWNER, sittingOn(PAST_DAY, 8));

    // A past day that was short of its goal crosses it when the backfill lands, so the tick
    // follows the sitting that did it — never the sitting's arrival time.
    expect((await ticks()).map((tick) => tick.occurrence)).toEqual([PAST_DAY]);
  });

  it('pins a backfilled sitting to that past day, never to today', async () => {
    await sessions.record(OWNER, sittingOn(PAST_DAY, GOAL_MINUTES));

    expect((await ticks()).map((tick) => tick.occurrence)).toEqual([PAST_DAY]);
  });

  it('measures a past day against the goal that applied then, not the current one', async () => {
    await goalHistory.setGoal(OWNER, '2026-02-01', 60);

    // 20 minutes reached January's goal of 20, and falls short of February's 60.
    await sessions.record(OWNER, sittingOn(PAST_DAY, GOAL_MINUTES));
    await sessions.record(OWNER, sittingOn(DAY, GOAL_MINUTES));

    expect(await ticks()).toEqual([
      { title: 'Sit 20 min', occurrence: PAST_DAY, originId: 'meditation:daily' },
    ]);
  });

  it('falls back to the settings goal for a day before every history row', async () => {
    await dataSource.getRepository(GoalHistory).clear();
    await settings.replace(OWNER, {
      goalMinutes: 15,
      plannedMinutes: 15,
      bells: { enabled: false, offsetSec: 0, intervalSec: 600, repeat: null },
    });

    await sessions.record(OWNER, sittingOn(DAY, 15));

    expect(await ticks()).toEqual([
      { title: 'Sit 15 min', occurrence: DAY, originId: 'meditation:daily' },
    ]);
  });

  it('enqueues nothing while the owner has not enabled the integration', async () => {
    await producer.revoke(OWNER, dataSource.manager);

    await sessions.record(OWNER, sittingOn(DAY, GOAL_MINUTES));

    expect(await outboxRows()).toHaveLength(0);
  });

  it('rolls the sitting back when the producer fails outside its own guard', async () => {
    const broken = sessionsWithBrokenProducer();

    await expect(broken.record(OWNER, sittingOn(DAY, GOAL_MINUTES))).rejects.toThrow(
      'producer seam failed',
    );

    expect(await dataSource.getRepository(Session).count()).toBe(0);
  });

  it('keeps the sitting when the enqueue degrades inside the producer', async () => {
    await sessionsWithFailingOutbox().record(OWNER, sittingOn(DAY, GOAL_MINUTES));

    expect(await dataSource.getRepository(Session).count()).toBe(1);
    expect(await outboxRows()).toHaveLength(0);
  });

  it('keeps the sitting when the goal read fails, with the tick dropped', async () => {
    const unreadableGoals = new SessionsService(
      dataSource.getRepository(Session),
      new MeditationCache(null),
      new KeysService(dataSource.getRepository(UserKeys), Buffer.alloc(32, 0x2c)),
      settings,
      {
        findAll: () => Promise.reject(new Error('goal read failed')),
      } as unknown as GoalHistoryService,
      producer,
    );

    await unreadableGoals.record(OWNER, sittingOn(DAY, GOAL_MINUTES));

    expect(await dataSource.getRepository(Session).count()).toBe(1);
    expect(await outboxRows()).toHaveLength(0);
  });

  it('enqueues nothing when a sitting is deleted, and the delete stamps the row', async () => {
    const saved = await sessions.record(OWNER, sittingOn(DAY, GOAL_MINUTES));
    await dataSource.getRepository(Outbox).clear();

    await sessions.remove(OWNER, saved.id);

    expect(await outboxRows()).toHaveLength(0);
    const stamped = await dataSource.getRepository(Session).findOneByOrFail({ id: saved.id });
    expect(stamped.deletedAt).not.toBeNull();
    // Gone from the reads too: a delete that only wrote a flag nothing reads would still pass
    // an outbox assertion, so the owner's own log has to stop answering it.
    const log = await sessions.findAll(OWNER, {});
    expect(log.sessions.map((sitting) => sitting.id)).not.toContain(saved.id);
    expect(log.total).toBe(0);
  });

  describe('over a cache that actually stores', () => {
    it('ticks the crossing a cached day leaves, and stores the day as ciphertext only', async () => {
      const redis = new FakeRedisClient();
      const cached = sessionsWithStoringCache(redis);

      // 12 minutes of 20: a day below its goal, so no tick — and the read that follows is what
      // primes the window with that one row, the way a sitter's next screen load would.
      await cached.record(OWNER, sittingOn(DAY, 12));
      const primed = await cached.daysDone(OWNER, { from: DAY, to: DAY });
      expect(primed[0].liveMinutes).toBe(12);

      const storedRows = redis.valueFor(windowKey(1)) ?? '';
      expect(storedRows).toContain('enc.v1.');
      // The cache is inside the at-rest boundary: no minutes, no title, nothing to read out.
      expect(storedRows).not.toContain('"minutes"');
      expect(storedRows).not.toContain('Sit ');

      // 8 more against the primed 12 is the goal exactly: the crossing, counted once. A sum
      // that took the cached day alone would miss it, and one that counted this sitting twice
      // would find the day already complete and miss it too.
      const storesBeforeTheCrossing = sessionStores(redis).length;
      await cached.record(OWNER, sittingOn(DAY, 8));
      // The sum this save decided on came out of the primed entry, and the write stored no day
      // of its own: a pre-commit row set written under the generation this write is about to
      // replace would outlive a rollback and be counted for the whole TTL.
      expect(sessionStores(redis)).toHaveLength(storesBeforeTheCrossing);

      expect(await ticks()).toEqual([
        { title: `Sit ${GOAL_MINUTES} min`, occurrence: DAY, originId: 'meditation:daily' },
      ]);
      const afterTheTick = await cached.daysDone(OWNER, { from: DAY, to: DAY });
      expect(afterTheTick[0].liveMinutes).toBe(GOAL_MINUTES);
      // One entry per read taken outside a write, and nothing else: the priming read stored the
      // day at generation 1, and the read after the tick stored it again at generation 2 — the
      // bump the commit made. Every entry that exists therefore holds committed rows, so a
      // rollback can never leave a never-saved sitting served for the TTL.
      expect(sessionStores(redis)).toEqual([windowKey(1), windowKey(2)]);
    });
  });
});
