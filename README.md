# Personal Life

A self-owned system that grows with your needs — one person's replacement for the Apple/Android
app ecosystem, not another set of apps: notes, todos, meals, focus and feedback as modules of a
single system.

It is not built to do more things. It is built to understand you: what you are aiming at in your
life, how your health is actually going, the skills you are trying to build — and to suggest the
next improvement rather than hand you another dashboard. It optimises for wellbeing and health,
not for throughput.

It is built for one task at a time. Multitasking drains you, so the system carries the open
threads and hands you the single next step instead of a wall of work.

The data is yours. It lives in stores this system controls, encrypted at rest by it —
server-side, with keys it holds — not encrypted on your behalf by somebody else's service.

The friction it removes is the app switching. An event in one module resolves work in another:
logging lunch ticks off the todo that said "eat lunch", without opening the todos app. More
follows as it learns more — "I slept badly, move the unimportant todos to tomorrow" is the shape
of the next one — driven by your own rules over the data the system holds, and growing as that
data grows.

Every module is agent-operable. Each ships its own CLI and its own MCP server, behind one
ready-to-use MCP gateway, so an agent drives all of them through a single connection without
carrying every module's tool surface in its context window. A coding agent can connect through
that same gateway.

This repository is at the infrastructure phase — the modules, the identity, the encrypted stores
and the seams between them — while the target is the system described here.

## What you can do

- **Notes** — journal and notes, with tags, search and trash.
- **Todos** — a Today list and a Matrix view, lists, tags, recurring todos and Web Push reminders.
- **Meals** — a food catalog, saved meals and per-day entries, nutrition targets, USDA search
  and a calorie/nutrient estimate from a photo.
- **Pomodoro** — focus sessions with goals and stats.
- **Feedback** — one inbox for bug reports and ideas across every module, and the module wired
  back into the code: through the MCP gateway a coding agent picks up the feedback you filed and
  turns it into the feature or the fix.
- **On the phone** — an installable PWA, one manifest per module, that runs from the home screen
  in light or dark theme. The interface is optimised for a phone and nothing else; there is no
  desktop layout.

## Screens

Five module index pages, dark theme, captured from a freshly seeded demo stack.

| Screen                              | Preview                                           |
| ----------------------------------- | ------------------------------------------------- |
| **Notes** — note list               | ![Notes index page](docs/screens/notes.png)       |
| **Todos** — today view              | ![Todos today view](docs/screens/todos.png)       |
| **Meals** — today's meals           | ![Meals today page](docs/screens/meals.png)       |
| **Pomodoro** — focus timer          | ![Pomodoro timer page](docs/screens/pomodoro.png) |
| **Feedback** — inbox across modules | ![Feedback inbox page](docs/screens/feedback.png) |

## Requirements

- Node.js latest, npm.
- Tailscale on the host and phone, with HTTPS certificates enabled for the tailnet.

## Setup

```unknown
npm install
```

There are two env files at the repo root, one per environment. Both are gitignored; tracked
`.example` files document their keys.

- `.env.development` — local development, loaded by `npm run dev`.
- `.env` — production, loaded by Docker Compose.

```unknown
cp .env.development.example .env.development
cp .env.example .env
```

Set `OWNER_LOGIN` to your tailnet login (e.g. `you@gmail.com`), and generate the OIDC
client secret with `openssl rand -hex 32` (see the OIDC keys in `.env.example`).

## Production (Docker Compose)

Docker Compose is the production path; `npm run start` is no longer used. Eight services
run on the internal `life` network: `note-service`, `tags-service`, `todo-service`,
`feedback-service`, `meal-service`, `focus-service` (no published ports), `idp` (published
on host loopback `127.0.0.1:3003` so Tailscale Serve can proxy to it), and `app`
(published on host loopback `127.0.0.1:3002`).

`feedback-service` additionally depends on the infra it owns: Postgres (storage +
the `feedback_event` change log), RabbitMQ (the durable `feedback` topic exchange
consumers bind `feedback.submitted` to), and its own read-through cache
(`redis-feedback`). Compose injects `FEEDBACK_DB_URL`/`RABBITMQ_URL`/`REDIS_URL` and
fails fast on a missing `FEEDBACK_MASTER_KEY`.

