/**
 * Token-provider suite (SPEC-ops-agent-contract §3.5): the MCP adapter's
 * refreshing read. A token outside the skew window passes through untouched; one
 * inside it rotates once through `refresh()` against the stub IdP, which is what
 * persists the rotated pair. An absent store reads as `undefined`; a store whose
 * rotation was refused, unreachable, or never had a refresh token raises
 * `RefreshRejected` — a dead credential, not a forgotten login — and concurrent
 * readers share one rotation.
 *
 * The suite is also the boundary check: both adapters get the refreshing read, so
 * an executor wired as `cli/run.ts` wires it rotates exactly like the MCP one. No
 * test contacts the real IdP.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { login } from '../src/auth/login.js';
import { currentAccessToken } from '../src/auth/token-provider.js';
import { readTokens, storeTokens } from '../src/auth/token-store.js';
import { sampleRegistry } from '../src/fixtures/sample.js';
import { createMcpServer } from '../src/mcp/server.js';
import { main as runCli } from '../src/cli/run.js';
import { sampleApiToken, startStubApi, type StubApi } from './support/stub-api.js';
import { REFRESH_REJECTED_DETAIL } from '../src/transport/errors.js';
import { startStubIdp, type StubIdp } from './support/stub-idp.js';

const ONE_HOUR_MS = 3_600_000;
const TEN_MINUTES_MS = 600_000;
/** Inside the default 60 s window: this token is due a rotation. */
const EXPIRING_SOON_MS = 1_000;
/** Wider than an hour, so a freshly rotated pair is inside the window too. */
const ALWAYS_ROTATE_SKEW_MS = String(2 * ONE_HOUR_MS);
/** The `.ts` hook and the child entry the race spawns, both relative to the package directory. */
const TRANSPILE_HOOK = './test/support/transpile-require.cjs';
const TOKEN_READER_FIXTURE = 'test/support/token-reader-fixture.ts';

let idp: StubIdp;
let api: StubApi;
let credentialDirectory = '';
let savedCredentialsPath: string | undefined;
let savedIssuer: string | undefined;
let savedSkew: string | undefined;

beforeEach(async () => {
  credentialDirectory = mkdtempSync(join(tmpdir(), 'life-ops-token-provider-'));
  idp = await startStubIdp();
  api = await startStubApi({ ownerSubject: 'owner-1' });
  savedCredentialsPath = process.env.LIFE_OPS_CREDENTIALS_PATH;
  savedIssuer = process.env.IDP_ISSUER;
  savedSkew = process.env.LIFE_OPS_REFRESH_SKEW_MS;
  process.env.LIFE_OPS_CREDENTIALS_PATH = join(credentialDirectory, 'credentials.json');
  process.env.IDP_ISSUER = idp.issuer;
  delete process.env.LIFE_OPS_REFRESH_SKEW_MS;
});

afterEach(async () => {
  restore('LIFE_OPS_CREDENTIALS_PATH', savedCredentialsPath);
  restore('IDP_ISSUER', savedIssuer);
  restore('LIFE_OPS_REFRESH_SKEW_MS', savedSkew);
  rmSync(credentialDirectory, { recursive: true, force: true });
  await api.stop();
  await idp.stop();
});

describe('a token outside the skew window', () => {
  it('is returned as stored, with no rotation', async () => {
    await storeTokens({
      accessToken: sampleApiToken,
      refreshToken: 'stub.refresh.token',
      expiresAt: Date.now() + ONE_HOUR_MS,
    });

    expect(await currentAccessToken()).toBe(sampleApiToken);
    expect(idp.rotations()).toBe(0);
  });
});

describe('a token inside the skew window', () => {
  it('rotates once and returns the rotated access token', async () => {
    await storeExpiringTokens();

    const accessToken = await currentAccessToken();

    expect(idp.rotations()).toBe(1);
    expect(accessToken).not.toBe(sampleApiToken);
    expect(accessToken).toBe((await readTokens())?.accessToken);
  });

  it('leaves the pair refresh wrote persisted, not one the provider assembled', async () => {
    await storeExpiringTokens();
    const refreshTokenBeforeRotation = (await readTokens())?.refreshToken;

    const accessToken = await currentAccessToken();
    const persisted = await readTokens();

    expect(persisted).toEqual({
      accessToken,
      refreshToken: expect.any(String),
      expiresAt: expect.any(Number),
    });
    expect(persisted?.refreshToken).not.toBe(refreshTokenBeforeRotation);
    expect(persisted?.expiresAt).toBeGreaterThan(Date.now() + TEN_MINUTES_MS);
  });
});

