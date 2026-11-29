/**
 * The `meditation` service module: four resources mirroring
 * `apps/meditation-service` route for route — `sittings` the sitting a client reports
 * and the log read back, `sittings-days` the window read beside it, `settings` the
 * owner's configuration read back, and `goals` the aim's history. Both adapters render
 * this registry, so the meditation route shape lives here alone.
 *
 * `sittings` is the service's own word for one row (`CreateSittingDto`, `Sitting` in
 * `sessions/sessions.dto.ts:82`), and the resource is named for it rather than for
 * `/api/sessions` because `./focus.ts:43` already registers a `sessions` resource: the
 * loader refuses two modules exposing one tool name (`assertUniqueToolNames` in
 * `./run.ts`), so a second `sessions_list` would make the seven-service selector the
 * dev env generates fail to load at all. The route keeps its name in `basePath`.
 *
 * `DELETE /api/sessions/:id` is absent by policy
 * (`apps/meditation-service/src/sessions/sessions.controller.ts:42`): a sitting
 * records something the owner actually did, and no agent call may erase it. The route
 * stamps `deletedAt` instead of removing the row, which hides it from every read all
 * the same.
 *
 * `PUT /api/settings/goals` is absent for the same reason
 * (`apps/meditation-service/src/settings/goal-history.controller.ts:18`): a human sets
 * the aim a day is measured against, and no single agent call may rewrite the target
 * someone set for themselves. Reading the history stays, because a day's measurement
 * only means something against the goal that was in force on it.
 *
 * `PUT /api/settings` is absent too, by the user's decision: the settings row carries the
 * self-set aim, and this package does not write self-set aims. It would not work from
 * this table even if it were wanted — `../core/types.ts:67` fixes the method set to
 * `GET`/`POST`/`PATCH`/`DELETE` while `../core/wire.ts:54` compiles `update` to `PATCH`,
 * where `settings.controller.ts:18` declares `@Put()`; and `SettingsDto` declares
 * `goalMinutes` with `@IsInt() @Min(0)` and no `@IsOptional()`
 * (`settings.dto.ts:92-94`), so a body without it is refused `400` before the row is
 * touched. Focus's `PUT /api/goal` and meal's `PUT /api/target/profile` are absent from
 * this package for the same class of reason, and `packages/ops/test/wire.test.ts` lists
 * both in `absentRoutes`: meditation's settings write is that same kind of route, so it
 * is treated the same way. The aim stays readable — `settings_get` answers it inside the
 * settings content, which is the one place this package sees it.
 *
 * The sitting listing carries the shared paging window (`limit`/`cursor`), whose
 * descriptions copy the seam's cap because this package takes no dependency on
 * `@life/service-kit`: the number is restated here, not imported. `plannedMinutes`,
 * `elapsedSeconds`, and `outcome` are a sitting as the client reports it — the service
 * decides the minutes actually recorded, so no value sent here claims what was sat.
 */
import { defineResource } from '../core/registry.js';
import type { FieldSpec, ResourceRegistry } from '../core/types.js';

/**
 * How a sitting ended, as `SITTING_OUTCOMES` spells it
 * (`apps/meditation-service/src/sessions/sitting-minutes.ts:13`): `finished` reached
 * its planned length, `kept` was stopped early and keeps the minutes sat. Spelled out
 * rather than imported, because this package imports nothing from a service.
 */
const SITTING_OUTCOMES = ['finished', 'kept'] as const;

export const resources: ResourceRegistry[] = [
  defineResource({
    name: 'sittings',
    basePath: '/api/sessions',
    ops: [
      {
        kind: 'create',
        fields: {
          day: clientDay('the sitting is filed under'),
          startedAt: {
            type: 'string',
            required: true,
            description: 'ISO-8601 instant the sitting began',
          },
          endedAt: {
            type: 'string',
            required: true,
            description: 'ISO-8601 instant the sitting ended',
          },
          plannedMinutes: {
            type: 'number',
            required: true,
            description: 'Planned length in whole minutes, 1 to 1440 — a minute to a day',
          },
          elapsedSeconds: {
            type: 'number',
            required: true,
            description:
              'Whole seconds actually sat; fractions are refused, so the rounding stays the server’s',
          },
          outcome: {
            type: 'string',
            required: true,
            enum: SITTING_OUTCOMES,
            description:
              'How the sitting ended: `finished` reached its planned length, `kept` was stopped early and kept',
          },
        },
      },

      {
        kind: 'list',
        fields: {
          limit: { type: 'number', description: 'Page size, 1 to 200 sessions' },
          cursor: {
            type: 'string',
            description: 'Opaque cursor the previous page returned; passed back untouched',
          },
        },
      },

      { kind: 'get', fields: { id: identifier('sitting to read') } },
    ],
  }),

  /**
   * `GET /api/sessions/days` is a second read on the sittings base path, and a resource
   * holds one op per kind — `list` compiles to the bare base path with its fields as
   * query parameters (`../core/wire.ts:72-105`). So the window takes a resource of its own
   * carrying the whole path, the way `todos-completions` does, and the only fields it
   * declares are the two bounds: `ListDaysQuery` (`sessions.dto.ts:62-72`) is a closed
   * window and nothing else, and the global `forbidNonWhitelisted` pipe refuses a
   * `limit` or `cursor` the DTO never declared.
   */
  defineResource({
    name: 'sittings-days',
    basePath: '/api/sessions/days',
    ops: [
      {
        kind: 'list',
        fields: {
          from: clientDay('the window starts on, inclusive'),
          to: clientDay('the window ends on, inclusive'),
        },
      },
    ],
  }),

  /**
   * The settings read addresses no row, so `get` compiles to the bare base path
   * (`../core/wire.ts:77`): the service keeps one settings row per owner and answers it
   * whole, which is why the op takes no field at all.
   */
  defineResource({
    name: 'settings',
    basePath: '/api/settings',
    ops: [{ kind: 'get', fields: {} }],
  }),

  defineResource({
    name: 'goals',
    basePath: '/api/settings/goals',
    ops: [{ kind: 'list', fields: {} }],
  }),
];

/** One client-local day; the service never derives it from its own clock. */
function clientDay(role: string): FieldSpec {
  return {
    type: 'string',
    required: true,
    description: `Client-local day ${role}, formatted \`YYYY-MM-DD\``,
  };
}

/** The field naming one row; `role` says what the caller does with it. */
function identifier(role: string): FieldSpec {
  return { type: 'string', required: true, description: `Identifier of the ${role}` };
}
