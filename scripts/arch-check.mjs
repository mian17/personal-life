#!/usr/bin/env node
/**
 * Fail on an architecture violation that a static read can prove.
 *
 * Ten rules are mechanical, so they are checked here instead of in a review:
 *
 *   RULE 3 — one database per service. Two services may not resolve to the same
 *            store (the same mount holding the SQLite file, the same SQLite file
 *            inside it, or the same Postgres database name), and a directory
 *            named `apps/<name>-service` may not ship with no store at all.
 *   RULE 4 — the engine is the designated one. SQLite everywhere except the
 *            explicitly allowlisted Postgres services.
 *   RULE 5 — no service reaches into another service's store: no import of
 *            another service's source, no literal path to another service's
 *            database file. A comment naming such a path is prose, not access, so
 *            it is not reported. Diff-scoped, so a pre-existing violation on the
 *            base ref never fails an unrelated branch.
 *   RULE 6 — a variable a service cannot boot without is forwarded to its
 *            container: every read with no fallback that the service's own
 *            compose service does not pass through is a violation.
 *   RULE 7 — no workflow runs on a self-hosted runner: `runs-on` applies to a
 *            pull request from a fork as well, so a `self-hosted` label would
 *            hand a stranger the owner's machine. Comments are not judged, and
 *            every trigger is — a job reachable by hand is still reachable.
 *   RULE 8 — in development every service's database is `scratch.db` (AGENTS.md
 *            Contract 2, Rule 5): the dev generator's template may assign a
 *            `*_DB_PATH` no name but `data/scratch.db`, so a run leaves one
 *            uniformly-named file per service. The services' production defaults
 *            are not judged.
 *   RULE 9 — every BFF write that enqueues an intent drains it: a server action
 *            that awaits a function its producer module lists as a write must
 *            also call `kickPendingTodos()`, because no service can deliver the
 *            intent itself.
 *   RULE 10 — a run artifact is never committed: no tracked path lives under
 *            `docs/handoffs/` or `docs/research/`, because a handoff and a research
 *            note are scratch for the run that wrote them. The run read them that
 *            week; a later reader finds them describing a tree that has moved.
 *   RULE 11 — a route segment that paints an accent ships its own manifest: every
 *            `layout.tsx` rendering `<RouteLayout app="…">` must name a manifest
 *            through `routeLayoutMetadata(...)`, and that manifest and its declared
 *            icons must exist under `apps/app/public/`, because an install with no
 *            manifest gets a page screenshot instead of the area's icon.
 *   RULE 12 — every declared todo-intent producer is reachable: the relay's `PRODUCERS`
 *            names its descriptor, the origin it writes for is a `direction: 'write'`
 *            entry in the grant table, and every POST to a delivery route carries
 *            `originService`. A producer the relay never drains, or an origin the grant
 *            table refuses, spends the intent instead of delivering it.
 *
 * Rules 1 and 2 of AGENTS.md Contract 2 — every read flow goes through the cache's
 * `getThrough` loader, and the cache holds serialized rows (ciphertext), not
 * decrypted DTOs — need a reader, so they are not here, and there is no flag that
 * pretends otherwise. `.agents/skills/arch-boundary/SKILL.md` carries them.
 *
 * Rules 3, 4, 6, 8 and 9 judge the resulting topology (compose.yaml, the sources on
 * disk and the dev generator), never the diff: a branch that moves a service onto a
 * shared file is a violation even when its own line looks harmless, and a variable
 * compose.yaml never forwards is dead in the deployed artifact no matter which branch
 * dropped it.
 *
 * Exit 0 clean, 1 violations, 2 bad usage or a failed `git` call.
 *
 * Run: node scripts/arch-check.mjs [--worktree <path>] [--base <git-ref>] [--json]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, normalize, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The services the user named for Postgres. SQLite is this repo's default (the
 * `sqlite-default` rule), so adding an entry here is a human decision, not
 * something a diff may do on its own.
 */
export const POSTGRES_SERVICES = ['feedback-service'];

/**
 * The places `git` is installed. Fixed absolute paths, never a `PATH` search: a
 * writable directory in the caller's `PATH` could substitute the binary
 * (Sonar S4036), the same reason `scripts/sonar-autofix/receiver.mjs` resolves
 * its commands itself.
 */
const GIT_BINARIES = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];

/** Bad invocation, or a `git` call the checker cannot answer honestly. */
class InputError extends Error {}

/** One finding, in the shape every rule and both output modes use. */
function finding(file, line, rule, message) {
  return { file, line, rule, message };
}

/** The lines of a text. */
function linesOf(text) {
  return text.split('\n');
}

/** The leading spaces of one raw line. */
function indentOf(line) {
  return line.length - line.trimStart().length;
}

/** Everything after the first `marker` on the line that carries it. */
function afterMarker(text, marker) {
  const line = linesOf(text).find((candidate) => candidate.includes(marker));
  if (line === undefined) return undefined;
  return line.slice(line.indexOf(marker) + marker.length);
}

/** 1-based line of the first match, or 1 when the marker is absent. */
function lineOf(text, marker) {
  const index = linesOf(text).findIndex((line) => line.includes(marker));
  return index === -1 ? 1 : index + 1;
}

/** Strips the quotes compose allows around a scalar. */
function unquote(value) {
  const trimmed = value.trim();
  const quote = trimmed[0];
  if (quote !== "'" && quote !== '"') return trimmed;
  if (trimmed.length === 1 || !trimmed.endsWith(quote)) return trimmed;
  return trimmed.slice(1, -1);
}

/** Drops a trailing `# comment`: a `#` at line start or after whitespace. */
function stripComment(line) {
  const hash = line.indexOf('#');
  if (hash === -1) return line;
  if (hash === 0 || line[hash - 1].trim() === '') return line.slice(0, hash);
  return line;
}

/** `<key>: <value>` split at the first colon; a nested block leaves the value empty. */
function keyAndValue(body) {
  const colon = body.indexOf(':');
  if (colon === -1) return { key: '', value: '' };
  return { key: body.slice(0, colon).trim(), value: body.slice(colon + 1).trim() };
}

/** An empty compose service, filled in as its keys are read. */
function newService(name) {
  return { name, image: '', env: new Map(), mounts: [] };
}

/** One `KEY: value` entry of an `environment:` block. */
function writeEnvironment(service, body) {
  const { key, value } = keyAndValue(body);
  if (key) service.env.set(key, unquote(value));
}

/**
 * One `- host:container[:mode]` volume line. Both sides are kept: the host side
 * identifies the store, and the container side is how the store is found — a
 * service may mount a shared cache directory first and its own data directory
 * second, so "the first mount" is not the one holding the database.
 */
function addMount(service, spec) {
  const [host, container] = spec.split(':');
  const mount = { host: normalize(unquote(host)), container: normalize(unquote(container ?? '')) };
  if (mount.host) service.mounts.push(mount);
}

/** A 6-space `- key: value` or `- host:container` line under the open key. */
function readNested(service, key, body) {
  if (key === 'environment')
    writeEnvironment(service, body.startsWith('- ') ? body.slice(2) : body);
  if (key === 'volumes' && body.startsWith('- ')) addMount(service, body.slice(2));
}

/** `image:` is the only 4-space key whose value the checker reads. */
function openKey(service, body) {
  const { key, value } = keyAndValue(body);
  if (key === 'image') service.image = unquote(value);
  return key;
}

/** Folds one line into the parse state; false ends the `services:` block. */
function applyComposeLine(state, entry) {
  if (entry.indent === 0) return false;
  if (entry.indent === 2) {
    state.service = newService(keyAndValue(entry.body).key);
    state.services.set(state.service.name, state.service);
  } else if (state.service && entry.indent === 4) {
    state.key = openKey(state.service, entry.body);
  } else if (state.service) {
    readNested(state.service, state.key, entry.body);
  }
  return true;
}

/**
 * The `services:` block as a map of service name to image, environment and host
 * bind mounts.
 *
 * A hand-rolled indentation walk rather than a YAML parser: the repo's scripts
 * carry zero runtime dependencies and only three keys are read. Ceiling: block
 * scalars and the list form of `environment:` are not understood — add a real
 * parser if compose grows either.
 */
