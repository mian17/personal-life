/**
 * The child the two-process race starts (`test/token-provider.test.ts`): exactly one
 * `currentAccessToken()` read, the answer on stdout, and nothing else. Both children inherit the
 * suite's `LIFE_OPS_CREDENTIALS_PATH`, so this prints what a spawned ops process would hand the
 * gateway — the value whose agreement across two processes proves the refresh lock.
 *
 * A token is the only stdout line. A dead credential prints its reason on stderr and exits 1, so
 * a losing child's `invalid_grant` reaches the suite's assertion message instead of vanishing.
 */
import { currentAccessToken } from '../../src/auth/token-provider.js';

await answer();

async function answer(): Promise<void> {
  try {
    const token = await currentAccessToken();
    if (token === undefined) throw new Error('the store held no token');
    process.stdout.write(`${token}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
