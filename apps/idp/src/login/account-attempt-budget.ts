/**
 * The account-wide attempt budget: the failed submissions one username absorbs
 * in a window, counted across every source address. `PasswordLockout` bounds one
 * username *at one address*, which says nothing about an attacker holding an
 * address pool — three fresh guesses per address is an unbounded guess count.
 * This is the second bound, and it is the one that closes guessing rather than
 * only making it expensive.
 *
 * Ten per quarter hour, and the arithmetic is why. One guess spends one
 * argon2id verify at argon2's defaults (m=65536 KiB, p=4, t=3): roughly 40-60 ms
 * of a core and 64 MiB of memory. The attacker pays none of that — they pay a
 * request — so against an address pool the only ceiling on guesses was this
 * instance's own throughput, about 20 a second, ~1.7 million a day against one
 * account. Ten is 960 a day, ~1800 times less: it walks the ten thousand most
 * common passwords in ten days and the six-lowercase-letter space in ~880 years,
 * and a whole day of guessing costs the box ~48 s of CPU instead of all of it.
 *
 * The window is the price a legitimate owner pays, and they pay it by waiting,
 * never by asking an administrator: this record is a sliding window, so the
 * longest an attacker can shut an owner out is one window — fifteen minutes from
 * the last failed attempt — and a successful sign-in clears it outright. A
 * person mistyping cannot reach ten in a quarter hour from one address either,
 * because the pair's block starts at the third failure and doubles. An attacker
 * who keeps ten failures per window alive keeps the account shut for as long as
 * they keep paying for it; every bound that ignores the address carries that
 * edge, and it is the cheap side of the trade against an unbounded guess count.
 */
export const ATTEMPTS_PER_ACCOUNT_WINDOW = 10;
export const ACCOUNT_WINDOW_MS = 15 * 60_000;

/** Long enough for any real username, and short enough to key a table with. */
const LONGEST_ACCOUNT_NAME = 256;

/** Distinct accounts accumulate; the table sweeps emptied windows once it is large. */
const SWEEP_THRESHOLD = 10_000;

/**
 * Failed submissions per account inside a sliding window, whatever address they
 * came from. In this process for the same reason the pair ledger is: this
 * deployment runs one IdP against one SQLite file.
 */
export class AccountAttemptBudget {
  private readonly failuresByAccount = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /** 0 while the account may spend a hash again, otherwise the wait it owes in ms. */
  remainingWindowMs(username: string): number {
    const spent = this.failuresWithinWindow(username);
    if (spent.length < ATTEMPTS_PER_ACCOUNT_WINDOW) return 0;
    return spent[0] + ACCOUNT_WINDOW_MS - this.now();
  }

  /**
   * Records one guess spent. A request that is refused never reaches here, so
   * knocking on a full window cannot push it further out.
   */
  noteFailure(username: string): void {
    const spent = this.failuresWithinWindow(username);
    this.failuresByAccount.set(accountOf(username), [...spent, this.now()]);
    this.forgetEmptiedWindows();
  }

  /** The owner's own sign-in clears the record and the account starts over. */
  forget(username: string): void {
    this.failuresByAccount.delete(accountOf(username));
  }

  private failuresWithinWindow(username: string): number[] {
    const oldestStillCounted = this.now() - ACCOUNT_WINDOW_MS;
    return (this.failuresByAccount.get(accountOf(username)) ?? []).filter(
      (failedAt) => failedAt > oldestStillCounted,
    );
  }

  /** Only the number of accounts attacked is unbounded, so the sweep waits for it. */
  private forgetEmptiedWindows(): void {
    if (this.failuresByAccount.size < SWEEP_THRESHOLD) return;
    const oldestStillCounted = this.now() - ACCOUNT_WINDOW_MS;
    for (const [account, failures] of this.failuresByAccount) {
      const newestFailure = failures[failures.length - 1];
      if (newestFailure <= oldestStillCounted) this.failuresByAccount.delete(account);
    }
  }
}

/** The account the user lookup will see: trimmed the way it trims, and short. */
function accountOf(username: string): string {
  return username.trim().slice(0, LONGEST_ACCOUNT_NAME);
}