function readCompose(path) {
  const entries = linesOf(readFileSync(path, 'utf8'))
    .map(stripComment)
    .map((line) => ({ indent: indentOf(line), body: line.trim() }))
    .filter((entry) => entry.body);
  const start = entries.findIndex((entry) => entry.indent === 0 && entry.body === 'services:');

  const state = { services: new Map(), service: null, key: '' };
  if (start === -1) return state.services;
  for (const entry of entries.slice(start + 1)) {
    if (!applyComposeLine(state, entry)) break;
  }
  return state.services;
}

/**
 * The one finding a rule reports when compose.yaml is not a readable file. A
 * directory of that name is not a compose file either, and reading it would
 * throw a stack trace out of the process.
 */
function missingComposeFinding(worktree, rule) {
  const path = join(worktree, 'compose.yaml');
  if (existsSync(path) && statSync(path).isFile()) return null;
  const message = `compose.yaml is missing under ${worktree}; the topology is unreadable`;
  return finding('compose.yaml', 1, rule, message);
}

/** Every `apps/*` directory with its module read, `text` null when it has none. */
function appModules(worktree) {
  const apps = join(worktree, 'apps');
  if (!existsSync(apps)) return [];

  return readdirSync(apps, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, file: join('apps', entry.name, 'src', 'app.module.ts') }))
    .map((app) => {
      const absolute = join(worktree, app.file);
      return { ...app, text: existsSync(absolute) ? readFileSync(absolute, 'utf8') : null };
    });
}

/** The TypeORM driver an `app.module.ts` names, or null when it names none. */
function declaredEngine(moduleText) {
  const value = afterMarker(moduleText, 'type:');
  const engine = value === undefined ? undefined : value.split("'")[1];
  return engine ?? null;
}

/** The SQLite filename an `app.module.ts` falls back to, or null when it has none. */
function declaredDatabase(moduleText) {
  const value = afterMarker(moduleText, 'database:');
  if (value === undefined) return null;
  return value.split("'").find((part) => part.endsWith('.db')) ?? null;
}

/** `focus-service` → `FOCUS`: the prefix of a per-service `FOCUS_DB_PATH` override. */
function envPrefix(serviceName) {
  return serviceName.replaceAll('-service', '').replaceAll('-', '_').toUpperCase();
}

/**
 * The `POSTGRES_DB` a Postgres app talks to: the postgres compose service whose
 * name carries the app's base name (`feedback-service` → `postgres-feedback`),
 * falling back to the only postgres service in the file.
 */
function postgresDatabaseName(serviceName, composeServices) {
  const base = serviceName.replaceAll('-service', '');
  const servers = [...composeServices.values()].filter((service) =>
    service.image.startsWith('postgres'),
  );
  const server = servers.find((candidate) => candidate.name.includes(base)) ?? servers[0];
  return server?.env.get('POSTGRES_DB') ?? null;
}

/** The store a Postgres app resolves to, or null when compose names no database. */
function postgresStore(app, composeServices) {
  const dbName = postgresDatabaseName(app.name, composeServices);
  if (!dbName) return null;
  return {
    name: app.name,
    file: app.file,
    line: lineOf(app.text, 'type:'),
    kind: 'postgres',
    dbName,
  };
}

/** The mount whose container directory holds `dbPath`, or null when none does. */
function mountHolding(service, dbPath) {
  const mount = service?.mounts.find(
    (candidate) =>
      candidate.container &&
      (dbPath === candidate.container || dbPath.startsWith(`${candidate.container}/`)),
  );
  return mount ?? null;
}

/**
 * The store a SQLite app resolves to. `fileKey` is the database file as the host
 * sees it — note-service and meal-service both write a file *called* `life.db`,
 * but into their own `apps/<service>/data` mount, so the full path is the
 * identity and the basename alone is not.
 *
 * A path no mount holds (the module's own repo-relative default) stays under
 * `apps/<service>/`, which is per-service by construction and so can never be a
 * shared store: `bindKey` is null there rather than guessed.
 */
function sqliteStore(app, composeServices) {
  const service = composeServices.get(app.name);
  const override =
    service?.env.get('DB_PATH') ?? service?.env.get(`${envPrefix(app.name)}_DB_PATH`);
  const dbPath = override ?? declaredDatabase(app.text);
  if (!dbPath) return null;

  const bindKey = mountHolding(service, dbPath)?.host ?? null;
  return {
    name: app.name,
    file: app.file,
    line: lineOf(app.text, 'database:'),
    kind: 'sqlite',
    bindKey,
    fileKey: bindKey ? join(bindKey, basename(dbPath)) : join('apps', app.name, dbPath),
  };
}

/** Every store an app resolves to, or null when it declares no database. */
function storeOf(app, composeServices) {
  if (declaredEngine(app.text) === 'postgres') return postgresStore(app, composeServices);
  return sqliteStore(app, composeServices);
}

/** Why two Postgres stores are one, or null when they are distinct. */
function sharedPostgres(left, right) {
  const bothServers = left.kind === 'postgres' && right.kind === 'postgres';
  if (!bothServers || left.dbName !== right.dbName) return null;
  return `the postgres database ${left.dbName}`;
}

/**
 * Why two stores are the same store, or null when they are distinct. A SQLite
 * file and a Postgres database that share a name are separate servers holding
 * separate data, so only like kinds collide.
 */
function sharedStore(left, right) {
  const servers = sharedPostgres(left, right);
  if (servers) return servers;
  if (left.kind === 'postgres' || right.kind === 'postgres') return null;
  // "Mount", not "host bind path": a named volume is as shared as a directory.
  if (left.bindKey && left.bindKey === right.bindKey) return `the mount ${left.bindKey}`;
  if (left.fileKey === right.fileKey) return `the database file ${left.fileKey}`;
  return null;
}

/** One finding per pair of services that resolve to the same store. */
function sharedStoreFindings(stores) {
  return stores.flatMap((left, index) =>
    stores.slice(index + 1).flatMap((right) => {
      const reason = sharedStore(left, right);
      if (!reason) return [];
      const message = `${left.name} and ${right.name} share ${reason}`;
      return [finding(right.file, right.line, 3, message)];
    }),
  );
}

/** RULE 3 findings for one app: a missing store, or nothing at all. */
function storeFindings(app, composeServices) {
  if (app.text === null) {
    if (!app.name.endsWith('-service')) return [];
    const message = `${app.name} declares no database: there is no src/app.module.ts`;
    return [finding(app.file, 1, 3, message)];
  }

  const store = storeOf(app, composeServices);
  if (store) return [];

  // A Postgres app behind no postgres server has declared its database and is
  // missing the server; saying "declares no database" would send the reader
  // looking at the wrong file. Rule 4 reports the engine separately, by design.
  const query = declaredEngine(app.text) === 'postgres' ? engineMissingServer : noDatabase;
  return [finding(app.file, lineOf(app.text, 'type:'), 3, query(app.name))];
}

/** Rule 3's message for a Postgres app compose gives no server to. */
function engineMissingServer(name) {
  return `${name} declares 'postgres' but compose.yaml names no postgres server for it`;
}

/** Rule 3's message for an app with neither an engine nor a database. */
function noDatabase(name) {
  return `${name} declares no database; expected its own SQLite file or Postgres DB`;
}

/** RULE 3 — every service owns its store, and no two own the same one. */
export function checkDatabasePerService(worktree) {
  const missing = missingComposeFinding(worktree, 3);
  if (missing) return [missing];

  const composeServices = readCompose(join(worktree, 'compose.yaml'));
  const apps = appModules(worktree);
  const findings = apps.flatMap((app) => storeFindings(app, composeServices));
  const declared = apps.filter((app) => app.text !== null);
  const stores = declared.map((app) => storeOf(app, composeServices)).filter(Boolean);
  return [...findings, ...sharedStoreFindings(stores)];
}

/** What is wrong with one app's engine, or null when nothing is. */
function engineProblem(name, engine) {
  const allowlisted = POSTGRES_SERVICES.includes(name);
  if (engine === null) return `${name} declares no engine; expected 'better-sqlite3'`;
  if (engine !== 'better-sqlite3' && engine !== 'postgres') {
    return `${name} declares '${engine}'; expected 'better-sqlite3'`;
  }
  if (engine === 'postgres' && !allowlisted) {
    return `${name} declares 'postgres'; only ${POSTGRES_SERVICES.join(', ')} may`;
  }
  if (engine === 'better-sqlite3' && allowlisted) {
    return `${name} is allowlisted for postgres but declares 'better-sqlite3'`;
  }
  return null;
}

