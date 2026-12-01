/**
 * Refresh-lock suite (SPEC-ops-refresh-lock §3): the exclusive lock file that
 * serialises the ops rotation across processes. The lock is
 * `${credentialsPath()}.lock`, so `LIFE_OPS_CREDENTIALS_PATH` moves the store and
 * the lock together; the critical section runs under the lock and the file is gone
 * whatever it did; a second acquirer waits rather than interleaving; a lock older
 * than the stale window is reclaimed; a lock path whose directory does not exist
 * yet is created `0700`; a waiter that can never win is a dead credential; and a
 * filesystem failure is never read as contention.
 *
 * Every case runs in a fresh temp directory, so none touches the real store, and
 * the only clock a case fakes is `Date.now` — the acquire budget is 25 s, which no
 * suite may actually spend.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  REFRESH_LOCK_STALE_MS,
  refreshLockPath,
  withRefreshLock,
} from '../src/auth/refresh-lock.js';
import { RefreshRejected, REFRESH_REJECTED_DETAIL } from '../src/transport/errors.js';

/** The credential file each case points the store at, inside its own temp directory. */
const CREDENTIALS_FILE = 'credentials.json';
/** The lock the module derives from that store. */
const LOCK_FILE = `${CREDENTIALS_FILE}.lock`;
/** How long a case waits for a lock file to appear before calling the wait a hang. */
const LOCK_APPEARS_MS = 2_000;
/** How long the first section holds the lock: a few poll intervals, so the waiter really waits. */
const HELD_MS = 150;
/** How far the reclaim case backdates a lock: past the stale window, so it is dead on arrival. */
const BACKDATED_MS = REFRESH_LOCK_STALE_MS + 60_000;
/** How far the fake clock steps per `Date.now()` call, so a 25 s budget trips in a few polls. */
const CLOCK_STEP_MS = 10_000;
/** How far ahead a held lock's mtime sits, so its age stays negative however the clock runs. */
const FUTURE_MARGIN_MS = 3_600_000;

let credentialDirectory = '';
let savedCredentialsPath: string | undefined;
let savedConfigHome: string | undefined;
let clock: jest.SpyInstance<number, []> | undefined;

beforeEach(() => {
  credentialDirectory = mkdtempSync(join(tmpdir(), 'life-ops-refresh-lock-'));
  savedCredentialsPath = process.env.LIFE_OPS_CREDENTIALS_PATH;
  savedConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.LIFE_OPS_CREDENTIALS_PATH = credentialsFile();
});

afterEach(() => {
  clock?.mockRestore();
  clock = undefined;
  restore('LIFE_OPS_CREDENTIALS_PATH', savedCredentialsPath);
  restore('XDG_CONFIG_HOME', savedConfigHome);
  rmSync(credentialDirectory, { recursive: true, force: true });
});

describe('refreshLockPath', () => {
  it('derives the lock beside the store an explicit env names', () => {
    const credentials = join(credentialDirectory, 'explicit', CREDENTIALS_FILE);

    expect(refreshLockPath({ LIFE_OPS_CREDENTIALS_PATH: credentials })).toBe(`${credentials}.lock`);
  });

  it('reads the process env the store itself reads', () => {
    expect(refreshLockPath()).toBe(`${credentialsFile()}.lock`);
  });

  it('falls back to the default config location when the override is unset', () => {
    delete process.env.LIFE_OPS_CREDENTIALS_PATH;
    process.env.XDG_CONFIG_HOME = credentialDirectory;

    expect(refreshLockPath()).toBe(
      `${join(credentialDirectory, 'life-ops', CREDENTIALS_FILE)}.lock`,
    );
  });
});

describe('a lock nobody holds', () => {
  it('runs the critical section, answers its value, and leaves no lock file', async () => {
    const answer = await withRefreshLock(async () => {
      expect(existsSync(lockPath())).toBe(true);
      return 'rotated';
    });

    expect(answer).toBe('rotated');
    expect(lockFiles()).toEqual([]);
  });
});

