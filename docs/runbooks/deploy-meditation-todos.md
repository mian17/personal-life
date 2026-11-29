# Deploy runbook — meditation → todos producer (deploy `main`)

> Specs, intents and task plans cited below were removed from the tree in `d1f54c9`;
> recover any of them with `git show d1f54c9^:<path>`. New work still writes them
> (`docs/intent/<topic>.md`, `SPEC.md`, `docs/specs/SPEC-*.md`).

Deploy ref: **`main` after promoting this branch** (branch tip `01efa9a`,
`feat(dev-env): generate the meditation service's missing variables`). What actually
ships is the merge commit — record it in § 3. The ref it replaces is the other number to
write down (§ 0), because that is what § 8 rolls back to.

Runs entirely in the **primary checkout** — `/home/night/WebstormProjects/personal-life` —
where `.env`, `apps/*/data/*.db`, `backup/` and `compose.yaml` live. No worktree, no
second checkout, no data file is moved.

**Run by a human. Deploy is a hard line.** This document is the checklist; it is not
authority to run it.

## 0. Prerequisite — the promotion, which is yours

Nothing here merges anything. The change reaches the host through `dev` and then the
`dev` → `main` promotion, and both are your call. On the host, `main` is the deployed
line and `dev` is never deployed directly (`docs/runbooks/production-deploy.md`).

Before § 3, confirm the ref you mean to ship carries all three commits:

```bash
git rev-parse origin/main            # run this FIRST: the pre-deploy main commit is § 8's target
git log --oneline 01efa9a -3         # 01efa9a, cc8c0fd, 89a4e8c — the three commits that must ship
```

- [ ] The three commits are on the line you will deploy (`01efa9a` onto the branch).
- [ ] You have recorded the pre-deploy `main` commit — § 8 depends on it.

Until this lands, do not start § 5: bringing the new `app` and `meditation-service` up
without the `todo-service` change is exactly the 400 → 502 in § 1.

## 1. What this deploy changes on the host

**No new block.** All three affected blocks already exist in `compose.yaml`, and
`redis-meditation` is already defined (`compose.yaml:717-746`, volume
`redis-meditation-data` at `758`). One compose setting is added; the rest is image
content.
(The one exception is an **introduction** — see the last bullet below: a host that never
brought meditation up gets `meditation-service` and `redis-meditation` for the first time.)

1. **`meditation-service` — a new env knob and two new tables.**
   `MEDITATION_TODOS_API_URL` lands in the block (`compose.yaml:296-299`), defaulting to
   `http://todo-service:3005`. The image gains the producer slice
   (`apps/meditation-service/src/meditation-todo/`), the kit's outbox and the consent
   row. Two tables appear in `meditation.db` at boot: `meditation_todo_toggle`
   (`apps/meditation-service/src/meditation-todo/meditation-toggle.entity.ts:22`) and
   `outbox` (`packages/service-kit/src/outbox/outbox.entity.ts:22`).
2. **`todo-service` — a widened allow-list, no schema change.** The origin set gains
   `meditation-service` (`apps/todo-service/src/todos/dto/grant-own-origin.dto.ts:31`),
   the grant it may receive is `write` with no scope (`:56`), and the disclosure
   sentence it stores is meditation's own (`:70`). Its `origin_grant` table already
   exists; enabling the switch writes **one new row per owner** into it, and nothing
   else there moves.
3. **`app` — three surfaces.** The BFF relay's producer list gains meditation
   (`apps/app/lib/outbox-relay.ts:98`, descriptor at `apps/app/lib/meditation-api.ts:145-149`);
   `/meditation/settings` gains a `Todos` block whose row is `Daily task` with the
   `Create a daily meditation task` switch (`apps/app/app/meditation/settings/page.tsx:58-63`,
   `apps/app/app/meditation/settings/meditation-todo-toggle.tsx:15`); and the write
   actions for the switch and for a recorded sitting now kick the drain
   (`apps/app/app/meditation-todo-actions.ts:31`, `apps/app/app/meditation/actions.ts:57`).
4. **`app` also refactors the meals switch onto a shared component.** `MealTodoSwitch`
   now wraps `@life/app-kit/todo-switch`
   (`packages/app-kit/src/todo-switch.tsx`, `apps/app/app/meal-todo-toggle.tsx:13`).
   Its label and behaviour are unchanged — but it is a surface on the same rebuild, so
   § 6 smoke-checks it.