/** RULE 4 findings for one app. */
function engineFindings(app) {
  if (app.text === null) return [];
  const message = engineProblem(app.name, declaredEngine(app.text));
  if (message === null) return [];
  return [finding(app.file, lineOf(app.text, 'type:'), 4, message)];
}

/** RULE 4 — SQLite unless the user named Postgres for that service. */
export function checkEngineIsDesignated(worktree) {
  const missing = missingComposeFinding(worktree, 4);
  if (missing) return [missing];
  return appModules(worktree).flatMap((app) => engineFindings(app));
}

/** The path segments of one whitespace- or quote-delimited token of a line. */
function segmentsOf(token) {
  return token.split('/').filter(Boolean);
}

/** The tokens of a line, with quotes and tabs treated as separators. */
function tokensOf(line) {
  const spaced = line.replaceAll('"', ' ').replaceAll("'", ' ').replaceAll('\t', ' ');
  return spaced.split(' ').filter(Boolean);
}

/**
 * The service a segment run reaches into: a `..` climb into
 * `<service>/src/...`, or the owner of `<service>/data/...db` when no climb is
 * involved.
 */
function reachedService(segments) {
  const owner = segments.findIndex((segment) => segment.endsWith('-service'));
  if (owner === -1) return null;
  if (segments.includes('..')) return segments[owner];
  if (segments[owner + 1] !== 'data') return null;
  const namesDatabase = segments.slice(owner + 2).some((segment) => segment.endsWith('.db'));
  return namesDatabase ? segments[owner] : null;
}

/** The other service a line reaches into, or null when the line stays home. */
function crossedService(line) {
  for (const token of tokensOf(line)) {
    const reached = reachedService(segmentsOf(token));
    if (reached) return reached;
  }
  return null;
}

/** The service a repo-relative path belongs to, or null outside `apps/`. */
function serviceOfPath(file) {
  const [root, name] = file.split('/');
  return root === 'apps' ? name : null;
}

/**
 * True for a line that is all comment. Prose cannot import or open anything, so a
 * doc comment naming another service's path — the usual shape of "this mirrors
 * `apps/tags-service/src/tags/import.ts`" — is not a reach.
 *
 * ponytail: a *trailing* comment after live code is still judged, because telling
 * it apart from a string literal needs a tokenizer; add one if that ever fires.
 */
function isComment(line) {
  const trimmed = line.trimStart();
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
}

/**
 * RULE 5 findings in one file. A line the base ref already carries identically is
 * not this branch's doing, so only newly added lines are judged.
 */
export function findCrossServiceFindings({ file, content, baseContent }) {
  const importer = serviceOfPath(file);
  const baseLines = new Set(linesOf(baseContent));

  return linesOf(content).flatMap((line, index) => {
    if (baseLines.has(line) || isComment(line)) return [];
    const target = crossedService(line);
    if (!target || target === importer) return [];
    const message = `${importer ?? file} reaches into ${target}: ${line.trim()}`;
    return [finding(file, index + 1, 5, message)];
  });
}

/** The `git` this machine has, or an `InputError` naming the paths it tried. */
function gitBinary() {
  const found = GIT_BINARIES.find((candidate) => existsSync(candidate));
  if (found) return found;
  throw new InputError(`git not found in ${GIT_BINARIES.join(', ')}`);
}

/** The base ref's copy of a file, or '' when the ref does not carry it. */
function baseContentOf(worktree, base, file) {
  try {
    return execFileSync(gitBinary(), ['-C', worktree, 'show', `${base}:${file}`], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
}

/** A git answer, or an `InputError` naming one line of stderr — never a stack. */
function git(worktree, args) {
  try {
    return execFileSync(gitBinary(), ['-C', worktree, ...args], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = String(error.stderr ?? error.message)
      .trim()
      .split('\n')[0];
    throw new InputError(`git ${args.join(' ')} failed: ${detail}`);
  }
}

/** The lines of a git report, blanks dropped. */
function reportedLines(output) {
  return linesOf(output).filter((line) => line.trim());
}

/** True for a source file this rule judges, whether or not the branch deleted it. */
function isJudgeable(status, file) {
  const underSource = file.startsWith('apps/') || file.startsWith('packages/');
  return !status.startsWith('D') && file.endsWith('.ts') && underSource;
}

/** A path as git spelled it, without the quoting it adds for odd characters. */
function stripQuotes(path) {
  const trimmed = path.trim();
  const quoted = trimmed.startsWith('"') && trimmed.length > 1;
  return quoted ? trimmed.slice(1, -1) : trimmed;
}

/** The committed `.ts` files this branch adds or changes under `apps/` or `packages/`. */
function committedFiles(worktree, base) {
  const report = reportedLines(git(worktree, ['diff', '--name-status', `${base}...HEAD`]));
  return report.flatMap((line) => {
    const [status, ...paths] = line.split('\t');
    const file = paths[paths.length - 1];
    return isJudgeable(status, file) ? [file] : [];
  });
}

/**
 * The uncommitted `.ts` files of the same shape, renames followed to their new
 * path. `-uall` is load-bearing: plain `status` reports a new directory as one
 * untracked entry, so every file inside it would escape the rule.
 */
function uncommittedFiles(worktree) {
  const report = reportedLines(git(worktree, ['status', '--porcelain', '-uall']));
  return report.flatMap((line) => {
    const file = stripQuotes(line.slice(3).split(' -> ').pop());
    return isJudgeable(line.slice(0, 2), file) ? [file] : [];
  });
}

/** RULE 5 — no service reaches into another service's store. */
export function checkCrossServiceAccess(worktree, base) {
  const files = new Set([...committedFiles(worktree, base), ...uncommittedFiles(worktree)]);
  return [...files].flatMap((file) => {
    const absolute = join(worktree, file);
    const content = existsSync(absolute) ? readFileSync(absolute, 'utf8') : '';
    const baseContent = baseContentOf(worktree, base, file);
    return findCrossServiceFindings({ file, content, baseContent });
  });
}

/**
 * The variables a service reads without a fallback that compose.yaml is still right
 * not to forward, each for a reason a reviewer can check:
 *
 *   NODE_ENV                    — the image sets it (`ENV NODE_ENV=production` in
 *                                 every `apps/<name>/Dockerfile`), so compose
 *                                 forwarding it would be the redundancy, not the fix.
 *   APP_DEV_SKIP_ACCESS_GATE    — the dev-stack switch, documented in `apps/app/proxy.ts`
 *                                 as "Set ONLY on a dev command line …, never in a
 *                                 deployed service's environment". Forwarding it into a
 *                                 container would drop the Tailscale gate.
 *   OWNER_LOGIN                 — reaches the app container through its `env_file: .env`
 *                                 (first line of `.env.example`, and the deploy runbook's
 *                                 "two more reach containers through env_file"), so it is
 *                                 forwarded; only not through the `environment:` block this
 *                                 rule keys on. Adding it there would duplicate the source.
 */
export const NOT_FORWARDED_BY_DESIGN = ['NODE_ENV', 'APP_DEV_SKIP_ACCESS_GATE', 'OWNER_LOGIN'];

/** A `process.env` read as far as this rule can see it: a name and where it is. */
const DOT_READ = /process\.env\.([A-Za-z_$][\w$]*)/g;

/** A read whose name lives in a constant: `process.env[TODOS_API_URL_ENV]`. */
const BRACKET_READ = /process\.env\[([A-Za-z_$][\w$]*)\]/g;

/** `const NAME = 'VALUE'` — the only indirection a bracket read may resolve through. */
const NAMED_CONSTANT = /const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*'(\w+)'/g;

/** A `??` or `||` anywhere after the read gives it an answer, so it is not hard. */
const FALLBACK = /\?\?|\|\|/;

/**
 * The directories inside an app that are not the deployed service: tests never run
 * in a container, host-side CLIs (`apps/<name>/scripts`) are never copied into an
 * image (the Dockerfile copies `dist` only), and `node_modules`/`dist` are build
 * output.
 */
const NOT_SHIPPED = new Set(['node_modules', 'dist', 'test', 'scripts']);

/** Every `.ts`/`.tsx` file an app ships, or none when it has none. */
function sourceFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return NOT_SHIPPED.has(entry.name) ? [] : sourceFiles(path);
    }
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** Every `apps/<name>` that ships sources of its own, with those sources. */
function appSources(worktree) {
  const apps = join(worktree, 'apps');
  if (!existsSync(apps)) return [];
  return readdirSync(apps, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, files: sourceFiles(join(apps, entry.name)) }))
    .filter((app) => app.files.length > 0);
}