describe('a critical section that throws', () => {
  it('propagates the error unchanged and still gives the lock back', async () => {
    const boom = new Error('rotation aborted');

    const failure = await failureOf(
      withRefreshLock(async () => {
        throw boom;
      }),
    );

    expect(failure).toBe(boom);
    expect(lockFiles()).toEqual([]);
  });
});

describe('a lock held elsewhere', () => {
  it('makes the second acquirer wait, so the two sections do not interleave', async () => {
    const order: string[] = [];
    const holder = withRefreshLock(async () => {
      order.push('holder enters');
      await sleep(HELD_MS);
      order.push('holder leaves');
    });
    await waitForLock();

    const waiter = withRefreshLock(async () => {
      order.push('waiter enters');
      order.push('waiter leaves');
    });
    await Promise.all([holder, waiter]);

    expect(order).toEqual(['holder enters', 'holder leaves', 'waiter enters', 'waiter leaves']);
    expect(lockFiles()).toEqual([]);
  });

  it('raises a dead credential when the budget runs out', async () => {
    await holdLiveLock();
    clock = advancingClock();
    let entered = false;

    const failure = await failureOf(
      withRefreshLock(async () => {
        entered = true;
        return 'never entered';
      }),
    );

    expect(failure).toBeInstanceOf(RefreshRejected);
    expect((failure as Error).message).toBe(REFRESH_REJECTED_DETAIL);
    expect(entered).toBe(false);
    // The waiter gives up without touching the holder's lock: that lock is not its to release.
    expect(lockFiles()).toEqual([LOCK_FILE]);
  });

  it('reads a lock that vanished before its age as free, and retries instead of failing', async () => {
    // `open(path, 'wx')` answers EEXIST for a dangling symlink while `stat` follows the link to
    // nothing: the lock is gone between the two calls, which is the release race the loop retries.
    await symlink(join(credentialDirectory, 'released'), lockPath());
    clock = advancingClock();

    const failure = await failureOf(withRefreshLock(async () => 'never entered'));

    expect(failure).toBeInstanceOf(RefreshRejected);
  });
});

describe('a lock older than the stale window', () => {
  it('reclaims it and takes the lock instead of waiting', async () => {
    await writeFile(lockPath(), 'owner killed mid-rotation\n');
    await backdate(lockPath(), BACKDATED_MS);

    // No clock is faked here: an unreclaimed lock leaves this call polling out the whole 25 s
    // budget and then failing, so entering the section at all is the proof of the reclaim.
    const record = await withRefreshLock(async () => readFileSync(lockPath(), 'utf8'));

    expect(record.startsWith(`${process.pid} `)).toBe(true);
    expect(lockFiles()).toEqual([]);
  });
});

describe('a credential directory that does not exist yet', () => {
  it('creates it 0700 and takes the lock inside it', async () => {
    const directory = join(credentialDirectory, 'first-run', 'nested');
    process.env.LIFE_OPS_CREDENTIALS_PATH = join(directory, CREDENTIALS_FILE);

    const lockedDuringSection = await withRefreshLock(async () => existsSync(lockPath()));

    expect(lockedDuringSection).toBe(true);
    // `0700` has no group or other bits, so the default umask leaves the mode exact.
    expect(modeOf(directory)).toBe(0o700);
    expect(lockFiles()).toEqual([]);
  });
});