Facts that decide the steps below:

- **No migration file exists, repo-wide.** Schema is created at boot by the service's
  own TypeORM sync (`synchronize: true`, `apps/meditation-service/src/app.module.ts:24`
  with `autoLoadEntities: true` at `:23`). On an **upgrade** it adds the two new tables
  and leaves the four existing ones (`user_keys`, `meditation_settings`, `meditation_goal`,
  `meditation_session`) alone; on an **introduction** the same sync creates all six.
  Nothing here is a migration to run, and nothing is dropped on the way **in**.
- **The cross-service permission is the load-bearing risk.** `meditation-service` asks
  `todo-service` for its origin **before** it records consent or seeds a task
  (`apps/meditation-service/src/meditation-todo.controller.ts:167`, then `:228-229`). A
  `todo-service` that predates this change refuses that origin as a **400** (the DTO's
  `@IsIn` over the old set), which the meditation side turns into a **502** — the switch
  reports `Couldn't turn on your daily task. Try again.` and nothing is written. So
  `todo-service` must already be on this ref the first time anyone presses the switch;
  § 5 states the ordering and § 6 verifies it.
- **The grant is asked at first press, never at boot.** No startup call reaches
  `todo-service`, so a deploy in the wrong order does not fail loudly — it waits for a
  user, and the failure lands on them.
- **Delivery is kicked from page actions only.** There is no scheduler and no cron in
  `apps/app`: `kickPendingTodos` (`apps/app/lib/outbox-relay.ts:145`) is called from the
  switch action, a recorded sitting, and the meals actions. It is fire-and-forget, after
  the write, and it never fails the page (`:129-140`). Two consequences § 6 relies on:
  the seeded task appears in the same request as the switch press, and a goal change —
  which enqueues a rename but does **not** kick the drain (`apps/app/app/meditation/settings/daily-goal-form.tsx:87`)
  — lands on the next drain.
- **`apps/meditation-service/data/` may not exist on the host.** The block has been on
  `main` since the meditation rebuild, and `app` depends on the service being healthy, so
  a running stack most likely already has it. **Check, do not assume** (§ 3): if
  `meditation.db` is absent this is an **introduction** — first boot creates the file and
  four tables — and if it is present it is an **upgrade** that adds two.
- `note-service`, `tags-service`, `feedback-service`, `focus-service`, `meal-service`,
  `idp` and every Redis instance except `redis-meditation` are untouched: no block
  changes, no data moves, no rebuild.

### Cache

`redis-meditation` is cache-only and holds nothing of its own: `--save "" --appendonly no`
turn off both RDB and AOF, so no key ever reaches a second disk
(`compose.yaml:717-746`). It is **fail-open** — the shared read-through cache degrades to
the direct loader on any client error, and the fallback never writes
(`packages/cache/src/index.ts:19-20`), with `disableOfflineQueue` so a disconnected client
rejects instead of hanging (`apps/meditation-service/src/cache/meditation-cache.ts:42-49`).
This change adds **no cached shape**: the consent row is read straight from SQLite
(`apps/meditation-service/src/meditation-todo/meditation-todo-producer.service.ts:245-249`),
and the goal reads the producer makes go through the existing `settings` cache and are
decrypted after the hit. So there is nothing to back up, warm, migrate or invalidate —
and stopping `redis-meditation` costs latency only (§ 6 proves it).

## 2. Env (names only)

`.env` values never touch a doc — only the **names** are here. Compose reads
`.env` via `env_file: .env` and applies the block's own defaults over it.

