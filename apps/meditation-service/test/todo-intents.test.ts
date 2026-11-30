import { TODOS_COMPLETE, TODOS_CREATE, TODOS_RENAME } from '@life/service-kit';
import {
  MEDITATION_ORIGIN_ID,
  MEDITATION_ORIGIN_SERVICE,
  createIntent,
  renameIntent,
  tickIntent,
  titleForMinutes,
} from '../src/meditation-todo/todo-intents.js';

/**
 * The payloads this service owes todo-service (`SPEC-meditation-todos` §5), asserted as
 * pure functions: one stable origin id, one title sentence shared by all three intents,
 * and the day always taken from the caller.
 */

const TODAY = '2026-11-16';

describe('the service identity it writes under', () => {
  it('names the origin and the one task per owner', () => {
    expect(MEDITATION_ORIGIN_SERVICE).toBe('meditation-service');
    expect(MEDITATION_ORIGIN_ID).toBe('meditation:daily');
  });

  it('names the three destinations', () => {
    expect(TODOS_CREATE).toBe('todos.create');
    expect(TODOS_COMPLETE).toBe('todos.complete');
    expect(TODOS_RENAME).toBe('todos.rename');
  });
});

describe('titleForMinutes', () => {
  it('states the goal as a whole number of minutes', () => {
    expect(titleForMinutes(20)).toBe('Sit 20 min');
  });

  it('rounds a fractional goal rather than printing it', () => {
    expect(titleForMinutes(19.5)).toBe('Sit 20 min');
    expect(titleForMinutes(20.4)).toBe('Sit 20 min');
  });
});

describe('createIntent', () => {
  it('creates the owner\u2019s one daily task on the day it is asked for', () => {
    expect(createIntent(20, TODAY)).toEqual({
      title: 'Sit 20 min',
      originId: MEDITATION_ORIGIN_ID,
      repeat: 'daily',
      dueDate: TODAY,
    });
  });
});

describe('tickIntent', () => {
  it('pins the occurrence to the day passed in, so a redelivery advances nothing', () => {
    expect(tickIntent(20, TODAY)).toEqual({
      title: 'Sit 20 min',
      occurrence: TODAY,
      originId: MEDITATION_ORIGIN_ID,
    });
  });

  it('carries the same title sentence a create writes', () => {
    expect(tickIntent(20, TODAY).title).toBe(createIntent(20, TODAY).title);
  });
});

describe('renameIntent', () => {
  it('carries no day, because a rename names nothing but the row', () => {
    expect(renameIntent(30)).toEqual({
      title: 'Sit 30 min',
      originId: MEDITATION_ORIGIN_ID,
    });
  });

  it('carries the same title sentence a create writes', () => {
    expect(renameIntent(30).title).toBe(createIntent(30, TODAY).title);
  });
});