describe('a filesystem failure that is not contention', () => {
  it('propagates ENOTDIR instead of retrying as if the lock were held', async () => {
    // A directory at the lock path is not this case: `open(path, 'wx')` answers EEXIST for it,
    // exactly as it does for a live holder. A regular file standing where the credential
    // directory belongs is what reaches the module's rethrow, and it arrives with ENOTDIR.
    const notADirectory = join(credentialDirectory, 'not-a-directory');
    await writeFile(notADirectory, 'a regular file where a directory belongs\n');
    process.env.LIFE_OPS_CREDENTIALS_PATH = join(notADirectory, CREDENTIALS_FILE);

    const failure = await failureOf(withRefreshLock(async () => 'never entered'));

    expect(failure).not.toBeInstanceOf(RefreshRejected);
    expect((failure as NodeJS.ErrnoException).code).toBe('ENOTDIR');
  });

  it('propagates a stat failure that is neither a missing lock nor contention', async () => {
    // An entry the age check cannot stat either: `open(path, 'wx')` answers EEXIST for the
    // symlink, then `stat` follows it into a regular file and fails with ENOTDIR. Only ENOENT
    // there means "released"; any other errno is a real failure and reaches the caller.
    const intoAFile = join(credentialDirectory, 'a-file');
    await writeFile(intoAFile, 'a regular file, not a directory\n');
    await symlink(join(intoAFile, 'child'), lockPath());

    const failure = await failureOf(withRefreshLock(async () => 'never entered'));

    expect(failure).not.toBeInstanceOf(RefreshRejected);
    expect((failure as NodeJS.ErrnoException).code).toBe('ENOTDIR');
  });
});

/** The credential file inside this case's temp directory — never the real store. */
function credentialsFile(): string {
  return join(credentialDirectory, CREDENTIALS_FILE);
}

/** Where the module looks for its lock; `refreshLockPath` has its own cases above. */
function lockPath(): string {
  return refreshLockPath();
}

/** What this case's directory holds that could be a lock: the release runs in a `finally`. */
function lockFiles(): string[] {
  return readdirSync(credentialDirectory).filter((name) => name.endsWith('.lock'));
}

/** A directory's permission bits, e.g. `0700`. */
function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

/** Waits until the holder's lock is on disk, so the waiter really meets a held lock. */
async function waitForLock(): Promise<void> {
  const giveUpAt = Date.now() + LOCK_APPEARS_MS;
  while (!existsSync(lockPath())) {
    if (Date.now() > giveUpAt)
      throw new Error(`no lock at ${lockPath()} after ${LOCK_APPEARS_MS} ms`);
    await sleep(5);
  }
}

/**
 * A lock that never looks stale: its mtime is an hour ahead, so its age stays negative however
 * far the fake clock runs, and the waiter keeps polling instead of reclaiming it.
 */
async function holdLiveLock(): Promise<void> {
  await writeFile(lockPath(), 'held by another process\n');
  const ahead = new Date(Date.now() + FUTURE_MARGIN_MS);
  await utimes(lockPath(), ahead, ahead);
}

/** Ages a lock file's mtime by `byMs`, so the module's stale check reads it as dead. */
async function backdate(path: string, byMs: number): Promise<void> {
  const old = new Date(Date.now() - byMs);
  await utimes(path, old, old);
}

/**
 * A `Date.now` that reads forward in fixed steps: the acquire loop's deadline and the stale check
 * both consult it, so a 25 s budget is spent after a couple of real polls rather than 25 s of test
 * time. The step is small enough that a held lock's age never reaches the stale window.
 */
function advancingClock(): jest.SpyInstance<number, []> {
  const start = Date.now();
  let elapsed = 0;
  return jest.spyOn(Date, 'now').mockImplementation(() => {
    const reading = start + elapsed;
    elapsed += CLOCK_STEP_MS;
    return reading;
  });
}

/** The error a promise settled with — the failure itself, not its rendering. */
async function failureOf<T>(promise: Promise<T>): Promise<unknown> {
  const settled = await promise.then(
    (value) => ({ acquired: true as const, value }),
    (error: unknown) => ({ acquired: false as const, error }),
  );
  if (settled.acquired) throw new Error('the lock should not have been acquirable');
  return settled.error;
}

function restore(name: string, saved: string | undefined): void {
  if (saved === undefined) delete process.env[name];
  else process.env[name] = saved;
}