| Var | Required? | Notes |
|---|---|---|
| `MEDITATION_MASTER_KEY` | **required — hard fail-fast**, and already set if the service has ever run | 32-byte base64 content key, per-service custody. Compose refuses to start without it (`${MEDITATION_MASTER_KEY:?…}`, `compose.yaml:295`) and the service refuses to boot (`HealthModule.forRoot({ masterKeyEnv: MASTER_KEY_ENV })`, `apps/meditation-service/src/app.module.ts:26`). It unwraps the per-owner key that seals every settings, goal and sitting row (`KeysModule.forRoot({ masterKeyEnv: MASTER_KEY_ENV })`, `apps/meditation-service/src/settings/settings.module.ts:17` and `sessions.module.ts:15`; those rows are `enc.v1.` envelopes, `:27` / `:28`). **On an introduction only**, generate it now, once: `openssl rand -base64 32`, verify with `printf '%s' "$K" \| base64 -d \| wc -c` → `32`, and back it up outside the repo with the other master keys. **Write-once from here on** — never regenerate it once `meditation.db` holds data; losing it loses that content. |
| `MEDITATION_TODOS_API_URL` | no — the compose default is the production value | `http://todo-service:3005` (`compose.yaml:299`). This is the **service-side** URL for the switch's grant + seed call, not the app's `MEDITATION_API_URL` (`compose.yaml:405`); `.env.example:74-86` warns about exactly this confusion. Leave it unset unless something proxies `todo-service`. **Never** paste dev's `127.0.0.1:3105` here — inside a container that dials the container itself. |
| `MEDITATION_DB_PATH` | no — compose sets it | `/data/meditation.db` (`compose.yaml:286`), over the bind mount `./apps/meditation-service/data:/data` (`:303`). |
| `MEDITATION_IDP_JWKS_URL` | no — default `http://idp:3003/jwks` | `compose.yaml:291`. |
| `MEDITATION_SERVICE_AUDIENCE` | no — default `life-api` | `compose.yaml:292`; the shared ecosystem audience, verified as `aud`. |
| `IDP_ISSUER` | required, already set, unchanged | The browser-facing issuer every service checks `iss` against (`compose.yaml:290`). Not new to this deploy. |
| `TODO_MASTER_KEY`, `TODO_IDP_JWKS_URL`, `TODO_SERVICE_AUDIENCE`, `TODO_*` | unchanged | `todo-service` gains no variable for this: the allow-list is code, not env (`grant-own-origin.dto.ts`). |

- [ ] `MEDITATION_MASTER_KEY` present in `.env` (an introduction: generated **and**
      verified at 32 decoded bytes before pasting; an upgrade: confirm, never rewrite).
- [ ] `MEDITATION_TODOS_API_URL` **absent** from `.env` — the compose default is correct,
      and an inherited `127.0.0.1:3105` is the one value that would break the switch.
- [ ] Nothing else in `.env` changes for this deploy.
- [ ] Leak discipline: the master key's **value** never enters a doc, a log, a chat or a
      shell history you paste from. Names only.

## 3. Pre-flight

```bash
cd /home/night/WebstormProjects/personal-life
```

