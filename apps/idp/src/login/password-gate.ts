import { HttpStatus, Injectable } from '@nestjs/common';
import { sanitizeCallerId } from '@life/service-kit';
import type { Response } from 'express';
import type { User } from '../users/user.entity.js';
import { UsersService } from '../users/users.service.js';
import { AccountAttemptBudget } from './account-attempt-budget.js';
import { verifyCredentials } from './credentials.js';

/** Failed submissions one username at one address gets before the door closes. */
export const FAILURES_BEFORE_LOCKOUT = 3;

/**
 * The first block, doubled for every failure past the threshold (30s, 60s,
 * 120s, …) and capped so a locked-out owner can always come back the same hour
 * — a permanent lock is a denial of service against the only account there is.
 */
const FIRST_BLOCK_MS = 30_000;
const LONGEST_BLOCK_MS = 15 * 60_000;

/** Distinct pairs accumulate; the table sweeps finished blocks once it is large. */
const PRUNE_THRESHOLD = 10_000;

/** What one credential submission resolves to. */
export type PasswordVerdict =
  | { kind: 'admitted'; user: User }
  | { kind: 'rejected' }
  | { kind: 'locked-out'; retryAfterSeconds: number };

interface Attempts {
  failures: number;
  blockedUntilMs: number;
}

/**
 * The failed-password ledger. One record per username-at-address pair, so a
 * shared network address cannot lock a stranger out of their own account and a
 * leaked username cannot be locked out by an attacker sitting elsewhere. The
 * address-independent bound beside it is `account-attempt-budget.ts`.
 *
 * The ledger lives in this process, which is honest for this deployment: the
 * IdP runs as one instance against one SQLite file, exactly like its sessions.
 */
export class PasswordLockout {
  private readonly attempts = new Map<string, Attempts>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The wait this pair still owes; 0 means it may spend a hash again. */
  remainingBlockMs(scope: string): number {
    this.forgetFinishedBlocks();
    const record = this.attempts.get(scope);
    return record ? Math.max(0, record.blockedUntilMs - this.now()) : 0;
  }

  /** Records a failure, arming the block once the free attempts are spent. */
  noteFailure(scope: string): void {
    const failures = (this.attempts.get(scope)?.failures ?? 0) + 1;
    this.attempts.set(scope, { failures, blockedUntilMs: blockUntilMs(failures, this.now()) });
  }

  /** A word on the door the owner remembers; the pair starts over. */
  forget(scope: string): void {
    this.attempts.delete(scope);
  }

  /**
   * Only bounded growth here is the number of pairs, so the sweep waits until
   * that number is large rather than walking the table on every request.
   */
  private forgetFinishedBlocks(): void {
    if (this.attempts.size < PRUNE_THRESHOLD) return;
    const nowMs = this.now();
    for (const [scope, record] of this.attempts) {
      if (record.blockedUntilMs <= nowMs) this.attempts.delete(scope);
    }
  }
}

/** `0` until the free attempts are spent, then doubling up to the cap. */
function blockUntilMs(failures: number, nowMs: number): number {
  const strikes = failures - FAILURES_BEFORE_LOCKOUT;
  if (strikes < 0) return 0;
  return nowMs + Math.min(FIRST_BLOCK_MS * 2 ** strikes, LONGEST_BLOCK_MS);
}

/**
 * The ledger key: `username:address`. A colon is the separator because the
 * sanitiser strips colons from both values, so neither half can pose as the
 * other's boundary and address a pair it does not own.
 */
export function lockoutScope(username: string, clientIp: string | undefined): string {
  return `${sanitizeCallerId(username.trim())}:${sanitizeCallerId(clientIp ?? '')}`;
}

/** One message for every lockout, so the response never says who was close. */
export const LOCKED_OUT_MESSAGE = 'Too many failed sign-in attempts. Try again later.';

/**
 * The credential door both login forms walk through: check both ledgers, then
 * spend a hash. A locked pair or a locked account never reaches
 * `verifyCredentials`, so argon2 costs the service nothing while an attacker
 * keeps knocking.
 */
@Injectable()
export class PasswordGate {
  private readonly accounts = new AccountAttemptBudget();

  constructor(
    private readonly users: UsersService,
    private readonly lockout: PasswordLockout,
  ) {}

  async attempt(
    username: string,
    password: string,
    clientIp: string | undefined,
  ): Promise<PasswordVerdict> {
    const pair = lockoutScope(username, clientIp);
    const waitSeconds = this.secondsUntilAdmitted(pair, username);
    if (waitSeconds > 0) {
      return { kind: 'locked-out', retryAfterSeconds: waitSeconds };
    }

    const user = await verifyCredentials(this.users, username, password);
    if (!user) {
      this.lockout.noteFailure(pair);
      this.accounts.noteFailure(username);
      return { kind: 'rejected' };
    }

    this.lockout.forget(pair);
    this.accounts.forget(username);
    return { kind: 'admitted', user };
  }

  /** The longer of the two waits a submission owes: its pair's and its account's. */
  private secondsUntilAdmitted(pair: string, username: string): number {
    const pairWaitMs = this.lockout.remainingBlockMs(pair);
    const accountWaitMs = this.accounts.remainingWindowMs(username);
    return Math.ceil(Math.max(pairWaitMs, accountWaitMs) / 1000);
  }
}

/** The refusal both credential doors share: a status, a wait, and no detail. */
export function refuseLockedOut(response: Response, retryAfterSeconds: number): void {
  response
    .status(HttpStatus.TOO_MANY_REQUESTS)
    .set('Retry-After', String(retryAfterSeconds))
    .type('text/plain')
    .send(LOCKED_OUT_MESSAGE);
}
