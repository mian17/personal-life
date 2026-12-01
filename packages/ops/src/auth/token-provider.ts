/**
 * The refreshing token read (SPEC-ops-agent-contract §3.5): the default `readToken`
 * for both adapters — MCP and CLI wire this same function. A stored token still outside the skew window is handed
 * over untouched; one inside it is rotated once through `refresh()`, which
 * persists the rotated pair itself — this module never writes the store.
 *
 * Rotation is guarded in two layers, because there are two ways to overlap. Every gateway
 * `tools/call` is its own process, so the exclusive lock file in `refresh-lock.ts` makes those
 * processes take turns. Inside one process, `inFlightRotation` is the inner layer: the first
 * reader starts the rotation and the rest join its promise. The lock is only taken when a
 * rotation is actually due — a token outside the skew window is handed over without it — and
 * the store is read again under the lock, so a process that lost the race answers with the
 * pair the winner wrote instead of presenting a refresh token the IdP already consumed.
 *
 * A store that is absent reads as `undefined`, so the canonical `run \`npm run ops -- login\``
 * hint surfaces. A store that is present but holds a dead credential raises
 * `RefreshRejected` instead: rotation was needed and could not deliver, which is a
 * different fix from logging in, and the executor names the operation it happened on.
 */
import { RefreshRejected, REFRESH_REJECTED_DETAIL } from '../transport/errors.js';
import { refresh } from './refresh.js';
import { withRefreshLock } from './refresh-lock.js';
import { readTokens, type StoredTokens } from './token-store.js';

const DEFAULT_REFRESH_SKEW_MS = 60_000;

/** The rotation in flight, shared by every concurrent reader; cleared when it settles. */
let inFlightRotation: Promise<string> | undefined;

/** The access token to send now: the stored one, or a rotation's when it is near expiry. */
export async function currentAccessToken(): Promise<string | undefined> {
  const stored = await readTokens();
  if (stored === undefined) return undefined;
  const skewMs = resolveRefreshSkewMs(process.env);
  if (!expiresSoon(stored, skewMs)) return stored.accessToken;
  return await withRefreshLock(() => rotateIfStillStale(stored, skewMs));
}

/** Under the lock, the pair this call saw may already be someone else's history. */
async function rotateIfStillStale(
  stored: StoredTokens,
  skewMs: number,
): Promise<string | undefined> {
  const latest = await readTokens();
  if (latest === undefined) return undefined;
  // A different access token means another process rotated while this one waited: its pair
  // is the answer, and asking the IdP again would present a refresh token already consumed.
  if (latest.accessToken !== stored.accessToken) return latest.accessToken;
  if (!expiresSoon(latest, skewMs)) return latest.accessToken;
  return await rotateAccessToken();
}

/** `LIFE_OPS_REFRESH_SKEW_MS` sets the window; `0` disables it, a broken value falls back. */
export function resolveRefreshSkewMs(env: NodeJS.ProcessEnv): number {
  const configured = env.LIFE_OPS_REFRESH_SKEW_MS?.trim();
  if (configured === undefined || configured === '') return DEFAULT_REFRESH_SKEW_MS;
  const parsed = Number(configured);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_REFRESH_SKEW_MS;
  return parsed;
}

function expiresSoon(stored: StoredTokens, skewMs: number): boolean {
  return skewMs > 0 && stored.expiresAt - Date.now() <= skewMs;
}

/** One rotation however many readers ask: the first starts it, the rest join it. */
function rotateAccessToken(): Promise<string> {
  inFlightRotation ??= rotateOrRaise().finally(clearRotation);
  return inFlightRotation;
}

function clearRotation(): void {
  inFlightRotation = undefined;
}

/** A rotation that yields no pair leaves the credential dead, so it raises rather than answers. */
async function rotateOrRaise(): Promise<string> {
  const rotated = await attemptRefresh();
  if (rotated === undefined) throw new RefreshRejected(REFRESH_REJECTED_DETAIL);
  return rotated.accessToken;
}

/** `refresh` answers `undefined` when login is required and throws when the IdP is unreachable; both are one dead credential here. */
async function attemptRefresh(): Promise<StoredTokens | undefined> {
  try {
    return await refresh();
  } catch {
    return undefined;
  }
}