- [ ] Ref pinned and clean: `git log -1 --oneline` → the merge commit that carried this
      change (§ 0's other number stays the rollback target); `git status --short` → no
      modified tracked file. The untracked trees this host carries
      (`docs/reference-repo/`, `pictures/` — `deploy-meal-stack.md` § 3) stay untouched.
- [ ] Record the images you are about to replace (rollback reference):
      `docker images --format '{{.ID}}  {{.Repository}}:{{.Tag}}  {{.CreatedSince}}' | grep personal-life`
- [ ] Baseline health of the running stack: `docker compose ps` — the services you
      expect healthy before the change, `meditation-service` and `redis-meditation`
      among them **or** absent entirely.
- [ ] Decide introduction vs upgrade — this choice sets § 4's `--only` list:
      `ls -la apps/meditation-service/data/` and `docker compose ps meditation-service`.
      No `meditation.db` ⇒ **introduction**. A `meditation.db` ⇒ **upgrade**.
- [ ] Create the data directory explicitly, so Docker does not create it root-owned:
      `mkdir -p apps/meditation-service/data`.
- [ ] Port check — `meditation-service` publishes **no** host port (its block has no
      `ports:`, `compose.yaml:275-318`), so there is no new binding to free and nothing
      to curl on `3109` from the host. Confirm the published set is unchanged:
      `docker compose ps --format 'table {{.Name}}\t{{.Ports}}'` → `app` on
      `127.0.0.1:3002`, `idp` on `127.0.0.1:3003`, `postgres-feedback` on
      `127.0.0.1:5432`, `rabbitmq-feedback` on `127.0.0.1:5672`; `todo-service` and
      `meditation-service` show no host mapping.
- [ ] `redis-meditation` healthy (`docker compose ps redis-meditation`), or absent if
      this is an introduction — it comes up with the service in § 5.

## 4. Back up — the existing databases, pinned

A deliberate pre-deploy snapshot, so it is pinned (never auto-pruned). Run it from the
repo root with **no path overrides**: the tool's defaults are repo-anchored
(`packages/db/src/paths.ts`), so at this checkout they already point at the live files.

The tool knows **seven** databases — `life`, `tags`, `todo`, `idp`, `meal`, `focus`,
`meditation` (`packages/db/src/paths.ts:4`) — and `meditation` maps to
`apps/meditation-service/data/meditation.db` (`:20`, `:33`). Read the host's actual set
off the disk before choosing:

```bash
ls -1 apps/*/data/*.db
```

**Introduction** — `meditation.db` does not exist yet, so the default seven would fail
closed (a missing selected input aborts the whole run before writing anything,
`packages/db/src/backup.ts:18-19,180-186`) and name the absent file:

```bash
npm run db:backup -w @life/db -- --pin --only life,tags,todo,idp,meal,focus
```

**Upgrade** — `meditation.db` exists, so the bare form covers all seven:

```bash
npm run db:backup -w @life/db -- --pin
```

- [ ] One `quick_check=ok` line per selected database — six on an introduction, seven on
      an upgrade — and a new `backup/<stamp>-pinned/` directory carrying a `PINNED`
      marker. Rollback depends entirely on this.
- [ ] Do **not** continue otherwise. A `db:backup: missing …` line means the `--only`
      list disagrees with the disk: fix the list and re-run; never skip the snapshot.
- [ ] **The cache is not in this snapshot and must not be:** `redis-meditation` persists
      nothing (see § 1 Cache).
- [ ] From the next deploy on, bare `--pin` is always the right form here; `--only` is
      only ever an introduction's workaround.

## 5. Deploy — and the ordering that matters

```bash
docker compose up -d --build app meditation-service todo-service
```

All three are named because all three changed: `todo-service`'s allow-list, the
meditation image and its one compose setting, and the BFF (relay list, settings row,
switch action, the shared meals switch). Naming them leaves every other container
untouched.
`redis-meditation` comes up with the service — `meditation-service` waits on it being
healthy (`compose.yaml:305-306`). `redis-app` (the session store, AOF + named volume) is
never touched, so **existing logins survive** — nothing forces a re-login. `app` starts
last: it waits on `todo-service` and `meditation-service` both being healthy
(`depends_on`, `compose.yaml:422-441` — `todo-service` at `:427`, `meditation-service`
at `:435`).

**Ordering requirement.** `todo-service` must be running **this ref** before anyone
enables the switch. The grant is a lazy call made at the first press
(`apps/meditation-service/src/meditation-todo.controller.ts:167`); against a `todo-service`
that predates this change the origin is not in its set, the grant answers 400, and the
meditation side surfaces a 502 with nothing written (`:245-257`). Two rules follow:

- never bring `app` + `meditation-service` up from this ref **without** `todo-service` in
  the same command;
- never roll `todo-service` back on its own while this ref's meditation side stays up
  (§ 8).

Within the one command the three are built and started together, so the order they start
in does not matter — what matters is that the running `todo-service` is on this ref by the
time the first press happens, and § 6 proves that before you press anything.

- [ ] `docker compose ps` — `app`, `idp`, `note-service`, `tags-service`, `todo-service`,
      `feedback-service`, `meal-service`, `focus-service`, `meditation-service` and the
      nine Redis instances all up; healthchecks green wherever one is declared
      (`/health/ready` on 3001/3004/3005 note/tags/todo, 3109 meditation, 3106 meal,
      3107 focus, 3008 feedback, 3003 idp).
- [ ] `docker compose logs meditation-service --since 2m` — `MEDITATION_MASTER_KEY`
      accepted, no JWKS/audience error, no unhandled exception. **No `todo-service` line
      at boot is expected**: nothing calls it until a user presses the switch.
- [ ] `docker compose logs todo-service --since 2m` — booted, no schema error.
- [ ] `docker compose logs app --since 2m` — no `/meditation` BFF error.
- [ ] `apps/meditation-service/data/meditation.db` exists (an introduction created it
      now; an upgrade kept it).

If `up` fails on `MEDITATION_MASTER_KEY is required`, § 2 was not applied — fix `.env`
and re-run the same command.

## 6. Verify

Health and wiring:

- [ ] `docker compose ps` — `meditation-service` healthy on 3109, `todo-service` on 3005,
      `app` on 3002. There is no host port on 3109, so readiness is read inside the
      container, the way its own healthcheck is:
      `docker compose exec meditation-service node -e "fetch('http://127.0.0.1:3109/health/ready').then((r) => { console.log(r.status); process.exit(r.ok ? 0 : 1); })"`
      → `200`.
- [ ] Auth is JWT-only, no session and no shared secret:
      `docker compose exec meditation-service node -e "fetch('http://127.0.0.1:3109/api/meditation-todo').then((r) => console.log(r.status))"`
      → `401` (the global verifier guard, `packages/service-kit/src/logging/create-service-application.ts:41`).
- [ ] The knob reached the container:
      `docker compose exec meditation-service sh -c 'printenv MEDITATION_TODOS_API_URL'`
      → `http://todo-service:3005`. It prints a URL, never a secret.
- [ ] `/meditation/settings` opens, and its `Todos` → `Daily task` row draws a **switch**,
      not the line `Couldn't read your daily task setting. Reload to try again.` That
      line means the app is newer than the meditation-service it talks to (that route
      404s on the older ref) — finish the deploy, do not press on.

The grant — prove it **before** the first press:

- [ ] The deployed `todo-service` really carries the widened set:
      `docker compose exec todo-service sh -c 'grep -rl meditation-service dist | head -3'`
      → at least `dist/todos/dto/grant-own-origin.dto.js` (the image runs `/app/dist`,
      `apps/todo-service/Dockerfile`). **Empty output = stop**: that container is on the
      older ref and every switch press would 502.
- [ ] The grant lands: press `Create a daily meditation task` on `/meditation/settings`,
      then
      `docker compose logs meditation-service --since 5m | grep -c "origin grant refused"`
      → `0`. A line there (`origin grant refused: 400`) is `todo-service` refusing the
      origin, and the switch answering 502.
- [ ] A refusal leaves nothing behind: after a failed press the switch is still off and
      `/todos` gained no task — the grant is written before consent or seed
      (`meditation-todo.controller.ts:167,228-229`).

The integration's own behaviour:

- [ ] **The task appears.** Enable the switch on `/meditation/settings` → it stays on, and
      `/todos` shows one task titled `Sit <goal> min` in **Today**, repeating daily. It
      arrives in that same request because the switch action kicks the drain
      (`apps/app/app/meditation-todo-actions.ts:31`) — nothing schedules it.
- [ ] **Sitting to the goal ticks it.** Sit until the day's live minutes reach the goal;
      today's occurrence lands in **Done** on `/todos` while the task itself stays open for
      the next day. Why: the save enqueues the tick only on the sitting that *crosses* the
      goal (`apps/meditation-service/src/sessions/sessions.service.ts:269-301`), and the
      sitting action kicks the drain (`apps/app/app/meditation/actions.ts:57`).
- [ ] **Sitting again does not tick twice.** Record another sitting the same day → the
      done row keeps **one** completion, not two. Why: a day that already holds its goal
      crosses nothing, and the intent's occurrence pin makes a redelivery a no-op
      (`sessions.service.ts:279-301`).
- [ ] **Changing the goal retitles.** Set the goal to a different number and press
      `Save goal`. The rename is enqueued by the save but **not** drained by it
      (`apps/app/app/meditation/settings/daily-goal-form.tsx:87`), so record one more
      sitting (or press the switch off and on), then reload `/todos` → the title reads
      `Sit <new goal> min`, same task, no second task.
- [ ] **Deleting a sitting does not untick.** Delete the sitting from
      `/meditation/sessions` → the task stays ticked. Why: delete only stamps
      `deletedAt` and bumps the cache generation; it enqueues nothing
      (`sessions.service.ts:253-259`).
- [ ] **Switching off stops production.** Turn the switch off → `/meditation/settings`
      shows it off, and a later sitting adds no tick. The todos-side `origin_grant` row is
      deliberately left standing (`meditation-todo-producer.service.ts:200-208`): a local
      off switch must not silently withdraw a permission granted elsewhere. The task that
      already exists stays on `/todos` — it is an ordinary task now.

Cache fail-open:

- [ ] `docker compose stop redis-meditation`, then load `/meditation/settings` and
      `/meditation` → both still work (reads fall through to SQLite). Restore it with
      `docker compose start redis-meditation`, then `docker compose ps redis-meditation`
      → healthy.

No-regression smoke (the same `app` rebuild carries the meals switch refactor and the
shared relay):

- [ ] `/meals/settings` → the `Create daily meal tasks` switch still draws, still moves,
      and still seeds the day's three meal tasks on enable. Its label is unchanged.
- [ ] `/todos` → list, filters, create, edit, tick, trash/restore.
- [ ] `/notes` create → open → save (untouched; smoke only).
- [ ] Signed-out visits still return to their own route.

## 7. Steady state

- [ ] The nightly cron line is unchanged and now covers **seven** databases —
      `npm run db:backup -w @life/db`. Confirm the installed line's checkout path is the
      primary checkout: `crontab -l` and a recent `backup/cron.log` line.
- [ ] Keep § 4's pinned snapshot until a routine backup lands on top of this stack.
- [ ] Future deploys: § 3 → § 6 from the repo root, with no `--only` needed on the backup
      once `meditation.db` exists.
- [ ] The switch is per-owner consent, not a global flag: each user turns it on from
      `/meditation/settings`. There is no server-side enable step, and enabling it twice
      is harmless (the producer's `originId` is stable, so a redelivered create is a
      409 the delivery layer treats as success).
- [ ] `MEDITATION_TODOS_API_URL` stays unset in `.env` unless something proxies
      `todo-service`: compose already supplies the production value. If a later compose
      edit ever drops that default, the switch answers **503 naming the variable** rather
      than guessing a port (`meditation-todo.controller.ts:267-275`) — that is a deploy
      mistake to fix in compose, not a runtime condition.

## 8. Rollback

- [ ] **Code**, all three together:
      `git checkout <the pre-deploy ref you recorded in § 0>`, then
      `docker compose up -d --build app meditation-service todo-service`.
- [ ] **⚠ Rolling back `todo-service` alone breaks the grant.** Old `todo-service` +
      this ref's `meditation-service` is exactly the 400 → 502 in § 5: every user who
      presses the switch gets `Couldn't turn on your daily task. Try again.` and no
      consent row. Roll the three back together, or leave `todo-service` forward and roll
      back only `app` + `meditation-service` (safe: older `meditation-service` never calls
      the grant route, and the widened allow-list grants nothing on its own).
- [ ] **Data:** the stack must be stopped first (`docker compose down` — never `-v`),
      then `npm run db:restore -w @life/db -- --from backup/<§4-stamp>-pinned`. The
      tool's `3002`/`3003` probe fail-closes on a running stack, and it takes a pinned
      pre-restore snapshot before overwriting anything
      (`packages/db/src/restore.ts:176-181`). There is no down-migration; a restore
      overwrites current state.
- [ ] **`meditation.db` stays.** On an introduction it did not exist before this deploy;
      on either path, do not delete it. Older code's `synchronize` reconciles **down**:
      `meditation_todo_toggle` and `outbox` are not in the older metadata, so they are
      dropped on the next boot of old code, taking every consent row and any pending
      intent with them (the same behaviour `production-deploy.md` § 9 documents for
      `meal.food.unit`). That is acceptable only because the switch is the single writer
      and each user re-enables it after a forward redeploy — but know it before you roll.
- [ ] **Never** rotate or regenerate `MEDITATION_MASTER_KEY`; **never**
      `docker compose down -v`; **never** delete `apps/*/data/`, `backup/` or `.env`.

## Hard lines

No one else does these: the `dev` → `main` promotion and any merge, stopping the stack,
`db:backup`, `db:restore`, `docker compose up` against production, and generating
`MEDITATION_MASTER_KEY`. A key's **value** never enters a doc, a log or a chat — names
only.

## Related (kept, not replaced)

- `docs/runbooks/production-deploy.md` — the baseline stack, its own verify/rollback
  detail; its "six SQLite databases" line predates this change
- `docs/runbooks/deploy-meal-stack.md` — the producer chapter this one mirrors, and the
  meal-side switch the shared `TodoSwitch` came from
- `docs/runbooks/deploy-todos-ux-refinements.md` — the `/todos` surface the produced task
  appears on
- Citations: `packages/db/src/paths.ts`, `compose.yaml:275-318` and `:717-746`