describe('refreshing cannot happen', () => {
  it('answers undefined when the store holds no tokens', async () => {
    expect(await currentAccessToken()).toBeUndefined();
  });

  it('raises a dead credential when the store holds no refresh token', async () => {
    await storeTokens({
      accessToken: sampleApiToken,
      refreshToken: undefined,
      expiresAt: Date.now() + EXPIRING_SOON_MS,
    });

    await expect(currentAccessToken()).rejects.toThrow(REFRESH_REJECTED_DETAIL);
    expect(idp.rotations()).toBe(0);
  });

  it('raises a dead credential when the IdP refuses the grant', async () => {
    await storeTokens({
      accessToken: sampleApiToken,
      refreshToken: 'not-a-live-refresh',
      expiresAt: Date.now() + EXPIRING_SOON_MS,
    });

    await expect(currentAccessToken()).rejects.toThrow(REFRESH_REJECTED_DETAIL);
    expect(idp.rotations()).toBe(0);
  });

  it('raises a dead credential when the issuer throws, and asks it only once', async () => {
    const brokenIssuer = await startBrokenIssuer();
    try {
      await storeExpiringTokens();
      process.env.IDP_ISSUER = brokenIssuer.issuer;

      await expect(currentAccessToken()).rejects.toThrow(REFRESH_REJECTED_DETAIL);
      expect(brokenIssuer.requestCount()).toBe(1);
    } finally {
      await brokenIssuer.stop();
    }
  });
});

describe('concurrent readers', () => {
  it('share one rotation, and a later call after settle rotates again', async () => {
    process.env.LIFE_OPS_REFRESH_SKEW_MS = ALWAYS_ROTATE_SKEW_MS;
    await storeExpiringTokens();

    const readers = await Promise.all(Array.from({ length: 10 }, () => currentAccessToken()));
    expect(idp.rotations()).toBe(1);
    expect(new Set(readers).size).toBe(1);

    await currentAccessToken();

    expect(idp.rotations()).toBe(2);
  });

  it('share one rejection, and a later call after settle raises again', async () => {
    process.env.LIFE_OPS_REFRESH_SKEW_MS = ALWAYS_ROTATE_SKEW_MS;
    await storeTokens({
      accessToken: sampleApiToken,
      refreshToken: 'not-a-live-refresh',
      expiresAt: Date.now() + EXPIRING_SOON_MS,
    });

    const readers = await Promise.all(
      Array.from({ length: 5 }, () => currentAccessToken().catch((error: Error) => error.message)),
    );

    expect(readers).toEqual(Array.from({ length: 5 }, () => REFRESH_REJECTED_DETAIL));

    await expect(currentAccessToken()).rejects.toThrow(REFRESH_REJECTED_DETAIL);
  });

  it('two processes share one rotation', async () => {
    await storeExpiringTokens();

    const runs = await Promise.all([readTokenInChild(), readTokenInChild()]);
    const rotated = (await readTokens())?.accessToken;

    // A rotation may present the refresh token once: the stub IdP consumes it on use and answers a
    // replay with `invalid_grant`, exactly as the real one revokes the grant family — so one
    // rotation is the whole proof of mutual exclusion.
    expect(idp.rotations()).toBe(1);
    expect(rotated).not.toBe(sampleApiToken);
    // No skew is forced here, so the case runs at the provider's default 60 s window and the pair
    // the winner writes — an hour of life — sits comfortably outside it. Whichever child loses then
    // stops for a reason the timing picks, and both are correct: one that read before the write
    // waits on the lock and finds an access token that is no longer the one it saw, which is the
    // token-identity short-circuit, while one that read after the write takes no lock at all,
    // because an hour of life is not stale. Either interleaving leaves exactly one rotation.
    expect(runs.map(answerOf)).toEqual([rotated, rotated]);
    expect(runs.map((run) => run.code)).toEqual([0, 0]);
    expect(lockFilesIn(credentialDirectory)).toEqual([]);
  });
});

describe('LIFE_OPS_REFRESH_SKEW_MS', () => {
  it('disables the window at 0, so even an expired token is handed over as stored', async () => {
    process.env.LIFE_OPS_REFRESH_SKEW_MS = '0';
    await storeTokens({
      accessToken: sampleApiToken,
      refreshToken: 'stub.refresh.token',
      expiresAt: Date.now() - ONE_HOUR_MS,
    });

    expect(await currentAccessToken()).toBe(sampleApiToken);
    expect(idp.rotations()).toBe(0);
  });

  it('falls back to 60 s when the value is unparseable', async () => {
    process.env.LIFE_OPS_REFRESH_SKEW_MS = 'soon';
    await storeExpiringTokens();

    expect(await currentAccessToken()).not.toBe(sampleApiToken);
    expect(idp.rotations()).toBe(1);
  });
});