/**
 * The sources of every workspace package. A service may import the constant a
 * bracket read uses — `TODOS_API_URL_ENV` comes from `@life/service-kit` — so the
 * name is resolved where it is declared, not guessed from the read site.
 */
function sharedSources(worktree) {
  const packages = join(worktree, 'packages');
  if (!existsSync(packages)) return [];
  return readdirSync(packages, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => sourceFiles(join(packages, entry.name, 'src')));
}

/** The string-valued constants declared in `files`, keyed by name. */
function namedConstants(files) {
  const constants = new Map();
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(NAMED_CONSTANT)) {
      constants.set(match[1], match[2]);
    }
  }
  return constants;
}

/** True when the text after a read is an `??`/`||` fallback, not a bare concatenation. */
function hasFallback(afterRead) {
  return FALLBACK.test(afterRead);
}

/**
 * The variables one line reads with no fallback. Two shapes, because the code has
 * two: `process.env.NAME`, and `process.env[CONST]` where `CONST` is a string
 * literal declared in the sources this run resolved. A constant this run cannot
 * resolve is left alone rather than guessed at.
 */
function hardReadNames(line, constants) {
  if (isComment(line)) return [];

  const dotReads = [...line.matchAll(DOT_READ)]
    .filter((match) => !hasFallback(line.slice(match.index + match[0].length)))
    .map((match) => match[1]);
  const bracketReads = [...line.matchAll(BRACKET_READ)]
    .filter((match) => !hasFallback(line.slice(match.index + match[0].length)))
    .map((match) => constants.get(match[1]))
    .filter(Boolean);

  return [...dotReads, ...bracketReads].filter((name) => !NOT_FORWARDED_BY_DESIGN.includes(name));
}

/** Rule 6's message: the service, the variable, and what compose owes it. */
function refuserMessage(serviceName, variable) {
  return `${serviceName} reads ${variable} with no fallback, but its compose service does not forward it`;
}

/**
 * RULE 6 findings for one service: one per variable it cannot run without and its
 * container never receives, reported at the first place it is read.
 */
function unforwardedFindings({ serviceName, files, constants, forwarded, worktree }) {
  const firstRead = new Map();

  for (const file of files) {
    linesOf(readFileSync(file, 'utf8')).forEach((line, index) => {
      for (const variable of hardReadNames(line, constants)) {
        if (forwarded.has(variable) || firstRead.has(variable)) continue;
        firstRead.set(variable, { file: relative(worktree, file), line: index + 1 });
      }
    });
  }

  return [...firstRead].map(([variable, site]) => {
    return finding(site.file, site.line, 6, refuserMessage(serviceName, variable));
  });
}

/**
 * RULE 6 — a variable a service cannot boot without is forwarded to its
 * container.
 *
 * Mechanical because both halves are text: the sources say which names the service
 * reads with no fallback, compose.yaml says which names its container is handed,
 * and either the name is a key in that service's `environment:` block or it is not.
 * No runtime, no judgement.
 *
 * The bug it exists for, 2026-11-14: `MEAL_TODOS_API_URL`, `FOCUS_TODOS_API_URL`
 * and `OIDC_PRODUCER_*` were read with no fallback, written into dev's env file,
 * and never forwarded to the containers — three features dead in a shipped release
 * while every check stayed green, because nothing in CI ever compared the code's
 * requirements with compose.yaml.
 *
 * Topology-scoped like rules 3 and 4, not diff-scoped: the subject is the deployed
 * artifact, so a variable compose.yaml never forwards is dead whichever branch
 * dropped it, and an unrelated PR should not be the one to report it.
 *
 * One gap, stated rather than papered over: the IdP composes one setting name at
 * runtime — `OIDC_PRODUCER_${name}_REDIRECT_URIS` in `apps/idp/src/oidc/clients.ts`
 * — and no static read can see that. This rule judges statically-named hard reads
 * only; dynamically-composed names and boot-time crashes are covered by the
 * compose-boot CI job (a separate change).
 */
export function checkEnvForwarding(worktree) {
  const missing = missingComposeFinding(worktree, 6);
  if (missing) return [missing];

  const composeServices = readCompose(join(worktree, 'compose.yaml'));
  const shared = namedConstants(sharedSources(worktree));

  return appSources(worktree).flatMap((app) => {
    // A service this compose file does not deploy has no container to forward
    // into; rule 3 is the one that reports an app shipping with no store.
    const service = composeServices.get(app.name);
    if (service === undefined) return [];

    const constants = new Map([...shared, ...namedConstants(app.files)]);
    return unforwardedFindings({
      serviceName: app.name,
      files: app.files,
      constants,
      forwarded: new Set(service.env.keys()),
      worktree,
    });
  });
}

/** Every workflow file under `.github/workflows/`, as repo-relative paths. */
function workflowFiles(worktree) {
  const directory = join(worktree, '.github', 'workflows');
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((entry) => entry.endsWith('.yml') || entry.endsWith('.yaml'))
    .sort((a, b) => a.localeCompare(b))
    .map((entry) => join('.github', 'workflows', entry));
}

/**
 * RULE 7 — no workflow runs on a self-hosted runner.
 *
 * The failure it prevents: `runs-on` applies to a pull request opened from a fork
 * as much as to a branch of this repository, so a `self-hosted` label hands a
 * stranger's commit the owner's machine — its SSH keys, its other checkouts, its
 * network. Nothing in a green run's log shows that it happened. The one workflow
 * that named a runner of the owner's (`.github/workflows/sonarqube.yml`) was
 * deleted the day this repository went public.
 *
 * Every trigger is judged, `workflow_dispatch` included: a job reachable by hand is
 * still reachable, and an allowlist of triggers is a second thing to get wrong. A
 * comment is not judged — "no self-hosted state" in a doc comment is the rule being
 * obeyed, not broken — so each line is read with its comment stripped.
 */
export function checkNoSelfHostedRunners(worktree) {
  return workflowFiles(worktree).flatMap((file) => {
    const lines = linesOf(readFileSync(join(worktree, file), 'utf8'));
    return lines.flatMap((line, index) => {
      if (!stripComment(line).includes('self-hosted')) return [];
      const message = `${file} names a self-hosted runner; a PR-triggered job would run it on the owner's host`;
      return [finding(file, index + 1, 7, message)];
    });
  });
}

/** The opener of the generator's heredoc: `cat > "$TEMPLATE" <<EOF`. */
const TEMPLATE_OPENER = '<<EOF';

/** The line that closes it. Only the body between the two is the template. */
const TEMPLATE_CLOSER = 'EOF';

/** A `NAME=value` line pointing a service at a database file. */
const DB_PATH_ASSIGNMENT = /^([A-Z_]*DB_PATH)=(.+)$/;

/** The lines of the generator's heredoc body, numbered as its own file spells them. */
function templateLines(script) {
  const lines = linesOf(script).map((text, index) => ({ text, line: index + 1 }));
  const opener = lines.findIndex((entry) => entry.text.includes(TEMPLATE_OPENER));
  if (opener === -1) return [];

  const closer = lines.findIndex(
    (entry, index) => index > opener && entry.text.trim() === TEMPLATE_CLOSER,
  );
  return lines.slice(opener + 1, closer === -1 ? undefined : closer);
}

/** Every database path the template hands a service, with the line carrying it. */
function dbPathAssignmentsIn(script) {
  return templateLines(script).flatMap(({ text, line }) => {
    const match = DB_PATH_ASSIGNMENT.exec(stripComment(text));
    if (match === null) return [];
    return [{ variable: match[1], value: match[2].trim(), line }];
  });
}

