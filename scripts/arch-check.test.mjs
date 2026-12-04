/**
 * Guards the ten mechanical architecture rules in `scripts/arch-check.mjs`.
 *
 * Rule 3 (one database per service) and rule 4 (the designated engine) judge the
 * topology on disk, so each is fed a throwaway worktree holding only the files
 * the assertion needs — plus the real checkout, to prove today's tree is clean.
 * Rule 5 (no cross-service reach) is judged on new lines only, so its cases differ
 * by the base content, by whether the line is code or comment, and by whether git
 * lists the file at all (a new directory). Rule 6 (a required variable is
 * forwarded) is fed fixtures too, one per read shape: dot access, bracket access
 * through a constant (declared in the same app and in a workspace package), and a
 * read that has a fallback and must stay silent. Rule 7 (no self-hosted runner) is
 * planted a workflow to fail on — under `pull_request` and under
 * `workflow_dispatch`, because it bans the runner whatever the trigger — and
 * checked against the real checkout, which carries the phrase in two doc comments
 * and must stay clean. Rule 8 (the dev database is `scratch.db`) is fed a
 * generator template naming one service's file after itself, and one whose every
 * `*_DB_PATH` is `scratch.db`, which must stay silent; it too reads the real
 * checkout. Rule 9 (every enqueueing BFF write drains it) is fed a producer module's
 * declared writes beside its descriptor and one server-action file that awaits such a
 * write — with and without the kick — plus a file awaiting a function the list does not
 * name; it reads the real checkout too, because the rule exists to catch a real action
 * that forgets. Rule 10 (a run artifact is never committed) needs a real git index, so
 * each case is a `git init` fixture: a tracked note under `docs/research/`, a tracked
 * handoff under `docs/handoffs/`, and a fixture tracking neither. It also reads the real
 * checkout, which proves the directories are gone from the index rather than merely
 * deleted on disk. Rule 11 (a route segment that paints an accent ships its own
 * manifest) is fed a segment layout that renders `<RouteLayout app="x">` — with no
 * manifest declared, with a manifest missing on disk, and with a manifest whose icon
 * is missing — plus the clean segment and the real checkout, which must be silent.
 * Rule 12 (every declared producer is reachable) is fed a tree that satisfies it outright
 * and then breaks one of its three assertions at a time: a descriptor the relay's registry
 * omits, an origin the grant table only lets read, a delivery whose body names no origin,
 * and a relay that cannot be read at all, which is a finding rather than a pass. It reads
 * the real checkout too, where the typed and the raw delivery calls must both pass.
 * The usage cases drive the script as a child process,
 * because exit code and stderr are what they assert.
 *
 * Run: npm run test:arch
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkCrossServiceAccess,
  checkDatabasePerService,
  checkDevDatabaseIsScratch,
  checkEngineIsDesignated,
  checkEnvForwarding,
  checkNoSelfHostedRunners,
  checkProducerWritesAreReachable,
  checkProducerWritesDrain,
  checkRouteSegmentsShipManifests,
  checkRunArtifactsAreUntracked,
  findCrossServiceFindings,
} from './arch-check.mjs';

/** The checkout this test runs in: `scripts/`'s parent. */
const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

/** The `git` a fixture commit needs; fixed paths, never a `PATH` search. */
const GIT = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find((candidate) => {
  try {
    execFileSync(candidate, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});

/** A throwaway worktree holding exactly `files`, keyed by repo-relative path. */
function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'arch-check-'));
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  return root;
}

/** The `TypeOrmModule.forRoot` block one service boots, as the checker reads it. */
function moduleSource(engine, filename = 'service.db') {
  return [
    'TypeOrmModule.forRoot({',
    `  type: '${engine}',`,
    `  database: process.env.DB_PATH ?? join(process.cwd(), 'data', '${filename}'),`,
    '})',
    '',
  ].join('\n');
}