describe('the adapters', () => {
  it('has the MCP server rotate through the provider', async () => {
    await storeExpiringTokens();

    await askToolCall();

    expect(idp.rotations()).toBe(1);
    expect(api.requestLog[0]?.headers['authorization']).toBe(
      `Bearer ${(await readTokens())?.accessToken}`,
    );
  });

  it('has the CLI wire the same provider, so its calls rotate too', async () => {
    await storeExpiringTokens();
    const stderr: string[] = [];

    const exit = await runCli({
      argv: ['sample', 'list'],
      service: async () => ({ registry: sampleRegistry }),
      env: { ...process.env, LIFE_OPS_API_BASE: api.baseUrl },
      stdout: () => {},
      stderr: (line) => stderr.push(line),
      signIn: async () => {},
    });

    expect(stderr).toEqual([]);
    expect(exit).toBe(0);
    expect(idp.rotations()).toBe(1);
    expect(api.requestLog[0]?.headers['authorization']).toBe(
      `Bearer ${(await readTokens())?.accessToken}`,
    );
  });

  it('tells a CLI reader the credential expired, not that no token was found', async () => {
    await storeTokens({
      accessToken: sampleApiToken,
      refreshToken: 'not-a-live-refresh',
      expiresAt: Date.now() + EXPIRING_SOON_MS,
    });
    const stderr: string[] = [];

    const exit = await runCli({
      argv: ['sample', 'list'],
      service: async () => ({ registry: sampleRegistry }),
      env: { ...process.env, LIFE_OPS_API_BASE: api.baseUrl },
      stdout: () => {},
      stderr: (line) => stderr.push(line),
      signIn: async () => {},
    });

    expect(exit).toBe(1);
    expect(stderr.join('\n')).toBe(
      'sample.list failed (unauthenticated): ' +
        `${REFRESH_REJECTED_DETAIL}, run \`npm run ops -- login\``,
    );
  });
});

/**
 * The expiring entry the window cases start from: a real login, so the stub IdP
 * knows the refresh token, then the same pair aged into the window.
 */
async function storeExpiringTokens(): Promise<void> {
  const stored = await login({ issuer: idp.issuer, openBrowser: idp.openBrowser });
  await storeTokens({ ...stored, expiresAt: Date.now() + EXPIRING_SOON_MS });
}

/** One spawned reader: what it printed, what it complained about, and how it exited. */
interface TokenReaderRun {
  stdout: string;
  stderr: string;
  code: number | null;
}

/**
 * The child half of the race: the fixture through the same `.ts` hook the SDK suite spawns with.
 * It inherits this suite's `LIFE_OPS_CREDENTIALS_PATH`, `IDP_ISSUER`, and forced-rotate skew, so
 * both children and the parent resolve one store and one stub IdP — no environment is invented
 * here, and `cwd` is the package directory so the two relative paths line up.
 */
function readTokenInChild(): Promise<TokenReaderRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--require', TRANSPILE_HOOK, TOKEN_READER_FIXTURE], {
      cwd: packageRoot(),
      env: { ...process.env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ stdout, stderr, code }));
  });
}

/** A child's answer: its token, or the failure it exited with — stderr rides into the assertion. */
function answerOf(run: TokenReaderRun): string {
  return run.code === 0 ? run.stdout.trim() : `exit ${run.code}: ${run.stderr.trim()}`;
}

/** What a settled run left in the credential directory: the release runs in a `finally`, so none. */
function lockFilesIn(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith('.lock'));
}

/** The package directory the suite runs from — the children's cwd, so relative paths line up. */
function packageRoot(): string {
  return join(__dirname, '..');
}

async function askToolCall(): Promise<unknown> {
  const server = createMcpServer({
    registry: sampleRegistry,
    apiBase: api.baseUrl,
    env: process.env,
    stdout: () => {},
    stderr: () => {},
  });
  return await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'sample_list', arguments: {} },
  });
}

/** An issuer whose metadata is not JSON, so discovery throws; it counts what it was asked. */
interface BrokenIssuer {
  issuer: string;
  requestCount: () => number;
  stop: () => Promise<void>;
}

async function startBrokenIssuer(): Promise<BrokenIssuer> {
  let count = 0;
  const server = createServer((_request, response) => {
    count += 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('not json');
  });
  const port = await listenOnLoopback(server);
  return {
    issuer: `http://127.0.0.1:${port}`,
    requestCount: () => count,
    stop: () => closeServer(server),
  };
}

function listenOnLoopback(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}

function restore(name: string, saved: string | undefined): void {
  if (saved === undefined) delete process.env[name];
  else process.env[name] = saved;
}