/** Rule 8's message: the variable, the file it names, and the one name allowed. */
function scratchMessage(variable, value) {
  return `${variable} points dev at ${value}; every dev database is data/scratch.db`;
}

/**
 * RULE 8 — in development every service's database is `scratch.db`.
 *
 * The failure it prevents: four services read the one shared `DB_PATH`, so their dev
 * runs all land in `data/scratch.db` inside their own workspace. focus and
 * meditation each read a variable of their own, and a template that pointed them at
 * `data/focus.db` and `data/meditation.db` left one dev run with three
 * differently-named files — so "reset the dev data" began with working out which
 * service wrote which name. One name makes it one shape.
 *
 * Only the generator's template is judged: `scripts/setup-dev-env.sh` is the source
 * `.env.development` is copied from, so a `*_DB_PATH` line inside its heredoc is a
 * dev value by construction. The services' code defaults name their production
 * files on purpose and are never read here, which is why `data/focus.db` in
 * `compose.yaml` is the rule being obeyed, not broken.
 *
 * A value's basename is what a dev run leaves behind, so `./data/scratch.db` passes
 * and `data/meditation.db` does not. Topology-scoped like rules 3, 4 and 6, not
 * diff-scoped: the template on disk is the subject, so a feature-named file reaches
 * a dev run whichever branch added it. A worktree with no generator has no template
 * to misname and is silent.
 */
export function checkDevDatabaseIsScratch(worktree) {
  const file = join('scripts', 'setup-dev-env.sh');
  const path = join(worktree, file);
  if (!existsSync(path)) return [];

  return dbPathAssignmentsIn(readFileSync(path, 'utf8')).flatMap(({ variable, value, line }) => {
    if (basename(value) === 'scratch.db') return [];
    return [finding(file, line, 8, scratchMessage(variable, value))];
  });
}

/** The descriptor a module exports to declare itself a producer; the pattern is its name's tail. */
const PRODUCER_DESCRIPTOR = /export\s+const\s+([A-Za-z_$][\w$]*)_TODO_PRODUCER\b/;

/** The writes list declared beside it, as a readonly string array of function names. */
const PRODUCER_WRITES = /export\s+const\s+([A-Za-z_$][\w$]*)_TODO_WRITES\b[^=]*?=\s*\[([\s\S]*?)\]/;

/** One quoted function name inside such a list. */
const LISTED_NAME = /['"]([A-Za-z_$][\w$]*)['"]/g;

/** A named import, whose braces may span lines: `import { a, b as c } from '...'`. */
const NAMED_IMPORT = /import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;

/**
 * True for a file carrying the directive that makes it a server-action module,
 * top-level or on an inner function.
 *
 * A per-line `trimStart()` rather than `^\s*['"]use server['"]` under the `m` flag:
 * `\s` matches a newline, so an anchored `\s*` rescans ahead from every line start
 * and a file of blank or padded lines costs something like the square of its length.
 * One line at a time keeps every scan inside its own line, and `trimStart` strips
 * exactly the characters `\s` matches, so the set of lines this accepts is unchanged.
 */
function isServerAction(code) {
  return linesOf(code).some((line) => {
    const directive = line.trimStart();
    return directive.startsWith("'use server'") || directive.startsWith('"use server"');
  });
}

/** The drain call every enqueueing write owes. */
const DRAIN_CALL = /\bkickPendingTodos\s*\(/;

/** A block comment: quoted code in a docblock is prose, not an import. */
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;

/** The same text with its block comments blanked, so every later line number still holds. */
function codeOf(text) {
  return text.replace(BLOCK_COMMENT, (comment) => comment.replace(/[^\n]/g, ''));
}

/** A file's path with its extension dropped, so a module specifier can be compared with it. */
function moduleKey(path) {
  return path.replace(/\.(tsx?|jsx?)$/, '');
}

/**
 * The repo-relative module a specifier names, or null for one a static read cannot
 * follow (a package, `next/cache`, an alias other than this app's `@/`).
 */
function specifierTarget(fromFile, specifier) {
  if (specifier.startsWith('@/')) return moduleKey(join('apps', 'app', specifier.slice(2)));
  if (specifier.startsWith('.')) return moduleKey(normalize(join(dirname(fromFile), specifier)));
  return null;
}

/** The 1-based line one match starts on. */
function lineAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

/** Every `apps/app` module that exports a todo producer descriptor. */
function producerModules(worktree) {
  return sourceFiles(join(worktree, 'apps', 'app')).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    const descriptor = PRODUCER_DESCRIPTOR.exec(text);
    if (descriptor === null) return [];
    return [{ file: relative(worktree, file), text, prefix: descriptor[1] }];
  });
}

/** Rule 9's message for a producer module that declares no writes list. */
function missingWritesListMessage(file, prefix) {
  return `${file} exports ${prefix}_TODO_PRODUCER but declares no ${prefix}_TODO_WRITES beside it; rule 9 cannot tell which of its writes owe a drain`;
}

/** Rule 9's message for an awaited producer write the file never drains. */
function undrainedWriteMessage(write) {
  return `awaits ${write}() but never calls kickPendingTodos(); the intent that write enqueues would sit pending until an unrelated action drained it`;
}

/** The functions each producer module declares can enqueue, keyed by module path. */
function declaredProducerWrites(worktree) {
  const writes = new Map();
  const findings = [];

  for (const { file, text, prefix } of producerModules(worktree)) {
    const declared = PRODUCER_WRITES.exec(codeOf(text));
    if (declared === null || declared[1] !== prefix) {
      const message = missingWritesListMessage(file, prefix);
      findings.push(finding(file, lineOf(text, '_TODO_PRODUCER'), 9, message));
      continue;
    }
    const names = [...declared[2].matchAll(LISTED_NAME)].map((entry) => entry[1]);
    writes.set(moduleKey(file), new Set(names));
  }

  return { writes, findings };
}

/** Every `apps/app` file that declares a server action, with its code text. */
function serverActionFiles(worktree) {
  return sourceFiles(join(worktree, 'apps', 'app')).flatMap((file) => {
    const code = codeOf(readFileSync(file, 'utf8'));
    return isServerAction(code) ? [{ file: relative(worktree, file), code }] : [];
  });
}

/** One file's imports, as the name it imports, the local name it uses, and its specifier. */
function namedImportsOf(code) {
  return [...code.matchAll(NAMED_IMPORT)].flatMap((statement) =>
    statement[1]
      .split(',')
      .map((clause) => clause.trim())
      .filter(Boolean)
      .map((clause) => {
        // A literal separator, not `/\s+as\s+/`: the clause is trimmed, and a
        // quantified whitespace class is what made that pattern backtrack.
        const [imported, alias] = clause.split(' as ');
        return {
          imported: imported.trim(),
          local: (alias ?? imported).trim(),
          specifier: statement[2],
        };
      }),
  );
}

/** The producer writes one server-action file awaits without draining the queue anywhere in it. */
function uncoveredProducerWrites({ file, code }, writes) {
  if (DRAIN_CALL.test(code)) return [];

  return namedImportsOf(code).flatMap(({ imported, local, specifier }) => {
    const declared = writes.get(specifierTarget(file, specifier));
    if (declared === undefined || !declared.has(imported)) return [];

    // `String.raw` so the pattern reads as the regex it is; `local` is a binding name
    // taken from an import clause, so no character of it is pattern syntax.
    const awaited = new RegExp(String.raw`await\s+${local}\s*\(`).exec(code);
    if (awaited === null) return [];
    return [finding(file, lineAt(code, awaited.index), 9, undrainedWriteMessage(imported))];
  });
}

