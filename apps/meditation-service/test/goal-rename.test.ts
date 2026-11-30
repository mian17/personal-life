import { Logger } from '@nestjs/common';
import { jest } from '@jest/globals';
import { KeysService, Outbox, TODOS_RENAME, TODOS_RENAME_PRODUCER } from '@life/service-kit';
import { MeditationCache } from '../src/cache/meditation-cache.js';
import { MeditationTodoProducerService } from '../src/meditation-todo/meditation-todo-producer.service.js';
import { MEDITATION_ORIGIN_ID, titleForMinutes } from '../src/meditation-todo/todo-intents.js';
import { GoalHistory } from '../src/settings/goal-history.entity.js';
import { GoalHistoryService } from '../src/settings/goal-history.service.js';
import { Settings } from '../src/settings/settings.entity.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.dto.js';
import { SettingsService } from '../src/settings/settings.service.js';
import { JwtTestHarness } from './jwt-harness.js';
import {
  startMeditationApp,
  startThrowawayDatabase,
  type MeditationApp,
  type ThrowawayDatabase,
} from './setup-env.js';

/**
 * A goal change re-titles the owner's open task (`SPEC-meditation-todos` §8.5).
 *
 * Asserted through the **real module graph**, because that is the only graph that can show the
 * `TODOS_RENAME_PRODUCER` edge resolves at all: a hand-wired pair of services stays green
 * whether or not the token is provided anywhere, which is exactly the gap `TargetService` fell
 * into once. The one case that must run without the token (its absence is the subject) builds
 * the two services by hand, since a booted graph always provides it.
 *
 * Hermetic: a throwaway SQLite file, no Redis (`REDIS_URL` unset, direct-DB cache), and no
 * network — `MEAL_TODOS_API_URL` stays unset, so the poller leaves every row pending.
 */

const OWNER = 'user-a';
const DAY = '2026-09-03';
const GOAL_MINUTES = 40;

describe('Goal rename', () => {
  let database: ThrowawayDatabase;
  let jwt: JwtTestHarness;
  let service: MeditationApp;

  const outboxRows = () => service.dataSource.getRepository(Outbox).find();

  const renames = async () =>
    (await outboxRows())
      .filter((row) => row.destination === TODOS_RENAME)
      .map((row) => JSON.parse(row.payload) as Record<string, unknown>);

  const enable = () =>
    service.app.get(MeditationTodoProducerService).recordConsent(OWNER, service.dataSource.manager);

  const goals = () => service.app.get(GoalHistoryService);
  const settings = () => service.app.get(SettingsService);

  const saveGoal = (goalMinutes: number, date?: string) =>
    settings().replace(OWNER, {
      ...DEFAULT_SETTINGS,
      goalMinutes,
      ...(date === undefined ? {} : { date }),
    });

  beforeAll(async () => {
    database = await startThrowawayDatabase('goal-rename');
    jwt = await new JwtTestHarness().start();
    process.env.REDIS_URL = '';
    delete process.env.MEAL_TODOS_API_URL;
    service = await startMeditationApp({ databasePath: database.path, jwksUrl: jwt.jwksUrl });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await service.dataSource.getRepository(Outbox).clear();
    await service.dataSource.getRepository(GoalHistory).clear();
    await service.dataSource.getRepository(Settings).clear();
    await service.app.get(MeditationTodoProducerService).revoke(OWNER, service.dataSource.manager);
  });

  afterAll(async () => {
    await service.close();
    await jwt.stop();
    await database.stop();
  });

  it('resolves the token to the single producer instance the graph provides', () => {
    expect(service.app.get(TODOS_RENAME_PRODUCER, { strict: false })).toBe(
      service.app.get(MeditationTodoProducerService),
    );
  });

  it('enqueues one rename carrying the new title when the dated goal route is called', async () => {
    await enable();

    await goals().setGoal(OWNER, DAY, GOAL_MINUTES);

    expect(await renames()).toEqual([
      { title: titleForMinutes(GOAL_MINUTES), originId: MEDITATION_ORIGIN_ID },
    ]);
  });

  it('enqueues exactly one rename when a settings save names a day', async () => {
    await enable();

    await saveGoal(GOAL_MINUTES, DAY);

    expect(await renames()).toEqual([{ title: 'Sit 40 min', originId: MEDITATION_ORIGIN_ID }]);
  });

  it('re-titles on a save that changed nothing, because every save states the aim', async () => {
    await enable();

    // The save is the user's act, not a diff: todo-service writes the title it already has and
    // answers nothing, so the alternative — reading the stored goal to decide whether to speak —
    // would add a branch whose only possible failure is a title left one save behind.
    await saveGoal(GOAL_MINUTES, DAY);
    await saveGoal(GOAL_MINUTES, DAY);

    expect(await renames()).toEqual([
      { title: 'Sit 40 min', originId: MEDITATION_ORIGIN_ID },
      { title: 'Sit 40 min', originId: MEDITATION_ORIGIN_ID },
    ]);
  });

  it('titles an undated settings save from the goal that save just stored', async () => {
    await goals().setGoal(OWNER, '2026-01-01', 15);
    await enable();

    await saveGoal(GOAL_MINUTES);

    expect(await renames()).toEqual([{ title: 'Sit 40 min', originId: MEDITATION_ORIGIN_ID }]);
  });

  it('carries no occurrence and no due date, because a rename names no day', async () => {
    await enable();

    await goals().setGoal(OWNER, DAY, GOAL_MINUTES);

    const [rename] = await renames();
    expect(rename).not.toHaveProperty('occurrence');
    expect(rename).not.toHaveProperty('dueDate');
  });

  it('enqueues nothing while the owner has not enabled the integration', async () => {
    await goals().setGoal(OWNER, DAY, GOAL_MINUTES);

    expect(await outboxRows()).toHaveLength(0);
  });

  it('warns by token name and still saves the goal when no producer is wired', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const goalsWithoutProducer = new GoalHistoryService(
      service.dataSource.getRepository(GoalHistory),
      new MeditationCache(null),
      service.app.get(KeysService),
    );

    await goalsWithoutProducer.setGoal(OWNER, DAY, GOAL_MINUTES);

    expect((await goalsWithoutProducer.findAll(OWNER)).map((row) => row.minutes)).toEqual([
      GOAL_MINUTES,
    ]);
    expect(await outboxRows()).toHaveLength(0);
    expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
      'TODOS_RENAME_PRODUCER',
    );
  });

  it('warns and still saves the settings row when no producer is wired', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const cache = new MeditationCache(null);
    const keys = service.app.get(KeysService);
    const goalsWithoutProducer = new GoalHistoryService(
      service.dataSource.getRepository(GoalHistory),
      cache,
      keys,
    );
    const settingsWithoutProducer = new SettingsService(
      service.dataSource.getRepository(Settings),
      cache,
      keys,
      goalsWithoutProducer,
    );

    const saved = await settingsWithoutProducer.replace(OWNER, {
      ...DEFAULT_SETTINGS,
      goalMinutes: GOAL_MINUTES,
    });

    expect(saved.goalMinutes).toBe(GOAL_MINUTES);
    expect((await settingsWithoutProducer.findOne(OWNER)).goalMinutes).toBe(GOAL_MINUTES);
    expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
      'TODOS_RENAME_PRODUCER',
    );
  });
});