/** One compose service: a build, a `DB_PATH`, and one host bind mount. */
function composeService(name, dbPath, hostDirectory) {
  return [
    `  ${name}:`,
    '    image: node:24',
    '    environment:',
    `      DB_PATH: ${dbPath}`,
    '    volumes:',
    `      - ${hostDirectory}:/data`,
    '',
  ].join('\n');
}

/** A real git repo in a temp directory, so rule 5's diff scoping has a base ref. */
function gitFixture(files) {
  const root = fixture(files);
  const git = (...args) => execFileSync(GIT, ['-C', root, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'dev');
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base');
  return { root, git };
}

test('rule 3: two services bound to one host directory are one store', () => {
  const root = fixture({
    'compose.yaml': [
      'services:',
      composeService('note-service', '/data/life.db', './apps/shared'),
      composeService('todo-service', '/data/todo.db', './apps/shared'),
    ].join('\n'),
    'apps/note-service/src/app.module.ts': moduleSource('better-sqlite3', 'life.db'),
    'apps/todo-service/src/app.module.ts': moduleSource('better-sqlite3', 'todo.db'),
  });

  try {
    const findings = checkDatabasePerService(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 3);
    assert.match(findings[0].message, /share the mount apps\/shared/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 3: today’s tree gives every service its own store', () => {
  assert.deepEqual(checkDatabasePerService(REPO), []);
});

test("rule 3: the database's own mount decides the store, not the first mount", () => {
  const root = fixture({
    'compose.yaml': [
      'services:',
      // A shared cache directory first, the per-service data directory second:
      // reading the first mount would call these distinct stores shared.
      composeService('note-service', '/data/life.db', './apps/shared-cache').replace(
        '      - ./apps/shared-cache:/data',
        '      - ./apps/shared-cache:/cache\n      - ./apps/note-service/data:/data',
      ),
      composeService('todo-service', '/data/todo.db', './apps/shared-cache').replace(
        '      - ./apps/shared-cache:/data',
        '      - ./apps/shared-cache:/cache\n      - ./apps/todo-service/data:/data',
      ),
    ].join('\n'),
    'apps/note-service/src/app.module.ts': moduleSource('better-sqlite3', 'life.db'),
    'apps/todo-service/src/app.module.ts': moduleSource('better-sqlite3', 'todo.db'),
  });

  try {
    assert.deepEqual(checkDatabasePerService(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 3: a named volume two services share is a shared store', () => {
  const root = fixture({
    'compose.yaml': [
      'services:',
      composeService('note-service', '/data/life.db', 'note-data'),
      composeService('todo-service', '/data/todo.db', 'note-data'),
    ].join('\n'),
    'apps/note-service/src/app.module.ts': moduleSource('better-sqlite3', 'life.db'),
    'apps/todo-service/src/app.module.ts': moduleSource('better-sqlite3', 'todo.db'),
  });

  try {
    const findings = checkDatabasePerService(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.match(findings[0].message, /share the mount note-data/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 3: postgres with no postgres server names the missing server', () => {
  const root = fixture({
    'compose.yaml': ['services:', '  feedback-service:', '    image: node:24', ''].join('\n'),
    'apps/feedback-service/src/app.module.ts': moduleSource('postgres', 'feedback.db'),
  });

  try {
    const findings = checkDatabasePerService(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.match(findings[0].message, /names no postgres server for it/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 3: a compose.yaml that is a directory is a finding, not a crash', () => {
  const root = fixture({ 'apps/note-service/src/app.module.ts': moduleSource('better-sqlite3') });
  mkdirSync(join(root, 'compose.yaml'));

  try {
    const findings = checkDatabasePerService(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.match(findings[0].message, /compose\.yaml is missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 5: a comment naming another service’s path is prose, not access', () => {
  const line = '// Mirrors ../../todo-service/src/todos/todos.service.ts.\n';
  const file = join('apps', 'note-service', 'src', 'borrowed.ts');

  assert.deepEqual(findCrossServiceFindings({ file, content: line, baseContent: '' }), []);
});

test('rule 5: a file inside a new untracked directory is still judged', () => {
  const { root } = gitFixture({
    'apps/note-service/src/app.module.ts': moduleSource('better-sqlite3', 'life.db'),
    'apps/todo-service/src/app.module.ts': moduleSource('better-sqlite3', 'todo.db'),
  });
  const nested = join(root, 'apps', 'note-service', 'src', 'borrowed');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'peek.ts'), "import x from '../../todo-service/src/todos/x.js';\n");

  try {
    // Plain `status` reports `borrowed/` as one entry and would miss the file.
    const findings = checkCrossServiceAccess(root, 'dev');
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 4: a service declaring no engine is reported once, by rule 4', () => {
  const root = fixture({
    'compose.yaml': ['services:', '  note-service:', '    image: node:24', ''].join('\n'),
    'apps/note-service/src/app.module.ts': 'export const note = 1;\n',
  });

  try {
    assert.deepEqual(
      checkDatabasePerService(root).length,
      1,
      'rule 3 still owns the missing store',
    );
    assert.equal(checkEngineIsDesignated(root).length, 1, 'rule 4 owns the missing engine');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('usage: a bad argument, a missing worktree and a file worktree each exit 2 on one line', () => {
  const script = join(REPO, 'scripts', 'arch-check.mjs');
  const cases = [
    { args: ['--nope'], message: /^unknown argument: --nope$/ },
    { args: ['--worktree', '/tmp/arch-check-no-such-worktree'], message: /does not exist/ },
    { args: ['--worktree', join(REPO, 'package.json')], message: /is not a directory/ },
  ];

  for (const { args, message } of cases) {
    let failure;
    try {
      execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, `expected a non-zero exit for ${args.join(' ')}`);
    assert.equal(failure.status, 2, args.join(' '));
    assert.equal(failure.stdout, '', args.join(' '));
    assert.equal(failure.stderr.trimEnd().split('\n').length, 1, failure.stderr);
    assert.match(failure.stderr.trimEnd(), message);
  }
});

test('rule 4: postgres outside the allowlist is a violation', () => {
  const root = fixture({
    'compose.yaml': ['services:', '  rogue-service:', '    image: node:24', ''].join('\n'),
    'apps/rogue-service/src/app.module.ts': moduleSource('postgres', 'rogue.db'),
  });

  try {
    const findings = checkEngineIsDesignated(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 4);
    assert.match(findings[0].message, /rogue-service declares 'postgres'/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 4: feedback-service is the allowlisted postgres service', () => {
  const source = readFileSync(
    join(REPO, 'apps', 'feedback-service', 'src', 'app.module.ts'),
    'utf8',
  );
  assert.ok(source.includes("type: 'postgres'"), 'the fixture drifted: feedback-service is sqlite');

  const feedback = checkEngineIsDesignated(REPO).filter((finding) =>
    finding.file.includes('feedback-service'),
  );
  assert.deepEqual(feedback, []);
});

test('rule 5: a new import of another service’s source is a violation', () => {
  const findings = findCrossServiceFindings({
    file: join('apps', 'note-service', 'src', 'borrowed.ts'),
    content: "import { todoById } from '../todo-service/src/todos/x.js';\n",
    baseContent: '',
  });

  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.equal(findings[0].rule, 5);
  assert.match(findings[0].message, /note-service reaches into todo-service/);
});

test('rule 5: an import the base ref already carries is not this branch’s doing', () => {
  const line = "import { applySurgery } from '../../tags-service/src/tags/import.js';\n";
  const file = join('apps', 'note-service', 'test', 'tag-refs.test.ts');

  assert.equal(findCrossServiceFindings({ file, content: line, baseContent: '' }).length, 1);
  assert.deepEqual(findCrossServiceFindings({ file, content: line, baseContent: line }), []);
});

/** One compose service with an `environment:` block holding exactly `keys`. */
function composeWithEnvironment(name, keys, image = 'node:24') {
  const block = keys.map((key) => `      ${key}: from-env`).join('\n');
  return ['services:', `  ${name}:`, `    image: ${image}`, '    environment:', block, ''].join(
    '\n',
  );
}

test('rule 6: a variable read with no fallback and never forwarded is a violation', () => {
  const root = fixture({
    'compose.yaml': composeWithEnvironment('meal-service', ['DB_PATH']),
    'apps/meal-service/src/meal-todo.controller.ts': [
      'export function baseUrl() {',
      '  const configured = process.env.MEAL_TODOS_API_URL?.trim();',
      '  return configured;',
      '}',
      '',
    ].join('\n'),
  });

  try {
    const findings = checkEnvForwarding(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 6);
    assert.equal(findings[0].file, join('apps', 'meal-service', 'src', 'meal-todo.controller.ts'));
    assert.equal(findings[0].line, 2);
    assert.match(findings[0].message, /meal-service reads MEAL_TODOS_API_URL with no fallback/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 6: the same variable is fine once compose forwards it', () => {
  const root = fixture({
    'compose.yaml': composeWithEnvironment('meal-service', ['MEAL_TODOS_API_URL']),
    'apps/meal-service/src/main.ts': 'const url = process.env.MEAL_TODOS_API_URL;\n',
  });

  try {
    assert.deepEqual(checkEnvForwarding(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 6: a bracket read resolves through a constant declared in a package', () => {
  const root = fixture({
    // Forwarding the constant's own name (`TODOS_API_URL_ENV`) must not count:
    // the container needs the variable it names.
    'compose.yaml': composeWithEnvironment('meal-service', ['TODOS_API_URL_ENV']),
    'packages/service-kit/src/outbox/outbox-delivery.ts': [
      "export const TODOS_API_URL_ENV = 'MEAL_TODOS_API_URL';",
      '',
    ].join('\n'),
    'apps/meal-service/src/meal-todo.controller.ts': [
      "import { TODOS_API_URL_ENV } from '@life/service-kit';",
      '',
      'export function baseUrl() {',
      '  return process.env[TODOS_API_URL_ENV]?.trim();',
      '}',
      '',
    ].join('\n'),
  });

  try {
    const findings = checkEnvForwarding(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].line, 4);
    assert.match(findings[0].message, /reads MEAL_TODOS_API_URL with no fallback/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 6: a read that carries a fallback is the code having an answer', () => {
  const root = fixture({
    'compose.yaml': composeWithEnvironment('todo-service', ['DB_PATH']),
    'apps/todo-service/src/todos/todos.service.ts': [
      "const tz = process.env.TODO_TIMEZONE ?? 'Asia/Ho_Chi_Minh';",
      "const host = process.env.HOST || '127.0.0.1';",
      'const port = Number(process.env.PORT ?? 3005);',
      '',
    ].join('\n'),
  });

  try {
    assert.deepEqual(checkEnvForwarding(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 6: a dev-only switch and NODE_ENV are not compose’s to forward', () => {
  const root = fixture({
    'compose.yaml': composeWithEnvironment('app', ['DB_PATH']),
    'apps/app/src/gate.ts': [
      "const devStack = process.env.APP_DEV_SKIP_ACCESS_GATE === '1';",
      "const production = process.env.NODE_ENV === 'production';",
      '',
    ].join('\n'),
  });

  try {
    assert.deepEqual(checkEnvForwarding(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 6: today’s tree forwards every variable the code cannot boot without', () => {
  assert.deepEqual(checkEnvForwarding(REPO), []);
});

/** One workflow file: a job under the given `on:` lines, on the runner it names. */
function workflowSource(triggerLines, runner) {
  return ['on:', ...triggerLines, 'jobs:', '  scan:', `    runs-on: ${runner}`, ''].join('\n');
}

test('rule 7: a pull_request job naming a self-hosted runner is a violation', () => {
  const root = fixture({
    '.github/workflows/scan.yml': workflowSource(
      ['  pull_request:', '    branches: [dev]'],
      '[self-hosted, sonarqube]',
    ),
  });

  try {
    const findings = checkNoSelfHostedRunners(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 7);
    assert.equal(findings[0].file, join('.github', 'workflows', 'scan.yml'));
    assert.equal(findings[0].line, 6);
    assert.match(findings[0].message, /names a self-hosted runner/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 7: the runner is banned under workflow_dispatch too, not just on PRs', () => {
  const root = fixture({
    // The tempting exemption: "it can only be started by hand". A job reachable by
    // hand is still reachable, so the trigger is not consulted.
    '.github/workflows/scan.yml': workflowSource(['  workflow_dispatch:'], 'self-hosted'),
  });

  try {
    const findings = checkNoSelfHostedRunners(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 7);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 7: the phrase in a comment is the rule being obeyed, not broken', () => {
  const root = fixture({
    '.github/workflows/scan.yml': [
      '# No self-hosted state and no host-mounted service: this job needs neither.',
      'on:',
      '  pull_request:',
      '  workflow_dispatch:',
      'jobs:',
      '  scan:',
      '    runs-on: ubuntu-latest  # never self-hosted',
      '',
    ].join('\n'),
  });

  try {
    assert.deepEqual(checkNoSelfHostedRunners(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 7: today’s tree runs every workflow on a GitHub-hosted runner', () => {
  assert.deepEqual(checkNoSelfHostedRunners(REPO), []);
});

/** One dev generator: the heredoc `scripts/setup-dev-env.sh` writes, as it spells it. */
function generatorSource(dbPathLines) {
  return [
    '#!/usr/bin/env bash',
    'TEMPLATE="$(mktemp)"',
    'cat > "$TEMPLATE" <<EOF',
    '# Generated by scripts/setup-dev-env.sh — dev only, gitignored.',
    'NODE_ENV=development',
    'DB_PATH=data/scratch.db',
    'PORT=3101',
    ...dbPathLines,
    'EOF',
    'cp "$TEMPLATE" "$DEST"',
    '',
  ].join('\n');
}

test('rule 8: a dev database named after its feature is a violation', () => {
  const root = fixture({
    'scripts/setup-dev-env.sh': generatorSource([
      'FOCUS_DB_PATH=data/scratch.db',
      'MEDITATION_DB_PATH=data/meditation.db',
    ]),
  });

  try {
    const findings = checkDevDatabaseIsScratch(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 8);
    assert.equal(findings[0].file, join('scripts', 'setup-dev-env.sh'));
    assert.equal(findings[0].line, 9);
    assert.match(findings[0].message, /MEDITATION_DB_PATH points dev at data\/meditation\.db/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 8: every dev database called scratch.db is the convention, so it is silent', () => {
  const root = fixture({
    // The commented old value is prose: the template assigns `scratch.db` only.
    'scripts/setup-dev-env.sh': generatorSource([
      '# MEDITATION_DB_PATH=data/meditation.db',
      'FOCUS_DB_PATH=data/scratch.db',
      'MEDITATION_DB_PATH=./data/scratch.db',
    ]),
  });

  try {
    assert.deepEqual(checkDevDatabaseIsScratch(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 8: today’s generator hands every service the one dev filename', () => {
  assert.deepEqual(checkDevDatabaseIsScratch(REPO), []);
});

/** One producer module: its queue descriptor, and the writes it declares can enqueue. */
function producerModule(prefix, listed) {
  return [
    `export const ${prefix}_TODO_PRODUCER = {`,
    "  service: 'a-service',",
    "  area: '/api/a-todo',",
    '};',
    '',
    `export const ${prefix}_TODO_WRITES: readonly string[] = [`,
    ...listed.map((name) => `  '${name}',`),
    '];',
    '',
  ].join('\n');
}

/** One server-action file awaiting an imported write, draining only when `kicks` says so. */
function producerWriteAction({ written, kicks }) {
  return [
    `import { ${written} } from '@/lib/meditation-api';`,
    ...(kicks ? ["import { kickPendingTodos } from '@/lib/outbox-relay';"] : []),
    '',
    'export async function saveDailyGoal(formData: FormData): Promise<void> {',
    "  'use server';",
    `  await ${written}({ goalMinutes: Number(formData.get('goalMinutes')) });`,
    ...(kicks ? ['  kickPendingTodos();'] : []),
    '}',
    '',
  ].join('\n');
}

/** The one file a rule-9 fixture plants, as the finding spells it. */
const GOAL_SAVE_ACTION = join(
  'apps',
  'app',
  'app',
  'meditation',
  'settings',
  'daily-goal-form.tsx',
);

test('rule 9: an action that awaits an enqueueing write without draining it is a violation', () => {
  const root = fixture({
    'apps/app/lib/meditation-api.ts': producerModule('MEDITATION', [
      'saveSettings',
      'recordSitting',
    ]),
    'apps/app/app/meditation/settings/daily-goal-form.tsx': producerWriteAction({
      written: 'saveSettings',
      kicks: false,
    }),
  });

  try {
    const findings = checkProducerWritesDrain(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 9);
    assert.equal(findings[0].file, GOAL_SAVE_ACTION);
    assert.equal(findings[0].line, 5);
    assert.match(
      findings[0].message,
      /awaits saveSettings\(\) but never calls kickPendingTodos\(\)/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 9: the same action is silent once it kicks the drain', () => {
  const root = fixture({
    'apps/app/lib/meditation-api.ts': producerModule('MEDITATION', ['saveSettings']),
    'apps/app/app/meditation/settings/daily-goal-form.tsx': producerWriteAction({
      written: 'saveSettings',
      kicks: true,
    }),
  });

  try {
    assert.deepEqual(checkProducerWritesDrain(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 9: a write the producer does not list enqueues nothing, so no kick is owed', () => {
  const root = fixture({
    'apps/app/lib/meditation-api.ts': producerModule('MEDITATION', ['saveSettings']),
    'apps/app/app/meditation/settings/daily-goal-form.tsx': producerWriteAction({
      written: 'fetchSettings',
      kicks: false,
    }),
  });

  try {
    assert.deepEqual(checkProducerWritesDrain(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 9: a producer module with no declared writes list is a finding, not a blind spot', () => {
  const root = fixture({
    'apps/app/lib/meditation-api.ts': [
      'export const MEDITATION_TODO_PRODUCER = {',
      "  service: 'meditation-service',",
      "  area: '/api/meditation-todo',",
      '};',
      '',
    ].join('\n'),
  });

  try {
    const findings = checkProducerWritesDrain(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 9);
    assert.match(findings[0].message, /declares no MEDITATION_TODO_WRITES beside it/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 9: today’s tree drains every write its producer modules declare', () => {
  assert.deepEqual(checkProducerWritesDrain(REPO), []);
});

test('rule 10: a tracked research note is a run artifact, so it is a violation', () => {
  const { root } = gitFixture({ 'docs/research/usda-fdc-api.md': '# FoodData Central\n' });

  try {
    const findings = checkRunArtifactsAreUntracked(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 10);
    assert.equal(findings[0].file, 'docs/research/usda-fdc-api.md');
    assert.equal(findings[0].line, 1);
    assert.match(
      findings[0].message,
      /docs\/research\/usda-fdc-api\.md is a run artifact and may not be committed/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 10: a tracked handoff is the same violation, under its own directory', () => {
  const { root } = gitFixture({ 'docs/handoffs/HANDOFF-x.md': '# Handoff\n' });

  try {
    const findings = checkRunArtifactsAreUntracked(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].file, 'docs/handoffs/HANDOFF-x.md');
    assert.match(findings[0].message, /run output belongs in the gitignored scratch dirs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 10: a tree tracking neither directory is silent', () => {
  const { root } = gitFixture({
    'docs/lessons/a-lesson.md': '# Lesson\n',
    'docs/runbooks/a-runbook.md': '# Runbook\n',
  });

  try {
    assert.deepEqual(checkRunArtifactsAreUntracked(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 10: today’s checkout tracks no run artifact', () => {
  assert.deepEqual(checkRunArtifactsAreUntracked(REPO), []);
});

/** One route segment: a layout that paints an accent and the manifest it declares, if any. */
function segmentFixture({ segment, declaresManifest, manifest, icon }) {
  const files = {
    [`apps/app/app/${segment}/layout.tsx`]: [
      "import { RouteLayout, routeLayoutMetadata } from '@life/app-kit';",
      '',
      ...(declaresManifest
        ? [
            `export const metadata = routeLayoutMetadata('/manifest-${segment}.json', 'X', '/icon-${segment}.png');`,
          ]
        : []),
      '',
      `export default function Layout() { return <RouteLayout app="${segment}" />; }`,
      '',
    ].join('\n'),
  };
  if (manifest !== undefined) {
    files[`apps/app/public/manifest-${segment}.json`] = JSON.stringify({
      icons: [{ src: `/icon-${segment}.png` }],
    });
  }
  if (icon !== undefined) files[`apps/app/public/icon-${segment}.png`] = 'png';
  return fixture(files);
}

test('rule 11: a segment that paints an accent but declares no manifest is a violation', () => {
  const root = segmentFixture({ segment: 'x', declaresManifest: false });

  try {
    const findings = checkRouteSegmentsShipManifests(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 11);
    assert.equal(findings[0].file, join('apps', 'app', 'app', 'x', 'layout.tsx'));
    assert.equal(findings[0].line, 1);
    assert.match(findings[0].message, /paints an accent but declares no manifest/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 11: a declared manifest that is not on disk is a violation', () => {
  const root = segmentFixture({ segment: 'x', declaresManifest: true, icon: 'png' });

  try {
    const findings = checkRouteSegmentsShipManifests(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 11);
    assert.match(findings[0].message, /\/manifest-x\.json, which is not in apps\/app\/public\//);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 11: a manifest whose declared icon is missing is a violation', () => {
  const root = segmentFixture({ segment: 'x', declaresManifest: true, manifest: true });

  try {
    const findings = checkRouteSegmentsShipManifests(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 11);
    assert.match(findings[0].message, /icon \/icon-x\.png is not in apps\/app\/public\//);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 11: a segment shipping its manifest and its icon is silent', () => {
  const root = segmentFixture({
    segment: 'x',
    declaresManifest: true,
    manifest: true,
    icon: 'png',
  });

  try {
    assert.deepEqual(checkRouteSegmentsShipManifests(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 11: today’s tree ships a manifest for every accent segment', () => {
  assert.deepEqual(checkRouteSegmentsShipManifests(REPO), []);
});

/** One producer module: the descriptor naming the origin it writes for. */
function reachableProducer(prefix, origin) {
  return [
    `export const ${prefix}_TODO_PRODUCER = {`,
    `  service: '${origin}',`,
    "  area: '/api/a-todo',",
    '};',
    '',
  ].join('\n');
}

/** The relay: the registry it drains, and the one raw delivery call no typed wrapper covers. */
function relayRegistry(names) {
  return [
    "const TODO_API_URL = process.env.TODO_API_URL ?? 'http://127.0.0.1:3005';",
    '',
    `const PRODUCERS: TodoProducer[] = [${names.join(', ')}];`,
    '',
    'async function sendRename(payload: RenamePayload, originService: string): Promise<void> {',
    '  await callService(',
    '    TODO_API_URL,',
    '    `/api/todos/origin/${encodeURIComponent(payload.originId)}/rename`,',
    "    { method: 'POST', body: JSON.stringify({ title: payload.title, originService }) },",
    '  );',
    '}',
    '',
  ].join('\n');
}

/** The typed delivery call, where the body's declared type is what carries the origin. */
function typedDeliveryCall() {
  return [
    'export interface TodoOriginCreateBody {',
    '  title: string;',
    '  originId: string;',
    '  originService: string;',
    '}',
    '',
    'export function createTodoWithOrigin(body: TodoOriginCreateBody): Promise<Todo> {',
    "  return call<Todo>('/api/todos/origin', { method: 'POST', body: JSON.stringify(body) });",
    '}',
    '',
  ].join('\n');
}

/** A delivery call that posts the title it was given, and nothing about an origin. */
function unstatedOriginCall() {
  return [
    'export function renameOriginTodo(originId: string, title: string): Promise<void> {',
    '  return callService(',
    '    TODO_API_URL,',
    '    `/api/todos/origin/${encodeURIComponent(originId)}/rename`,',
    "    { method: 'POST', body: JSON.stringify({ title }) },",
    '  );',
    '}',
    '',
  ].join('\n');
}

/** The grant table, one row per origin. */
function grantTable(rows) {
  return [
    'export const SELF_SERVICE_GRANT: Record<',
    '  SelfServiceOrigin,',
    '  { direction: GrantDirection; scope: GrantScope | null }',
    '> = {',
    ...rows.map(
      ([origin, direction]) => `  '${origin}': { direction: '${direction}', scope: null },`,
    ),
    '};',
    '',
  ].join('\n');
}

/**
 * A tree that satisfies rule 12 outright: one producer, drained by the relay, allowed to write
 * by the grant table, and delivering to a route that carries its origin. Each case below breaks
 * exactly one of those, so the finding it asserts is the only one it can be given.
 *
 * `registry: null` plants no relay at all, which is the case where the rule has nothing to read.
 */
function reachableTree({ registry, grant, delivery } = {}) {
  const relay =
    registry === null
      ? {}
      : { 'apps/app/lib/outbox-relay.ts': relayRegistry(registry ?? ['MEDITATION_TODO_PRODUCER']) };

  return fixture({
    'apps/app/lib/meditation-api.ts': reachableProducer('MEDITATION', 'meditation-service'),
    'apps/app/lib/todo-api.ts': delivery ?? typedDeliveryCall(),
    'apps/todo-service/src/todos/dto/grant-own-origin.dto.ts':
      grant ?? grantTable([['meditation-service', 'write']]),
    ...relay,
  });
}

test('rule 12: a producer the relay does not list is never drained, so it is a violation', () => {
  const root = reachableTree({ registry: [] });

  try {
    const findings = checkProducerWritesAreReachable(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 12);
    assert.equal(findings[0].file, join('apps', 'app', 'lib', 'meditation-api.ts'));
    assert.match(
      findings[0].message,
      /MEDITATION_TODO_PRODUCER is exported but absent from PRODUCERS/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 12: a producer whose origin may only read is refused, so it is a violation', () => {
  const root = reachableTree({ grant: grantTable([['meditation-service', 'read']]) });

  try {
    const findings = checkProducerWritesAreReachable(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 12);
    assert.equal(findings[0].file, join('apps', 'app', 'lib', 'meditation-api.ts'));
    assert.match(findings[0].message, /SELF_SERVICE_GRANT grants direction: 'read'/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 12: a delivery whose body names no origin is refused, so it is a violation', () => {
  const root = reachableTree({ delivery: unstatedOriginCall() });

  try {
    const findings = checkProducerWritesAreReachable(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 12);
    assert.equal(findings[0].file, join('apps', 'app', 'lib', 'todo-api.ts'));
    assert.equal(findings[0].line, 4);
    assert.match(
      findings[0].message,
      /delivers to \/api\/todos\/origin\/.*\/rename with no originService/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 12: a relay that cannot be read is a finding, never a silent pass', () => {
  const root = reachableTree({ registry: null });

  try {
    const findings = checkProducerWritesAreReachable(root);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].rule, 12);
    assert.equal(findings[0].file, join('apps', 'app', 'lib', 'outbox-relay.ts'));
    assert.match(findings[0].message, /is missing or unreadable, so no producer can be shown/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rule 12: today’s tree drains, grants and states the origin for every producer', () => {
  assert.deepEqual(checkProducerWritesAreReachable(REPO), []);
});