/**
 * RULE 9 — every BFF write that enqueues an intent drains it.
 *
 * The failure it prevents: meditation's goal save wrote the settings row, and
 * meditation-service enqueued a `todos.rename` inside that same write — but the action
 * never called `kickPendingTodos()`, so the intent sat pending until some unrelated write
 * happened to drain the queue. The owner's open task kept its old `Sit N min` title, the
 * screen disagreed with the goal the user had just saved, and every test was green because
 * none of them asked who delivers.
 *
 * Delivery cannot happen at the producer: `origin_grant` in todo-service is keyed
 * `(ownerSub, clientId)`, the grant belongs to the BFF's client id, and `clientCredentials`
 * is disabled in the IdP — so no service holds a credential that could send the intent. The
 * action that performed the write owns the drain, and this rule is what keeps that pairing
 * from being remembered by hand.
 *
 * The registry is the code itself: a module that exports a producer descriptor declares
 * the functions that can enqueue beside it as a list of string literals, and a producer
 * module without that list is a finding. Every `apps/app` file that declares a
 * server action is then read for an awaited call of one of those names; a file that awaits
 * one without calling `kickPendingTodos()` anywhere is reported. Adding a producer, or a
 * write to one, extends the rule — nothing drifts past a hand-maintained table.
 *
 * What it deliberately cannot see, because it is a static read of imports and call sites: a
 * write reached through an alias of the module, a re-export or a wrapper (`await save(row)`,
 * where `save` is the api function), a write awaited through a combinator (`await
 * Promise.all(items.map(() => createMealEntry(item)))`) or a dynamic import. It also judges
 * the file, not the call: a file that kicks for one write and forgets another still passes,
 * because pairing a kick with the write it follows needs control flow. That pairing is a
 * test's job — `apps/app/test/routes-meditation-settings.test.tsx` proves the goal save's
 * kick lands after the write, and only on success.
 *
 * Topology-scoped like rules 3, 4, 6 and 8, not diff-scoped: the sources on disk are the
 * subject, so a forgotten kick is reported whichever branch dropped it.
 */
export function checkProducerWritesDrain(worktree) {
  const { writes, findings } = declaredProducerWrites(worktree);

  return [
    ...findings,
    ...serverActionFiles(worktree).flatMap((action) => uncoveredProducerWrites(action, writes)),
  ];
}

/** The relay module: the producer registry lives here, and so does the one raw delivery call. */
const RELAY_MODULE = join('apps', 'app', 'lib', 'outbox-relay.ts');

/** The service module whose grant table decides what an origin may do. */
const GRANT_TABLE_MODULE = join(
  'apps',
  'todo-service',
  'src',
  'todos',
  'dto',
  'grant-own-origin.dto.ts',
);

/** Where a producer reaches todo-service: one client module per producer, every one scanned. */
const CLIENT_MODULES = join('apps', 'app', 'lib');

/** A bare identifier, as a registry entry or a body expression spells one. */
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

/** A module's comment-stripped code, or null when there is no readable file there. */
function moduleCode(worktree, path) {
  const absolute = join(worktree, path);
  if (!existsSync(absolute) || !statSync(absolute).isFile()) return null;
  return codeOf(readFileSync(absolute, 'utf8'));
}

/**
 * The text a block encloses: `opener` matches everything up to and including the block's
 * opening delimiter, and `close` is the character that ends it. Null when the file has no such
 * block, or the block never closes.
 *
 * Depth is counted, because the grant table's rows carry braces of their own: the first `}`
 * a hand-rolled scan met would be a row's, and the table would be read as one row long.
 */
function enclosedBy(code, opener, close) {
  const opened = opener.exec(code);
  if (opened === null) return null;

  const open = opened[0].slice(-1);
  const start = opened.index + opened[0].length;
  let depth = 1;
  for (let index = start; index < code.length; index += 1) {
    if (code[index] === open) depth += 1;
    else if (code[index] === close) depth -= 1;
    if (depth === 0) return code.slice(start, index);
  }
  return null;
}