```unknown
cp .env.example .env
# Edit .env: set OWNER_LOGIN, OIDC_APP_CLIENT_SECRET, IDP_ISSUER,
# and OIDC_APP_REDIRECT_URI for your tailnet host (see "Auth model").
docker compose up -d --build
```

The root `.env` is gitignored and is the single source of secrets for all services. The
real notes database lives at `apps/note-service/data/life.db` on the host and is
bind-mounted into `note-service` at `/data/life.db`; the IdP keeps its own database at
`apps/idp/data/idp.db` (bind-mounted at `/data/idp.db`). No data moves, and identity data
never touches the notes database.

Seed the single IdP account (production is gated on `NODE_ENV=production`, so the seed
cannot touch the identity DB by accident):

```unknown
NODE_ENV=production SEED_USERNAME=you SEED_PASSWORD='…' npm run seed -w apps/idp
```

### Tailscale Serve topology

Expose both services on the **same tailnet host** so the browser sees them as same-site
(SameSite=Lax cookies and the logout hand-off depend on this). The app owns the root;
the IdP is on a dedicated HTTPS port on the same host:

```unknown
# App on the tailnet root (https://<host>.<tailnet>.ts.net/)
tailscale serve --bg --https 443 http://127.0.0.1:3002

# IdP on a second HTTPS port (https://<host>.<tailnet>.ts.net:8443/)
tailscale serve --bg --https 8443 http://127.0.0.1:3003
```

Then set `IDP_ISSUER=https://<host>.<tailnet>.ts.net:8443` and
`OIDC_APP_REDIRECT_URI=https://<host>.<tailnet>.ts.net/auth/callback` in `.env`.

In a compose deployment the browser-facing issuer and the address the app dials are
not the same URL: the browser must see the tailnet URL, while the app container has to
reach the IdP over the compose network (`http://idp:3003`). `IDP_INTERNAL_ISSUER`
supplies that second address — the issuer string stays the browser-facing one, and
only the transport is internal. Compose already defaults it, so it needs setting only
when the app and the IdP do not share a compose network.

