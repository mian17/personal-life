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

## The deployed stack

The compose stack carries an idle `mcp-runner` service (`container_name: life-ops-mcp`) so a
pi session reaches the deployed data with one static line rather than a per-machine client
config. Nothing listens in that container: `packages/mcp-gateway` is stdio-only and spawns
each upstream for the single call that needs it, so the service only has to exist, hold the
checkout and the credential store, and sit on the `life` network.

**1. Log in once, against the deployed IdP.** The IdP publishes loopback `127.0.0.1:3003`
while its discovery document returns the tailnet issuer, so a token minted through loopback
still carries the `iss` every service verifies. Point the CLI's issuer at the published port
and the login works against the running stack:

```bash
IDP_ISSUER=http://127.0.0.1:3003 LIFE_OPS_CLIENT_ID=dev LIFE_OPS_RESOURCE=https://life-ops \
  node packages/ops/dist/cli/entry.js login
```

It opens a browser at the deployed IdP and writes `~/.config/life-ops/credentials.json`
(`0600`). Port 8080 must be free on this host: the `dev` client registers only
`http://127.0.0.1:8080/cb` (`apps/idp/src/oidc/clients.ts`), so any other port answers
`invalid_redirect_uri` rather than falling back. Confirm the same host maps this resource:
`OIDC_AUDIENCE_MAP` in the host `.env` — or the compose default when it sets none — has to
carry `https://life-ops=life-api`, because a resource with no mapping falls through to its
own hostname and every call then answers `401` even though `login` succeeded.

That issuer is the host's. The gateway's upstream runs inside the `mcp-runner` container,
which has neither a tailnet route nor an IdP on loopback, so it refreshes against the
compose-internal issuer `deploy/mcp/gateway.json` sets as `IDP_ISSUER` (`http://idp:3003`).
The two differ only in transport — the IdP stamps `iss` from its own `IDP_ISSUER`, so a
token minted either way carries the `iss` every service verifies — and without the variable
a refresh inside the container cannot even discover endpoints: the login looks fine, then
every call answers `credentials expired and the refresh was rejected` as soon as the first
access token expires.

**2. Point pi at the runner.** One line in `~/.pi/agent/mcp.json`:

```json
{"mcpServers":{"life":{"command":"docker","args":["exec","-i","life-ops-mcp","node","/repo/packages/mcp-gateway/dist/entry.js"],"description":"personal-life gateway: notes, todo, meals, tags, focus, feedback, meditation"}}}
```

Tools arrive as `mcp__life__ops__notes_list` — `life` is pi's own server prefix, `ops` is
the gateway config key that `src/merge.ts` turns into a name prefix, and `notes_list` is the
ops tool underneath. `MCP_GATEWAY_CONFIG` is set in the container's `environment:` rather
than in this line because `docker exec` does not forward host environment variables: an
exported value on this machine reaches the exec'ed process as nothing, and the gateway would
fail its first call with `MCP_GATEWAY_CONFIG is not set`. The config itself is
`deploy/mcp/gateway.json`, committed, so a fresh clone works after `up -d` with no secret in
it — the credential store is the only thing that carries auth, and it lives on the host.

**3. Start it with the stack.** The runner comes up with the ordinary
`docker compose up -d --build`; there is no separate command and no profile to opt into. It
does need the built entries in the checkout it serves, because the exec runs `dist/entry.js`
through the bind mount rather than building anything inside the container: run `npm run build`
so `packages/ops/dist` and `packages/mcp-gateway/dist` exist before the first call. The build
is not the whole prerequisite either: the exec'ed entry imports `@life/shared`, a workspace
package it reaches through the checkout's own symlink at `node_modules/@life/shared` — a
relative link, like the ones `node_modules/.bin` holds, that follows the bind mount — so
`npm install` must have run in the checkout being served and no `NODE_PATH` is needed.

**4. Concurrent calls take turns on one rotating token.** The gateway spawns a fresh ops
process for every `tools/call` by design (`packages/mcp-gateway/src/upstream.ts`), so two
overlapping calls really are two processes — and the IdP consumes a refresh token on every
use, revoking the whole grant when one arrives twice. They no longer present it twice: a
process whose stored token is inside the 60 s skew takes an exclusive lock file beside the
store (`<credentialsPath>.lock`, `packages/ops/src/auth/refresh-lock.ts`), re-reads the
store under it, and returns the pair an earlier rotation wrote instead of a consumed token.
You can therefore run several pi sessions and parallel tool calls: nothing needs
serialising, and no extra login follows from adding a client. What still costs a login is a
process killed mid-rotation — dying between the IdP consuming the token and the local write
strands the grant, and the lock cannot prevent that, because the rotation already happened —
plus a refresh token that expires after seven days without use. Run `login` in either case.
The lock is metadata beside the store, never a token, so the credential file stays the only
place a credential rests.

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
