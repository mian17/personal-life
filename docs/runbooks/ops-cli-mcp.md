# `@life/ops` — CLI and MCP server

`life-ops` is one CLI and one MCP stdio server over the same operation registry: each
`notes_*` tool and each `notes <op>` command is one call rendered twice. Both read the
one credential store `npm run ops -- login` writes; neither opens a browser except `login`.

## Run the CLI by hand

`packages/ops/package.json` publishes the bin as `life-ops` → `dist/cli/entry.js`; the repo
script `npm run ops` reads it back from `.env.development`, where
`scripts/setup-dev-env.sh` writes the ops block (`LIFE_OPS_*` plus `IDP_ISSUER`, whose
IdP port is the one `login` dials). Export nothing by hand.

```bash
bash scripts/setup-dev-env.sh        # writes .env.development, never clobbers
npm run build -w @life/ops
npm run ops -- login
npm run ops -- notes list --limit 5
```

`login` is the one prerequisite: it drives the IdP in a browser and writes
`~/.config/life-ops/credentials.json` (`0600`, `LIFE_OPS_CREDENTIALS_PATH` overrides).
Shape is `npm run ops -- <resource> <op> [flags]`, flags in kebab case (`--expected-version`):

```bash
npm run ops -- notes create --body "runbook check"
npm run ops -- notes list --limit 5
npm run ops -- notes get --id <id>
npm run ops -- notes update --id <id> --body "edited" --expected-version 0
npm run ops -- notes delete --id <id>
npm run ops -- notes restore --id <id>
```

Reusing a moved version exits 1 with `notes.update failed (conflict): Note was
modified`; codes: `invalidInput`, `unauthenticated`, `notFound`, `requestFailed`, `timeout`.

## Drive it over MCP

Same registry on stdio, but the server never logs in: run `npm run ops -- login` once first.
`npm run ops:mcp` is that same wrapper — this env file, this cwd — so the config carries no env.
Point the client at `node` with that script's own arguments rather than at `npm run ops:mcp`:
npm prints two `> personal-life@… ops:mcp` banner lines on **stdout** before the server's first
JSON-RPC line, and a client that treats a parse error as fatal dies before `initialize`:

```json
{"mcpServers":{"life-ops":{"command":"node","args":["--env-file-if-exists=.env.development","packages/ops/dist/mcp/entry.js"],"cwd":"<repo>"}}}
```

Every operation of every loaded service module is one tool, named `<resource>_<op>`:
`notes_list`, `notes_restore`, `foods_create`, and the rest of the registry — `tools/list`
is the authority on the count. A missing store is a tool result, not a crash —
`notes.list failed (unauthenticated): no token found, run \`npm run ops -- login\` first`,
`isError: true`, exit 0.
Refresh is the server's job: a call near or past expiry refreshes inside the live
process, so a login outlives one access token. The IdP rotates the refresh token on every
use and treats a replayed one as a stolen grant (`apps/idp/src/oidc/refresh-token.policy.ts`),
so the chain holds only while each rotation is written back; once one is rejected, log in again.

## The meditation module, worked through

`meditation` is the module whose resource names differ from the URLs behind them, so it is
the one worth reading in full before a first call. Four resources mirror
`apps/meditation-service` route for route (`packages/ops/src/services/meditation.ts`):
`sittings` over `/api/sessions`, the sitting a client reports and the log read back;
`sittings-days` over `/api/sessions/days`, the window read beside it; `settings` over
`/api/settings`, the owner's configuration read back; `goals` over `/api/settings/goals`,
the aim's history. Six ops across them, and the same six through either adapter:

```bash
npm run ops -- sittings create --day 2026-10-14 --started-at 2026-10-14T07:00:00.000Z \
  --ended-at 2026-10-14T07:15:00.000Z --planned-minutes 15 --elapsed-seconds 900 --outcome finished
npm run ops -- sittings list --limit 20
npm run ops -- sittings list --limit 20 --cursor <the cursor the first page returned>
npm run ops -- sittings get --id <id>
npm run ops -- sittings-days list --from 2026-10-01 --to 2026-10-14
npm run ops -- settings get
npm run ops -- goals list
```

**The resource is `sittings`, not `sessions`.** `focus` already registers a `sessions`
resource (`packages/ops/src/services/focus.ts`), and the loader refuses two modules exposing
one tool name (`assertUniqueToolNames` in `packages/ops/src/cli/run.ts`) — so a second
`sessions_list` would make the seven-service selector the dev env generates fail to load
altogether, not fail one command. The route keeps its own name in `basePath`.