Why port routing rather than a `/idp` path: `oidc-provider` supports an issuer with a
path prefix, but Tailscale Serve's `--set-path` **strips** the prefix before proxying
and has a long-standing sub-path routing bug
([tailscale#12413](https://github.com/tailscale/tailscale/issues/12413)); the IdP would
also need prefix-aware login/logout form actions. A second HTTPS port on the same host
keeps everything same-site with no application changes. `ts.net` is a public suffix, so
both URLs share the registrable domain `<tailnet>.ts.net`.

> The IdP is **not** reachable on the public internet: `tailscale serve` is tailnet-only
> (never `tailscale funnel`), and `idp` binds host loopback only.

Open `https://<host>.<tailnet>.ts.net` on the phone and "Add to Home Screen".

Useful commands:

```unknown
docker compose logs -f       # tail all services
docker compose down          # stop
docker compose up -d --build # rebuild and restart
tailscale serve status       # show the current Serve routes
```

## Development

```unknown
npm run dev        # note-service :3101 + app :3100 + idp :3102 + tags :3104
                    # + todo :3105 + meal :3106 + focus :3107 + feedback :3108
                    # (all eight)
npm run build      # compile all workspaces
npm run lint
npm test
```

`npm run dev` loads the root `.env.development` (via Node's `--env-file-if-exists`), runs
with `NODE_ENV=development`, and starts all eight services in one command. It runs the
Tailscale **network access gate** only in production (dev has no Tailscale header), so
locally only this device reaches the app via loopback. The IdP **login/session gate is the
app's real flow in every environment** — including localhost — so after seeding a dev user
you log in locally against the IdP before the notes UI renders. Ports differ by mode so a
production preview never collides with dev. The API binds loopback on the host in dev;
inside Docker it binds `0.0.0.0` so the web container can reach `http://note-service:3001`.

Dev `feedback-service` runs on host port 3108 against the real compose Postgres and
RabbitMQ (published on host loopback): start them once with
`docker compose up -d postgres-feedback rabbitmq-feedback`, then set `FEEDBACK_DB_URL` and
`FEEDBACK_MASTER_KEY` in `.env.development` (keys in `.env.development.example`).
The service exits **fail-closed** at boot without them. Without `RABBITMQ_URL` it still
boots — writes keep committing to the `feedback_event` log and the dispatcher retries
until the broker appears — and without `REDIS_URL` reads fall straight to Postgres.

Outside production the IdP uses a throwaway database (`apps/idp/data/scratch.db`) — the
dev server and the dev seed share it, and the production identity DB
(`apps/idp/data/idp.db`) is only ever seeded with `NODE_ENV=production`:

```unknown
SEED_USERNAME=you SEED_PASSWORD='…' npm run seed -w apps/idp
```

## Auth model

Identity is owned by the self-hosted IdP (`apps/idp`). Tailscale is **access only** — it
decides whether a device can reach the app, never _who_ the user is.

1. **Access (Tailscale).** A tailnet ACL restricts the Serve ports to the owner's
   devices, and Next.js middleware requires the Serve-injected `Tailscale-User-Login`
   header to match `OWNER_LOGIN`; otherwise 403. Funnel does not carry identity headers,
   so never use it. The app container is published on host loopback only, so LAN devices
   cannot bypass this. This gate provides reachability, not identity.
2. **Identity (IdP, OIDC authorization code + PKCE S256).** With no app session, the
   middleware redirects to `/auth/login`, which starts the dance against the IdP
   (`IDP_ISSUER`). The IdP authenticates the user (single seeded account; no signup),
   returns a code to the callback, and the app exchanges it for tokens. The app keeps an
   `HttpOnly`, `SameSite=Lax`, `Secure` session cookie (7-day sliding); tokens live
   server-side only and never reach the browser.
3. **Tokens.** Access tokens are **JWTs** (EdDSA/Ed25519) with `aud=life-api (the shared ecosystem audience)`
   (the shared ecosystem value `life-api`, per SPEC-service-kernel) and a 10-minute lifetime; resource servers verify them
   offline against the IdP's JWKS (`GET /jwks`) — no call back to the IdP per request.
   Refresh tokens are opaque, 30-day, rotated on every use, with reuse detection that
   revokes the whole grant family.
4. **Logout.** Posts to `/auth/logout`, which destroys the app session and hands off (a
   top-level GET) to the IdP's `/logout` landing; that landing auto-POSTs the IdP's own
   `POST /logout` from the IdP origin, so the IdP session cookie always attaches. The IdP
   then revokes the user's grants (every refresh token dies immediately) **and** destroys
   its own SSO session (`_session` cleared), so a fresh login requires the password again
   — no silent re-login. RP-initiated/back-channel logout (`end_session`) remains deferred.
5. **BFF → note-service (JWT-only).** The Next.js BFF calls `note-service` over the
   compose network (`http://note-service:3001`) with the caller's **session access
   token** as `Authorization: Bearer <jwt>`. The token is read from the server-side
   session (refreshed when near expiry; a refresh failure means re-login) and never
   reaches the browser. `note-service` verifies it offline against the IdP's JWKS —
   no shared secret, no per-request call to the IdP. The former shared static token
   was retired (see Rollback below).
6. **Per-service Redis (internal only).** Each service owns its own Redis instance on
   the compose network, selected by `REDIS_URL` (injected by compose — never in `.env`).
   The app cluster (`redis-app`, AOF + named volume) is the shared **session store** and
   cross-replica **refresh lock**; it **fails closed** (a Redis error means no session →
   login wall, never a per-instance fallback that would split state). `redis-idp`,
   `redis-note`, `redis-tags`, `redis-todo`, `redis-meal`, `redis-focus` and
   `redis-feedback` are **read-through caches** over their own databases (LRU,
   unpersisted); they
   **fail open** (a Redis error just falls back to the DB — degraded, never wrong). None
   of them publishes a host port, so Redis is reachable only between containers.
   Clients are cluster-ready (`createClient`/`createCluster` share one surface), so a
   later move to real Redis Cluster is a deploy-time swap. Dev and e2e need no Redis:
   with `REDIS_URL` unset the services keep their in-memory behavior.

### Redirect-URI byte-identity

The redirect URI must be the **exact same string** in three places, or login fails
closed at the callback:

1. `.env` → `OIDC_APP_REDIRECT_URI` (used by the app _and_ registered on the IdP as
   `OIDC_APP_REDIRECT_URIS`), e.g. `https://<host>.<tailnet>.ts.net/auth/callback`.
2. The Tailscale Serve route that maps the browser URL to `127.0.0.1:3002`.
3. The URL the browser actually lands on after login — same scheme, host, **port**, and
   path.

`IDP_ISSUER` must likewise be the browser-reachable URL (not the compose hostname); it
is the `iss` claim and the base for discovery/authorize/token/JWKS URLs.

**Loopback in dev.** Next's middleware normalizes any loopback spelling
(`127.0.0.1`/`[::1]`/`localhost`) to `localhost` in its redirects, so the browser always
ends up on `localhost`. The app canonicalizes a loopback redirect URI to `localhost` to
match, and the IdP's dev default registers **both** spellings — so the dance completes
whichever loopback host you type, with no extra config. Non-loopback (production)
redirects are untouched.

For local browser development without Tailscale, no Tailscale configuration is needed: when
`NODE_ENV=development` (set by `.env.development`) the Tailscale network access gate is
skipped, but the **IdP login flow still runs** — you log in locally against the IdP before
the notes UI renders.

### Rollback

Service-to-service auth is JWT-only. If verification needs to be temporarily disabled,
`git revert` the retirement commit restores the previous dual-accept guard (a static
shared token **or** a JWT), and the shared-token env entries can be reintroduced from
that commit's `.env` examples.

## Test / build / lint

```unknown
npm test
npm run build
npm run lint
```

## Data

Single SQLite file (default `apps/note-service/data/life.db`, override with `DB_PATH`). Copying the
file is a complete backup.

`npm run dev` uses `DB_PATH=data/scratch.db` from `.env.development`, so development writes
to a throwaway `apps/note-service/data/scratch.db` and never touches your personal notes. The Docker
Compose API sets `DB_PATH=/data/life.db`, bind-mounted to the real `apps/note-service/data/life.db`
on the host.

## Repo layout

- `apps/note-service` — NestJS + TypeORM/SQLite REST API (loopback only).
- `apps/app` — Next.js App Router UI + PWA; the server-side BFF is the only API caller.
- `apps/idp` — NestJS OpenID Connect Identity Provider (users, login, sessions, OIDC).
- `apps/tags-service` — NestJS + TypeORM/SQLite tag registry, shared by notes and todos.
- `apps/todo-service` — NestJS + TypeORM/SQLite todos, lists, reminders and Web Push.
- `apps/feedback-service` — NestJS + TypeORM/Postgres feedback ingest; a `feedback_event`
  change log publishes metadata-only `feedback.submitted` messages to RabbitMQ.
- `apps/meal-service` — NestJS + TypeORM/SQLite meals, foods and nutrition, including the
  Gemini photo estimate.
- `apps/focus-service` — NestJS + TypeORM/SQLite Pomodoro sessions and goals.
- `apps/pomodoro` — focus-screen React components over `@life/ui`; no port, no server.
- `packages/shared` — shared DTOs and types.
- `packages/ui` — the visual language: atoms, blocks and `tokens.css`.
- `packages/app-kit` — Next helpers: route layout, query suffix, preferences, pending actions.
- `packages/crypto` — `enc.v1.` envelopes, `kw.v1.` DEK wrapping, master-key loading.
- `packages/cache` — the read-through cache every service adapter extends.
- `packages/service-kit` — `AuthGuard`, health, keys module, paging, batch.
- `packages/nutrition` — nutrition math.
- `packages/db` — backup and restore CLIs.
- `packages/ops` — the data-operations registry and its `life-ops` CLI.
- `packages/mcp-gateway` — one stdio MCP server over that registry.
