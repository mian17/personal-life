/**
 * Guards the comparison `verify_release()` refuses a release on: the tag has to
 * resolve to the commit the release ships, locally and on origin.
 *
 * An annotated tag is its own object. Reading the tag ref, or reading the remote's
 * tag list without its peeled line, hands back that object's sha and compares it
 * against a commit — so a correct release always refuses. The fix is two helpers,
 * `tag_commit_of` and `remote_tag_commit_of`, and this suite runs those helpers out
 * of `scripts/release.sh` itself against a real throwaway repository, so it tests
 * the selection the release runs rather than a retelling of it.
 *
 * The fixture tags one commit twice — lightweight (whose own sha is the commit) and
 * annotated (a separate object whose peeled ref names the commit) — so the only
 * difference the helpers see is the tag kind.
 *
 * Run: node --test scripts/release.test.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/** The checkout this test runs in: `scripts/`'s parent. */
const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const RELEASE = join(REPO, 'scripts', 'release.sh');

/** The `git` and `bash` a fixture needs; fixed paths, never a `PATH` search. */
const GIT = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find((candidate) => {
  try {
    execFileSync(candidate, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});
const BASH = ['/usr/bin/bash', '/bin/bash', '/usr/local/bin/bash'].find((candidate) => {
  try {
    execFileSync(candidate, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});

/** The two tag kinds, as versions: `v0.2.3` is lightweight, `v0.2.4` annotated. */
const LIGHTWEIGHT = '0.2.3';
const ANNOTATED = '0.2.4';
const tagName = (version) => `v${version}`;

/**
 * One shell function, copied out of `scripts/release.sh` verbatim.
 *
 * `release.sh` performs a release when executed, so it cannot be sourced from here.
 * Lifting the two helpers by name keeps this a test of the shipped selection; the
 * extraction is asserted, so a rename fails loudly instead of silently passing.
 */
function shellFunction(name) {
  const source = readFileSync(RELEASE, 'utf8');
  const definition = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm').exec(source);
  assert.ok(definition, `${name}() is not defined in scripts/release.sh`);
  return definition[0];
}

/**
 * A driver holding the script's own tag helpers, so a run of it is a run of the
 * release's own shell: `git rev-parse` and the `ls-remote` selection included.
 */
function writeHelperDriver(root) {
  const driver = join(root, 'tag-helpers.sh');
  const helpers = ['tag_commit_of', 'remote_tag_commit_of'].map(shellFunction).join('\n\n');
  writeFileSync(driver, ['set -euo pipefail', '', helpers, '', '"$@"', ''].join('\n'));
  return driver;
}

/** `git` in a fixture directory, with an identity the fixture's commits and tags need. */
const git = (cwd, ...args) =>
  execFileSync(GIT, ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    encoding: 'utf8',
  });

/**
 * A throwaway repository holding one commit, both tag kinds on that commit, and a
 * bare `origin` carrying those tags.
 *
 * Both tags name the same commit, so an answer that confuses a tag object for a
 * commit is visible at once: the correct answers agree, the wrong one does not.
 */
function tagFixture() {
  const root = mkdtempSync(join(tmpdir(), 'release-tag-'));
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  mkdirSync(repo);
  execFileSync(GIT, ['init', '--bare', '--quiet', origin]);
  git(root, 'init', '--quiet', '--initial-branch', 'dev', repo);

  writeFileSync(join(repo, 'README.md'), 'the commit the release tags\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '--quiet', '--message', 'the commit the release tags');
  git(repo, 'tag', tagName(LIGHTWEIGHT));
  git(repo, 'tag', '--annotate', tagName(ANNOTATED), '--message', 'the release notes');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '--quiet', 'origin', tagName(LIGHTWEIGHT), tagName(ANNOTATED));

  return { root, repo, driver: writeHelperDriver(root) };
}

/** What `git` prints in the fixture repository. */
function gitOutput(fixture, ...args) {
  return git(fixture.repo, ...args).trim();
}

/** What one of release.sh's tag helpers answers for `version`, run in the fixture. */
function resolveTag(fixture, helper, version) {
  return execFileSync(BASH, [fixture.driver, helper, version], {
    cwd: fixture.repo,
    encoding: 'utf8',
  }).trim();
}

test('an annotated tag resolves to its commit, locally and on origin', () => {
  const fixture = tagFixture();
  try {
    const commit = gitOutput(fixture, 'rev-parse', 'HEAD');
    const object = gitOutput(fixture, 'rev-parse', `refs/tags/${tagName(ANNOTATED)}`);
    assert.notEqual(object, commit, 'an annotated tag is its own object, not the commit');
    assert.equal(
      gitOutput(fixture, 'ls-remote', '--tags', 'origin', `refs/tags/${tagName(ANNOTATED)}^{}`),
      `${commit}\trefs/tags/${tagName(ANNOTATED)}^{}`,
      'origin offers the commit under the peeled ref',
    );

    assert.equal(resolveTag(fixture, 'tag_commit_of', ANNOTATED), commit, 'the local tag peels');
    assert.equal(resolveTag(fixture, 'remote_tag_commit_of', ANNOTATED), commit, 'origin peels');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a lightweight tag resolves to its commit with no peeled ref to read', () => {
  const fixture = tagFixture();
  try {
    const commit = gitOutput(fixture, 'rev-parse', 'HEAD');
    assert.equal(
      gitOutput(fixture, 'ls-remote', '--tags', 'origin', `refs/tags/${tagName(LIGHTWEIGHT)}^{}`),
      '',
      'a lightweight tag has no peeled ref: the bare fallback is the path taken',
    );
    assert.equal(
      gitOutput(fixture, 'ls-remote', '--tags', 'origin', `refs/tags/${tagName(LIGHTWEIGHT)}`),
      `${commit}\trefs/tags/${tagName(LIGHTWEIGHT)}`,
      'its own ref is already the commit',
    );

    assert.equal(
      resolveTag(fixture, 'tag_commit_of', LIGHTWEIGHT),
      commit,
      'the tag is the commit',
    );
    assert.equal(resolveTag(fixture, 'remote_tag_commit_of', LIGHTWEIGHT), commit, 'origin agrees');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('the annotated tag object is on offer and never selected', () => {
  const fixture = tagFixture();
  try {
    const commit = gitOutput(fixture, 'rev-parse', 'HEAD');
    const object = gitOutput(fixture, 'rev-parse', `refs/tags/${tagName(ANNOTATED)}`);
    assert.equal(
      gitOutput(fixture, 'ls-remote', '--tags', 'origin', `refs/tags/${tagName(ANNOTATED)}`),
      `${object}\trefs/tags/${tagName(ANNOTATED)}`,
      'origin does list the object sha under the tag ref — the line the bug read',
    );

    const selected = resolveTag(fixture, 'remote_tag_commit_of', ANNOTATED);
    assert.equal(selected, commit);
    assert.notEqual(selected, object, 'a tag object sha is not a commit sha');

    // The selection is only the fix while verify_release asks for it.
    const body = shellFunction('verify_release');
    assert.match(body, /tag_sha=\$\(tag_commit_of "\$V"\)/, 'the local tag is peeled, not read');
    assert.match(body, /remote_sha=\$\(remote_tag_commit_of "\$V"\)/, 'origin is peeled, not read');
    assert.doesNotMatch(body, /rev-list -n1/, 'a tag object sha must not meet HEAD');
    assert.doesNotMatch(body, /awk/, 'the peeled selection stays inside remote_tag_commit_of');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
