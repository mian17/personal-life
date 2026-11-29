import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MEDITATION_TODO_DISCLOSURE } from '@life/service-kit';
import {
  GrantOwnOriginDto,
  SELF_SERVICE_DISCLOSURE,
  SELF_SERVICE_GRANT,
  SELF_SERVICE_ORIGINS,
  type SelfServiceOrigin,
} from '../src/todos/dto/grant-own-origin.dto.js';

/**
 * The closed self-service origin set (`SPEC-todo-origin` assumption 12): which origins a
 * user may grant themselves, what each one is allowed to do, and which consent sentence
 * the grant records.
 *
 * The tables are asserted together because they are one decision: a name that appears in
 * the allow-list but in neither table would be an origin the route accepts and then
 * authorizes with `undefined`.
 */

/** The origins the route refuses, as a caller would spell them. */
const UNKNOWN_ORIGINS = ['calendar-service', 'todo-service', 'meal', ''];

/** The DTO's validation errors for a body naming `originService`. */
async function errorsFor(originService: string): Promise<string[]> {
  const body = plainToInstance(GrantOwnOriginDto, { originService });
  return (await validate(body)).flatMap((error) => Object.values(error.constraints ?? {}));
}

describe('the self-service origin set', () => {
  it('admits the two producers that write and the one that reads', () => {
    expect([...SELF_SERVICE_ORIGINS].sort()).toEqual([
      'focus-service',
      'meal-service',
      'meditation-service',
    ]);
  });

  it('states a direction and a scope for every origin it admits', () => {
    expect(Object.keys(SELF_SERVICE_GRANT).sort()).toEqual([...SELF_SERVICE_ORIGINS].sort());
  });

  it('states the consent sentence every origin records', () => {
    expect(Object.keys(SELF_SERVICE_DISCLOSURE).sort()).toEqual([...SELF_SERVICE_ORIGINS].sort());
  });

  it('grants meditation the write its own daily task needs, and no read scope', () => {
    expect(SELF_SERVICE_GRANT['meditation-service']).toEqual({ direction: 'write', scope: null });
    expect(SELF_SERVICE_DISCLOSURE['meditation-service']).toBe(MEDITATION_TODO_DISCLOSURE);
  });
});

describe('GrantOwnOriginDto', () => {
  it.each([...SELF_SERVICE_ORIGINS])('accepts %s', async (originService) => {
    await expect(errorsFor(originService)).resolves.toEqual([]);
  });

  it.each(UNKNOWN_ORIGINS)(
    'refuses %p, naming every origin it would have accepted',
    async (origin) => {
      const [constraint] = await errorsFor(origin);

      expect(constraint).toBeDefined();
      for (const allowed of SELF_SERVICE_ORIGINS as readonly SelfServiceOrigin[]) {
        expect(constraint).toContain(allowed);
      }
    },
  );
});
