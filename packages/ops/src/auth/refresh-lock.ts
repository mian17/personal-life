/**
 * The cross-process refresh lock (SPEC-ops-refresh-lock §3): one exclusive lock
 * file beside the credential store, so two spawned ops processes never present
 * the same rotating refresh token to the IdP.
 *
 * Why it exists: `token-provider.ts` single-flights a rotation inside one
 * process, but every gateway `tools/call` is a fresh process with its own empty
 * single-flight. Two overlapping calls read the same stored pair, both decide it
 * is stale, and the second presents a refresh token the IdP has already
 * consumed — reuse detection answers that by revoking the whole grant family, so
 * from then on every call needs a human login. Mutual exclusion around the
 * rotation decision is the only client-side lever, and the credential directory
 * is the one thing every spawned process already shares.
 *
 * The file holds a pid and a timestamp and nothing else, so `token-store.ts`
 * stays the only place a token exists at rest. A waiter that cannot acquire
 * within `REFRESH_LOCK_ACQUIRE_BUDGET_MS` fails as a dead credential instead of
 * proceeding unlocked, and a lock older than `REFRESH_LOCK_STALE_MS` is
 * reclaimed — that window outlives the 30 s rotation abort in `refresh.ts`, so a
 * slow-but-alive owner keeps its lock for its whole rotation, while a killed
 * owner's lock stops blocking the next call.
 */
import { mkdir, open, rm, stat, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { RefreshRejected, REFRESH_REJECTED_DETAIL } from '../transport/errors.js';
import { credentialsPath } from './token-store.js';

/** How often a waiter retries: 50 ms is a handful of syscalls, not a Redis round trip. */
export const REFRESH_LOCK_POLL_INTERVAL_MS = 50;

/** A waiter's whole wait, strictly under the 30 s rotation abort, so no new hang is introduced. */
export const REFRESH_LOCK_ACQUIRE_BUDGET_MS = 25_000;

/** A lock this old has no live owner: it strictly outlives the rotation abort it protects. */
export const REFRESH_LOCK_STALE_MS = 35_000;

const LOCK_FILE_MODE = 0o600;
const LOCK_DIRECTORY_MODE = 0o700;

/** What one exclusive-create attempt found: the lock, a live holder, or no directory yet. */
type LockAttempt =
  | { status: 'acquired'; handle: FileHandle }
  | { status: 'heldElsewhere' }
  | { status: 'noDirectory' };

/** The lock beside the store, so `LIFE_OPS_CREDENTIALS_PATH` moves the two together (§3). */
export function refreshLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return `${credentialsPath(env)}.lock`;
}

/** Runs `critical` as the one process holding the lock, and gives the lock back whatever it does. */
export async function withRefreshLock<T>(critical: () => Promise<T>): Promise<T> {
  const path = refreshLockPath();
  const handle = await acquire(path);
  try {
    return await critical();
  } finally {
    await release(path, handle);
  }
}

/** Polls the exclusive create until the budget runs out; a waiter that never wins is a dead credential. */
async function acquire(path: string): Promise<FileHandle> {
  const deadline = Date.now() + REFRESH_LOCK_ACQUIRE_BUDGET_MS;
  while (Date.now() < deadline) {
    const attempt = await createExclusively(path);
    if (attempt.status === 'acquired') return attempt.handle;
    if (attempt.status === 'noDirectory') {
      // A first-ever run reaches here before `login` has created the store's directory:
      // `storeTokens` is the only other `mkdir`, and it runs after this. Create it, retry at once.
      await mkdir(dirname(path), { recursive: true, mode: LOCK_DIRECTORY_MODE });
      continue;
    }
    if (await reclaimIfStale(path)) continue;
    await sleep(REFRESH_LOCK_POLL_INTERVAL_MS);
  }
  throw new RefreshRejected(REFRESH_REJECTED_DETAIL);
}

/**
 * One exclusive create: `'wx'` fails rather than opens when the file exists, so exactly one
 * process can create it. Only `EEXIST` means "held elsewhere" and only `ENOENT` means the
 * directory is missing; every other errno (`EACCES`, `EPERM`) is a real failure, never contention.
 */
async function createExclusively(path: string): Promise<LockAttempt> {
  let handle: FileHandle;
  try {
    handle = await open(path, 'wx', LOCK_FILE_MODE);
  } catch (error) {
    if (errnoOf(error) === 'EEXIST') return { status: 'heldElsewhere' };
    if (errnoOf(error) === 'ENOENT') return { status: 'noDirectory' };
    throw error;
  }
  try {
    await handle.writeFile(ownerRecord());
  } catch (error) {
    // A lock whose owner record could not be written is no lock: hand it back, then fail.
    await release(path, handle);
    throw error;
  }
  return { status: 'acquired', handle };
}

/**
 * Removes a lock no live owner can still be holding, so a killed process does not block the
 * next call. Answers whether to retry at once: a reclaimed lock and an already-gone lock both
 * free the path, while a live holder's lock keeps the waiter polling.
 */
async function reclaimIfStale(path: string): Promise<boolean> {
  const age = await lockAgeMs(path);
  if (age === undefined) return true; // released between our attempt and this stat
  if (age <= REFRESH_LOCK_STALE_MS) return false;
  await rm(path, { force: true });
  return true;
}

/** Releases the lock: `force` swallows a file someone already reclaimed, which is no failure. */
async function release(path: string, handle: FileHandle): Promise<void> {
  await handle.close();
  await rm(path, { force: true });
}

/** How long the lock has been held, or `undefined` when it is already gone. */
async function lockAgeMs(path: string): Promise<number | undefined> {
  try {
    const locked = await stat(path);
    return Date.now() - locked.mtimeMs;
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/** The lock's whole content: who holds it and since when. Never a token — this file is metadata. */
function ownerRecord(): string {
  return `${process.pid} ${Date.now()}\n`;
}

/** A filesystem failure's errno, or `undefined` when the thrown value carries none. */
function errnoOf(error: unknown): string | undefined {
  const code: unknown = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}