/** The producer constants the relay drains, as its `PRODUCERS` literal names them, or null. */
function relayedProducers(code) {
  const literal = enclosedBy(code, /\bPRODUCERS\b[^=]*=\s*\[/, ']');
  if (literal === null) return null;
  return new Set([...literal.matchAll(IDENTIFIER)].map((entry) => entry[0]));
}

/** Rule 12's message for a descriptor the relay's registry does not name. */
function unwiredProducerMessage(name) {
  return `${name} is exported but absent from PRODUCERS in ${RELAY_MODULE}; the relay never drains this producer, so every intent it queues sits pending forever`;
}

/** Rule 12's message for a relay that cannot be read at all. */
function unreadableRelayMessage() {
  return `${RELAY_MODULE} is missing or unreadable, so no producer can be shown to be drained; a gate that reads no registry must never look green`;
}

/** Rule 12's message for a relay carrying no `PRODUCERS` literal. */
function unlocatedRegistryMessage() {
  return `${RELAY_MODULE} declares no PRODUCERS array literal, so the producers it drains cannot be read and their reachability is unverified`;
}

/**
 * The first assertion: a declared producer is one the relay's registry names. A descriptor the
 * relay never reads queues intents no one delivers.
 */
function unwiredProducerFindings(worktree) {
  const code = moduleCode(worktree, RELAY_MODULE);
  if (code === null) return [finding(RELAY_MODULE, 1, 12, unreadableRelayMessage())];

  const relayed = relayedProducers(code);
  if (relayed === null) return [finding(RELAY_MODULE, 1, 12, unlocatedRegistryMessage())];

  return producerModules(worktree).flatMap(({ file, text, prefix }) => {
    const name = `${prefix}_TODO_PRODUCER`;
    if (relayed.has(name)) return [];
    return [finding(file, lineOf(text, name), 12, unwiredProducerMessage(name))];
  });
}

/** The `service:` literal a producer descriptor names, or null when it names none. */
function producerOrigin(code) {
  const named = /service\s*:\s*(['"])([^'"]+)\1/.exec(code);
  return named === null ? null : named[2];
}

/** One `'origin': { direction: … }` row of the grant table: the origin, then its direction. */
const GRANT_ROW = /(['"])([A-Za-z][\w-]*)\1\s*:\s*\{[^}]*?\bdirection\s*:\s*(['"])(\w+)\3/g;

/** What the grant table allows each origin to do, or null when the table cannot be located. */
function grantDirections(code) {
  const table = enclosedBy(code, /\bSELF_SERVICE_GRANT\b[^=]*=\s*\{/, '}');
  if (table === null) return null;
  return new Map([...table.matchAll(GRANT_ROW)].map((row) => [row[2], row[4]]));
}

/** Rule 12's message for an origin the grant table does not let write. */
function unwritableOriginMessage({ name, origin, direction }) {
  const granted = direction === null ? 'no direction' : `direction: '${direction}'`;
  return `${name} names ${origin}, which SELF_SERVICE_GRANT grants ${granted}; only a write origin may deliver, so todo-service answers 403 and the relay publishes the intent as revoked`;
}

/** Rule 12's message for a descriptor that names no origin at all. */
function unnamedOriginMessage(name) {
  return `${name} declares no service literal, so SELF_SERVICE_GRANT cannot say what its origin may do and its reachability is unverified`;
}

/** Rule 12's message for a grant table that cannot be read at all. */
function unreadableGrantTableMessage() {
  return `${GRANT_TABLE_MODULE} is missing or unreadable, so no origin can be shown to be writable; a gate that reads no grant table must never look green`;
}

/** Rule 12's message for the DTO module carrying no `SELF_SERVICE_GRANT` table. */
function unlocatedGrantTableMessage() {
  return `${GRANT_TABLE_MODULE} declares no SELF_SERVICE_GRANT table, so no direction can be read and every producer's origin is unverified`;
}

/**
 * The second assertion: every producer writes.
 *
 * One-directional on purpose — every producer must be a write origin, not every origin a
 * producer. `focus-service` is `direction: 'read'` and has no descriptor, so it is never
 * judged here; a rule that demanded a producer per origin would fail on the one origin that
 * is meant to read.
 */
function unwritableOriginFindings(worktree) {
  const code = moduleCode(worktree, GRANT_TABLE_MODULE);
  if (code === null) return [finding(GRANT_TABLE_MODULE, 1, 12, unreadableGrantTableMessage())];

  const directions = grantDirections(code);
  if (directions === null) {
    return [finding(GRANT_TABLE_MODULE, 1, 12, unlocatedGrantTableMessage())];
  }

  return producerModules(worktree).flatMap(({ file, text, prefix }) => {
    const name = `${prefix}_TODO_PRODUCER`;
    const origin = producerOrigin(codeOf(text));
    if (origin === null) return [finding(file, lineOf(text, name), 12, unnamedOriginMessage(name))];

    const direction = directions.get(origin) ?? null;
    if (direction === 'write') return [];
    const line = lineOf(text, 'service:');
    return [finding(file, line, 12, unwritableOriginMessage({ name, origin, direction }))];
  });
}

/** A route expression: the string or template literal whose content names a todo route. */
const TODO_ROUTE = /(['"`])(\/api\/todos\/origin[^'"`]*)\1/g;

/**
 * The three routes an intent is delivered to. `/api/todos/origin-grant` and
 * `/api/todos/origin/open` share the prefix and are not among them: the first writes a grant
 * and the second reads the owner's open tasks, so judging either would be wrong.
 */
const DELIVERY_ROUTES = [
  /^\/api\/todos\/origin$/,
  /^\/api\/todos\/origin\/[^/]+\/complete$/,
  /^\/api\/todos\/origin\/[^/]+\/rename$/,
];

/** True for a path an intent is posted to. */
function isDeliveryRoute(route) {
  return DELIVERY_ROUTES.some((shape) => shape.test(route));
}

/** A call naming a method other than POST reads, patches or deletes; it delivers nothing. */
const NOT_A_POST = /\bmethod\s*:\s*(['"])(?!POST\b)[A-Z]+\1/;

/**
 * The arguments that follow a route literal, up to the parenthesis closing its call.
 *
 * Counted forward from the path rather than backward to the call's opening parenthesis: the
 * path is the argument naming the route, and an argument before it may carry parentheses of
 * its own. Null when the call never closes, so the caller can say it could not read the
 * request instead of assuming the request carried the origin.
 */
function argumentsAfter(code, from) {
  let depth = 0;
  for (let index = from; index < code.length; index += 1) {
    const character = code[index];
    if (character === '(' || character === '{' || character === '[') depth += 1;
    else if (character === ')' || character === '}' || character === ']') depth -= 1;
    if (depth < 0) return code.slice(from, index);
  }
  return null;
}

/** The expression a call passes as its body, or null when it passes none. */
function bodyOf(args) {
  const declared = /\bbody\s*:/.exec(args);
  return declared === null ? null : args.slice(declared.index + declared[0].length);
}

/**
 * The members of the type `name` is annotated with in this code, or '' when none of its
 * annotations names a declared interface.
 *
 * Every annotation of that name is tried, not the first: a body expression reads
 * `body: JSON.stringify(body)` like an annotation, and `JSON` is capitalised, so the first
 * match is the call site rather than the signature. The declaration is what settles it.
 */
function annotatedMembers(code, name) {
  // `name` is a binding read out of a body expression, so no character of it is pattern syntax.
  const annotations = code.matchAll(new RegExp(String.raw`\b${name}\s*:\s*([A-Z][\w]*)\b`, 'g'));

  for (const annotation of annotations) {
    const opener = new RegExp(String.raw`\binterface\s+${annotation[1]}\b[^{;]*\{`);
    const members = enclosedBy(code, opener, '}');
    if (members !== null) return members;
  }
  return '';
}

/**
 * True when a body carries the origin: it names `originService` itself, or it passes a value
 * whose declared type has that member — the typed path, where the interface is the guarantee
 * and the call site is only `JSON.stringify(body)`.
 */
function carriesOrigin(body, code) {
  if (body === null) return false;
  if (body.includes('originService')) return true;
  return [...body.matchAll(IDENTIFIER)].some(([name]) =>
    annotatedMembers(code, name).includes('originService'),
  );
}

/** Every delivery call site under the client modules, with the file and text it sits in. */
function deliveryCallSites(worktree) {
  return sourceFiles(join(worktree, CLIENT_MODULES)).flatMap((absolute) => {
    const file = relative(worktree, absolute);
    const code = codeOf(readFileSync(absolute, 'utf8'));

    return [...code.matchAll(TODO_ROUTE)].flatMap((literal) => {
      if (!isDeliveryRoute(literal[2])) return [];
      return [
        {
          file,
          code,
          route: literal[2],
          line: lineAt(code, literal.index),
          args: argumentsAfter(code, literal.index + literal[0].length),
        },
      ];
    });
  });
}

/** Rule 12's message for a delivery whose body, and body type, name no origin. */
function unstatedOriginMessage(route) {
  return `delivers to ${route} with no originService in its body and none in the type that body names; todo-service answers 403 because no grant names the origin, so the relay publishes the intent as revoked`;
}

/** Rule 12's message for a delivery call this rule cannot read to its end. */
function unreadableDeliveryMessage(route) {
  return `posts to ${route} in a call that never closes, so whether its body carries originService is unverified`;
}

/** One finding per delivery call that is not a POST, or carries no origin. */
function deliveryFindings({ file, code, route, line, args }) {
  if (args === null) return [finding(file, line, 12, unreadableDeliveryMessage(route))];
  if (NOT_A_POST.test(args)) return [];
  if (carriesOrigin(bodyOf(args), code)) return [];
  return [finding(file, line, 12, unstatedOriginMessage(route))];
}

/** Rule 12's message for a client tree with no delivery call in it to read. */
function noDeliverySiteMessage() {
  return `no delivery POST was found under ${CLIENT_MODULES}, so this rule can prove nothing about the origin a producer sends; an empty scan must never look green`;
}

/**
 * The third assertion: every delivery POST names the origin it acts for. A delivery the
 * service cannot attribute to a grant is refused, and the relay records the refusal as
 * revocation — so the intent is spent rather than delivered.
 */
function unstatedOriginFindings(worktree) {
  const sites = deliveryCallSites(worktree);
  if (sites.length === 0) return [finding(CLIENT_MODULES, 1, 12, noDeliverySiteMessage())];
  return sites.flatMap((site) => deliveryFindings(site));
}

/**
 * RULE 12 — every declared todo-intent producer is reachable.
 *
 * The failure it prevents: a producer is declared and never wired. `meal-api.ts` and
 * `meditation-api.ts` each export a `*_TODO_PRODUCER`, and the descriptor alone delivers
 * nothing — three separate pieces of code have to agree with it. The relay drains what its
 * `PRODUCERS` literal names, so a descriptor missing from that list queues intents nobody
 * reads: the user logs a meal, the task never moves, and every test is green because none of
 * them asked who drains. The grant table decides what an origin may do, so a producer the
 * table calls `direction: 'read'` is refused `403` on delivery — and the relay records a
 * `403` as revocation and publishes the row, so the intent is spent rather than delivered.
 * The delivery itself has to name the origin it acts for, because the route looks that name
 * up in the caller's grants and a body without it has nothing to look up.
 *
 * Three assertions, all static reads of literals and call sites:
 *
 *   1. WIRED — every `apps/app` module exporting a `*_TODO_PRODUCER` has that constant named
 *      inside the `PRODUCERS` array literal in `apps/app/lib/outbox-relay.ts`.
 *   2. WRITE GRANT — the `service:` literal each descriptor names is an origin
 *      `SELF_SERVICE_GRANT` grants `direction: 'write'`. One-directional on purpose: every
 *      producer must be a write origin, not every origin a producer. `focus-service` is
 *      `direction: 'read'` and has no producer, so this rule never judges it.
 *   3. ORIGIN ON THE WIRE — every POST under `apps/app/lib` whose path is a delivery route
 *      carries `originService`, in the body itself or in the type that body names. The
 *      delivery routes are exactly three shapes — `POST <base>/api/todos/origin`,
 *      `POST <base>/api/todos/origin/<id>/complete` and
 *      `POST <base>/api/todos/origin/<id>/rename`. `/api/todos/origin-grant` and
 *      `/api/todos/origin/open` share the prefix and are deliberately not delivery routes:
 *      the first writes a grant and the second reads, so judging either would be wrong.
 *
 * Absent input is a finding, never a pass. A relay that cannot be read, a `PRODUCERS` literal
 * that cannot be located, a grant table that cannot be located, and a client tree with no
 * delivery POST in it at all are each reported, because a gate that read nothing must not look
 * green. That mirrors rule 7's unparsable workflow and rule 9's producer module with no
 * declared writes list: the missing input is the finding, not a reason to stay quiet.
 *
 * What it deliberately cannot see, because it is a static read of literals and call sites: a
 * producer reached through an alias or a re-export (a descriptor spread into a second constant,
 * a `PRODUCERS` built by `.concat`), a queue `area` typo — a wrong area makes the relay read
 * `404` and publish nothing, silently, and this rule says nothing about it — a body type
 * declared in another module, and an annotation matched by parameter name rather than resolved
 * through scope. It also proves the origin FIELD is present, never that its VALUE is correct:
 * an intent that sends `meal-service` for a meditation write passes here and is a `403` at
 * runtime.
 *
 * Topology-scoped like rules 3, 4, 6, 8, 9, 10 and 11: the sources on disk are the subject, so
 * a producer declared on any branch is judged.
 */
export function checkProducerWritesAreReachable(worktree) {
  return [
    ...unwiredProducerFindings(worktree),
    ...unwritableOriginFindings(worktree),
    ...unstatedOriginFindings(worktree),
  ];
}

/** The directories whose every file is a run's output: gitignored, never a shipping artifact. */
const RUN_ARTIFACT_DIRECTORIES = ['docs/handoffs/', 'docs/research/'];

/** Every path git tracks in the worktree; a `git` that cannot answer raises `InputError`. */
function trackedPaths(worktree) {
  return reportedLines(git(worktree, ['ls-files']));
}

/** True for a tracked path inside a directory a run writes and does not commit. */
function isRunArtifact(path) {
  return RUN_ARTIFACT_DIRECTORIES.some((directory) => path.startsWith(directory));
}

/** Rule 10's message: the path, and where that content belonged instead. */
function runArtifactMessage(path) {
  return `${path} is a run artifact and may not be committed: run output belongs in the gitignored scratch dirs`;
}

/**
 * RULE 10 — a run artifact is never committed.
 *
 * The failure it prevents: `docs/handoffs/` and `docs/research/` were tracked, and
 * between them they held eleven files written for the run that produced them — an
 * audit of the docs tree, one run's coverage handoff, and nine research notes gathered
 * before any code was written. A tracked report reads as current long after the branch
 * it described, so the next reader trusts a snapshot of a tree that has moved, and
 * every run that adds one grows the repository by prose nobody re-reads. Both
 * directories are gitignored now, so a commit only ever records one by force — or by
 * being there before the ignore line.
 *
 * Whole-tree, not diff-scoped like rules 3, 4, 6, 8 and 9: the tracked set is the
 * subject, so a note committed ten branches ago is reported whichever branch is being
 * reviewed. A path carries no line of its own, so every finding points at the file's
 * first line. A worktree git cannot answer for raises the same `InputError` the rest of
 * the checker does, never a silent pass.
 */
export function checkRunArtifactsAreUntracked(worktree) {
  return trackedPaths(worktree).flatMap((path) => {
    if (!isRunArtifact(path)) return [];
    return [finding(path, 1, 10, runArtifactMessage(path))];
  });
}

/** Every `layout.tsx` under a directory, skipping any `node_modules` inside it. */
function segmentLayouts(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : segmentLayouts(path);
    return entry.name === 'layout.tsx' ? [path] : [];
  });
}

/** A layout that paints an accent: the segment owns an install identity, so it owes a manifest. */
const PAINTS_ACCENT = /<RouteLayout\s+app="[^"]+"/;

/** The manifest path a layout declares, or none. */
const DECLARED_MANIFEST = /routeLayoutMetadata\(\s*'([^']*\.json)'/;

/** True for the public asset a manifest entry or a declared path names. */
function publicAssetExists(publicDirectory, declaredPath) {
  return existsSync(join(publicDirectory, String(declaredPath).replace(/^\//, '')));
}

/** One finding per icon a manifest declares that is not on disk; an unreadable manifest is one finding. */
function missingManifestAssets({ layout, manifestPath, publicDirectory, manifestFile }) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  } catch {
    return [
      finding(layout, 1, 11, `${layout} declares ${manifestPath}, which is not readable JSON`),
    ];
  }

  return (manifest.icons ?? [])
    .filter((icon) => !publicAssetExists(publicDirectory, icon.src))
    .map((icon) =>
      finding(
        layout,
        1,
        11,
        `${layout} declares ${manifestPath}, whose icon ${icon.src} is not in apps/app/public/`,
      ),
    );
}

/** Every gap one layout has between painting an accent and shipping an install identity. */
function manifestFindings(worktree, file) {
  const text = readFileSync(file, 'utf8');
  if (!PAINTS_ACCENT.test(text)) return [];

  const layout = relative(worktree, file);
  const declared = DECLARED_MANIFEST.exec(text);
  if (declared === null) {
    return [
      finding(
        layout,
        1,
        11,
        `${layout} paints an accent but declares no manifest through routeLayoutMetadata(...)`,
      ),
    ];
  }

  const publicDirectory = join(worktree, 'apps', 'app', 'public');
  const manifestPath = declared[1];
  const manifestFile = join(publicDirectory, manifestPath.replace(/^\//, ''));
  if (!existsSync(manifestFile)) {
    return [
      finding(
        layout,
        1,
        11,
        `${layout} declares ${manifestPath}, which is not in apps/app/public/`,
      ),
    ];
  }

  return missingManifestAssets({ layout, manifestPath, publicDirectory, manifestFile });
}

/**
 * RULE 11 — a route segment that paints an accent ships its own manifest.
 *
 * The failure it prevents: `/meditation` shipped for two releases with an accent
 * scope, a Lucide nav and no manifest, so an iPhone Home Screen install got a page
 * screenshot and a Safari-framed launch while every other area got its icon and a
 * standalone window. Nothing failed, because the manifest table was a hand-maintained
 * list and this segment had simply been left off it. The rule reads the code instead:
 * a layout that renders `<RouteLayout app="…">` owns an accent, so it must name its
 * manifest through `routeLayoutMetadata(...)`, and that manifest and every icon it
 * declares must exist under `apps/app/public/`. A missing or unparsable manifest is a
 * finding, never a silent pass, and never a thrown error.
 *
 * Topology-scoped like rules 3, 4, 6, 8, 9 and 10: the checkouts on disk are the
 * subject, so a segment added on any branch is judged. A layout with no `<RouteLayout
 * app=` at all paints nothing of its own — the root layout is the example — so it is
 * not judged.
 */
export function checkRouteSegmentsShipManifests(worktree) {
  const layouts = segmentLayouts(join(worktree, 'apps', 'app', 'app'));
  return layouts.flatMap((file) => manifestFindings(worktree, file));
}

/** Every finding across the ten rules, in rule order. */
export function runChecks({ worktree, base }) {
  return [
    ...checkDatabasePerService(worktree),
    ...checkEngineIsDesignated(worktree),
    ...checkCrossServiceAccess(worktree, base),
    ...checkEnvForwarding(worktree),
    ...checkNoSelfHostedRunners(worktree),
    ...checkDevDatabaseIsScratch(worktree),
    ...checkProducerWritesDrain(worktree),
    ...checkProducerWritesAreReachable(worktree),
    ...checkRunArtifactsAreUntracked(worktree),
    ...checkRouteSegmentsShipManifests(worktree),
  ];
}

/** `--worktree`, `--base`, `--json`; anything else is a usage error. */
export function parseArgs(argv) {
  const options = { worktree: process.cwd(), base: 'origin/dev', json: false };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--json') {
      options.json = true;
    } else if (argument === '--worktree' || argument === '--base') {
      const value = argv[index + 1];
      if (value === undefined) throw new InputError(`${argument} needs a value`);
      options[argument.slice(2)] = value;
      index += 1;
    } else {
      throw new InputError(`unknown argument: ${argument}`);
    }
  }

  return options;
}

/** Human lines as `file:line — rule N — message`, or the JSON shape. */
function report(findings, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ findings, ok: findings.length === 0 }, null, 2)}\n`);
    return;
  }
  for (const { file, line, rule, message } of findings) {
    process.stdout.write(`${file}:${line} — rule ${rule} — ${message}\n`);
  }
}

/** The worktree to judge, refusing a path `git` could not be asked about. */
function worktreeOf(raw) {
  const worktree = resolve(raw);
  if (!existsSync(worktree)) throw new InputError(`worktree does not exist: ${worktree}`);
  if (!statSync(worktree).isDirectory()) {
    throw new InputError(`worktree is not a directory: ${worktree}`);
  }
  return worktree;
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    const worktree = worktreeOf(options.worktree);

    const findings = runChecks({ worktree, base: options.base });
    report(findings, options.json);
    return findings.length === 0 ? 0 : 1;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = main();
}