`sittings create` asks for all six fields `CreateSittingDto` declares
(`apps/meditation-service/src/sessions/sessions.dto.ts:82`): `day`, a client-local
`YYYY-MM-DD`; `startedAt` and `endedAt`, ISO-8601 instants; `plannedMinutes`, whole minutes,
1 to 1440; `elapsedSeconds`, whole seconds, fractions refused; and `outcome`, where
`finished` reached the planned length and `kept` was stopped early and keeps the minutes sat.
The last three are a sitting as the client reports it, not a claim about what was sat — the
service decides the minutes actually recorded.

`sittings list` takes the shared page window: `limit`, a page size of 1 to 200, and `cursor`,
the opaque string the previous page returned, passed back untouched. `sittings get` takes
`id` alone. Each call prints the service's answer as JSON.

`sittings-days list` takes two bounds and nothing else, both required, both client-local
`YYYY-MM-DD`, both inclusive. A window with neither fails before any request —
`sittings-days.list failed (invalidInput): from: required; to: required` — and there is no
third field to add: `ListDaysQuery` (`sessions.dto.ts:62`) is a closed window and nothing
else, and the global `forbidNonWhitelisted` pipe refuses a `limit` or `cursor` the DTO never
declared.

`settings get` takes no field at all, because the service keeps one settings row per owner
and answers it whole (`apps/meditation-service/src/settings/settings.controller.ts`);
`goals list` takes none either, and reads the history oldest first
(`apps/meditation-service/src/settings/goal-history.controller.ts`).

Over MCP the same six are `sittings_create`, `sittings_list`, `sittings_get`,
`sittings-days_list`, `settings_get`, `goals_list`. A tool name joins the resource and the
kind with `_` (`toolName` in `packages/ops/src/core/schema.ts`), and the resource name passes
through untouched — so `sittings-days` keeps its hyphen, and its tool is
`sittings-days_list`, never `sittings_days_list`.

Three routes are deliberately absent:

- **`DELETE /api/sessions/:id`** — a sitting records something the owner actually did, and
  no agent call may erase it. The route exists
  (`apps/meditation-service/src/sessions/sessions.controller.ts:42`) and stamps
  `deletedAt` instead of removing the row, which hides it from every read all the same; this
  package offers no such call.
- **`PUT /api/settings/goals`** — a human sets the aim a day is measured against, and no
  single agent call may rewrite the target someone set for themselves
  (`apps/meditation-service/src/settings/goal-history.controller.ts:18`). Reading the history
  stays, because a day's measurement only means something against the goal that was in force
  on it.
- **`PUT /api/settings`** — settings is read-only here. It would not work from this table
  even if it were wanted: the wire layer fixes the method set to
  `GET`/`POST`/`PATCH`/`DELETE` (`packages/ops/src/core/types.ts`) and compiles `update` to
  `PATCH` (`packages/ops/src/core/wire.ts`), where
  `apps/meditation-service/src/settings/settings.controller.ts:18` declares `@Put()`; and
  `SettingsDto` declares `goalMinutes` with no `@IsOptional()`
  (`apps/meditation-service/src/settings/settings.dto.ts:92-94`), so a body without it is
  refused `400` before the row is touched. It is the same class as focus's `PUT /api/goal`
  and meal's `PUT /api/target/profile`, both already listed as absent (`absentRoutes` in
  `packages/ops/test/wire.test.ts`). The aim stays readable — `settings get` answers it
  inside the settings content, which is the one place this package sees it.

## Two traps worth knowing

**A dev-mode service proves nothing about auth.** `packages/service-kit/src/auth/auth.guard.ts`
returns early when `NODE_ENV === 'development'` and the request presents no bearer token,
setting principal `dev-user`; a request that does carry a token is verified in every
environment, so a bogus one answers `401`, never `200`. Restart with `NODE_ENV=test` for a
real `401` on an anonymous call.

**The login callback is pinned to 8080 at `/cb`.** The seeded dev client registers only
those redirect URIs, so busy 8080 must be freed, not routed around — any other port
returns `invalid_redirect_uri`, and the CLI names the port instead of falling back.

## What to check when it does not work

- `no token found, run \`npm run ops -- login\` first` → run `npm run ops -- login`.
- `invalid_redirect_uri` → 8080 is not free, or the IdP redirect list changed.
- `notes_list` rejects a token the CLI accepted → the service verifies it offline against
  the IdP's JWKS, so check its JWKS and audience env (`*_IDP_JWKS_URL`, `OIDC_AUDIENCE_MAP`)
  before blaming the login.
