import {
  ACCOUNT_WINDOW_MS,
  ATTEMPTS_PER_ACCOUNT_WINDOW,
  AccountAttemptBudget,
} from '../src/login/account-attempt-budget.js';

const TEN_MINUTES_MS = 10 * 60_000;
const FIVE_MINUTES_MS = 5 * 60_000;

describe('AccountAttemptBudget', () => {
  let nowMs: number;
  let budget: AccountAttemptBudget;

  beforeEach(() => {
    nowMs = 0;
    budget = new AccountAttemptBudget(() => nowMs);
  });

  const spendFailures = (username: string, failures = ATTEMPTS_PER_ACCOUNT_WINDOW) => {
    for (let spent = 0; spent < failures; spent += 1) budget.noteFailure(username);
  };

  it('admits the account while its window still has room', () => {
    spendFailures('alice', ATTEMPTS_PER_ACCOUNT_WINDOW - 1);
    expect(budget.remainingWindowMs('alice')).toBe(0);
  });

  it('closes the account on the failure that fills the window', () => {
    spendFailures('alice');
    expect(budget.remainingWindowMs('alice')).toBe(ACCOUNT_WINDOW_MS);
  });

  it('reopens the account exactly one window after the oldest counted failure', () => {
    spendFailures('alice');

    nowMs = ACCOUNT_WINDOW_MS - 1;
    expect(budget.remainingWindowMs('alice')).toBe(1);

    nowMs = ACCOUNT_WINDOW_MS;
    expect(budget.remainingWindowMs('alice')).toBe(0);
  });

  it('slides, so a burst that ages out reopens the account without an administrator', () => {
    spendFailures('alice', ATTEMPTS_PER_ACCOUNT_WINDOW - 1);

    // The tenth failure lands ten minutes in; the nine at zero still count, so
    // the wait is five minutes — the time left on the oldest one, not a full
    // window and not a ban.
    nowMs = TEN_MINUTES_MS;
    budget.noteFailure('alice');
    expect(budget.remainingWindowMs('alice')).toBe(FIVE_MINUTES_MS);

    nowMs += FIVE_MINUTES_MS;
    expect(budget.remainingWindowMs('alice')).toBe(0);
  });

  it('counts a padded spelling as the same account the lookup finds', () => {
    spendFailures(' alice ');
    expect(budget.remainingWindowMs('alice')).toBe(ACCOUNT_WINDOW_MS);
  });

  it('starts the account over after a successful sign-in', () => {
    spendFailures('alice');
    budget.forget('alice');
    expect(budget.remainingWindowMs('alice')).toBe(0);
  });
});
