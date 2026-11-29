/**
 * Meditation parity suite — the mirror of `focus-parity.test.ts` for the
 * four-resource `meditation` module. One meditation call runs through the CLI
 * adapter and through the MCP adapter (`tools/call`), each against a freshly
 * started, identically seeded stub service, and the recorded HTTP request (method,
 * path, query, JSON body) plus the rendered output must match — all six ops, the
 * day-window bounds included. Error parity covers validator failure, missing token,
 * and `401`. No test contacts a real service or IdP.
 *
 * The registry block pins the three decisions this module argues rather than
 * derives: `goals` is read-only through this package, so no `PUT`-shaped op rewrites
 * an aim already recorded; a recorded sitting is never deleted; and `settings` is
 * read-only too, so no op carries the self-set aim back to the service.
 */
import { join, dirname } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { main as runCli } from '../src/cli/run.js';
import { createMcpServer } from '../src/mcp/server.js';
import { findOp } from '../src/core/registry.js';
import type { ResourceRegistry } from '../src/core/types.js';
import * as meditationService from '../src/services/meditation.js';
import { storeTokens } from '../src/auth/token-store.js';
import {
  sampleApiToken,
  startStubApi,
  type RecordingStubApi,
  type SampleRow,
  type StubApi,
} from './support/stub-api.js';

const OWNER_SUBJECT = 'owner-a';
const VALID_REFRESH_TOKEN = 'stub.refresh.token';
const ONE_HOUR_MS = 3_600_000;

const MISSING_TOKEN_MESSAGE =
  'sittings.list failed (unauthenticated): no token found, run `npm run ops -- login` first';
const REFUSED_TOKEN_MESSAGE = 'sittings.list failed (unauthenticated): Unauthorized';
const OPEN_WINDOW_MESSAGE =
  'sittings-days.list failed (invalidInput): from: required; to: required';
const EMPTY_SITTING_MESSAGE =
  'sittings.create failed (invalidInput): day: required; startedAt: required; endedAt: required; plannedMinutes: required; elapsedSeconds: required; outcome: required';

/** The same call in both dialects: CLI flags and MCP tool arguments. */
interface AdapterCall {
  resource: string;
  argv: string[];
  tool: string;
  args: Record<string, unknown>;
}

interface CliOutcome {
  exit: number;
  text: string;
}

interface McpOutcome {
  text: string;
  failed: boolean;
}

/** What both adapters produced for one call, and the request each left behind. */
interface AdapterPair {
  cli: CliOutcome;
  mcp: McpOutcome;
  cliWire: WireShape | undefined;
  mcpWire: WireShape | undefined;
}

/** The adapter-owned part of a recorded request; transport headers carry no signal. */
interface WireShape {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  authorization: string | undefined;
}

let credentialsFile = '';

beforeEach(async () => {
  credentialsFile = join(
    mkdtempSync(join(tmpdir(), 'life-ops-meditation-parity-')),
    'credentials.json',
  );
  process.env.LIFE_OPS_CREDENTIALS_PATH = credentialsFile;
  await storeTokens({
    accessToken: sampleApiToken,
    refreshToken: VALID_REFRESH_TOKEN,
    expiresAt: Date.now() + ONE_HOUR_MS,
  });
});

afterEach(() => {
  delete process.env.LIFE_OPS_CREDENTIALS_PATH;
  rmSync(dirname(credentialsFile), { recursive: true, force: true });
});

describe('the meditation registry', () => {
  it('declares the four resources at their service base paths', () => {
    expect(meditationService.resources.map((resource) => resource.name)).toEqual([
      'sittings',
      'sittings-days',
      'settings',
      'goals',
    ]);
    expect(meditationService.resources.map((resource) => resource.basePath)).toEqual([
      '/api/sessions',
      '/api/sessions/days',
      '/api/settings',
      '/api/settings/goals',
    ]);
  });

  it('declares six ops across the four resources', () => {
    expect(opNames()).toEqual([
      'sittings_create',
      'sittings_list',
      'sittings_get',
      'sittings-days_list',
      'settings_get',
      'goals_list',
    ]);
  });

  it('records a sitting, lists it, reads it back — and never deletes one, the policy cut', () => {
    expect(kindsOf('sittings')).toEqual(['create', 'list', 'get']);
  });

  it('reads the settings and only reads them, the policy cut', () => {
    expect(kindsOf('settings')).toEqual(['get']);
  });

  it('reads the goal history and only reads it, the policy cut', () => {
    expect(kindsOf('goals')).toEqual(['list']);
  });

  it('declares the settings read with no field at all', () => {
    expect(Object.keys(findOp(registryOf('settings'), 'get').fields)).toEqual([]);
  });

  it('bounds the day window and nothing else', () => {
    const window = findOp(registryOf('sittings-days'), 'list');
    expect(Object.keys(window.fields)).toEqual(['from', 'to']);
    expect(window.fields['from'].required).toBe(true);
    expect(window.fields['to'].required).toBe(true);
  });

  it("sends a sitting's outcome as one of the two the service records", () => {
    const outcome = findOp(registryOf('sittings'), 'create').fields['outcome'];
    expect(outcome.enum).toEqual(['finished', 'kept']);
    expect(outcome.required).toBe(true);
  });
});

describe('meditation operation parity', () => {
  it('sends the same sitting and renders the same row', async () => {
    const pair = await runBoth({
      resource: 'sittings',
      argv: [
        'sittings',
        'create',
        '--day',
        '2026-10-14',
        '--started-at',
        '2026-10-14T07:00:00.000Z',
        '--ended-at',
        '2026-10-14T07:15:00.000Z',
        '--planned-minutes',
        '15',
        '--elapsed-seconds',
        '900',
        '--outcome',
        'finished',
      ],
      tool: 'sittings_create',
      args: {
        day: '2026-10-14',
        startedAt: '2026-10-14T07:00:00.000Z',
        endedAt: '2026-10-14T07:15:00.000Z',
        plannedMinutes: 15,
        elapsedSeconds: 900,
        outcome: 'finished',
      },
    });

    expectSuccessful(pair);
    expect(pair.cliWire?.method).toBe('POST');
    expect(pair.cliWire?.path).toBe('/api/sessions');
    expect(pair.cliWire?.body).toEqual({
      day: '2026-10-14',
      startedAt: '2026-10-14T07:00:00.000Z',
      endedAt: '2026-10-14T07:15:00.000Z',
      plannedMinutes: 15,
      elapsedSeconds: 900,
      outcome: 'finished',
    });
    expect(redactedId(pair.mcp.text)).toBe(redactedId(pair.cli.text));
  });

  it('sends the same page window and renders the same sitting page', async () => {
    const pair = await runBoth({
      resource: 'sittings',
      argv: ['sittings', 'list', '--limit', '20', '--cursor', 'page-2'],
      tool: 'sittings_list',
      args: { limit: 20, cursor: 'page-2' },
    });

    expectSuccessful(pair);
    expect(pair.cliWire?.method).toBe('GET');
    expect(pair.cliWire?.path).toBe('/api/sessions');
    expect(pair.cliWire?.query).toEqual({ limit: '20', cursor: 'page-2' });
    expect(pair.mcp.text).toBe(pair.cli.text);
  });

  it('sends the same sitting read and renders the same row', async () => {
    const pair = await runBoth({
      resource: 'sittings',
      argv: ['sittings', 'get', '--id', 'sitting-a'],
      tool: 'sittings_get',
      args: { id: 'sitting-a' },
    });

    expectSuccessful(pair);
    expect(pair.cliWire?.method).toBe('GET');
    expect(pair.cliWire?.path).toBe('/api/sessions/sitting-a');
    expect(pair.cliWire?.body).toBeUndefined();
    expect(pair.mcp.text).toBe(pair.cli.text);
  });

  it('sends the same day window and renders the same days', async () => {
    const pair = await runBoth({
      resource: 'sittings-days',
      argv: ['sittings-days', 'list', '--from', '2026-10-01', '--to', '2026-10-14'],
      tool: 'sittings-days_list',
      args: { from: '2026-10-01', to: '2026-10-14' },
    });

    expectSuccessful(pair);
    expect(pair.cliWire?.method).toBe('GET');
    expect(pair.cliWire?.path).toBe('/api/sessions/days');
    expect(pair.cliWire?.query).toEqual({ from: '2026-10-01', to: '2026-10-14' });
    expect(pair.mcp.text).toBe(pair.cli.text);
  });

  it('sends the settings read and renders the same settings', async () => {
    const pair = await runBoth({
      resource: 'settings',
      argv: ['settings', 'get'],
      tool: 'settings_get',
      args: {},
    });

    expectSuccessful(pair);
    expect(pair.cliWire?.method).toBe('GET');
    expect(pair.cliWire?.path).toBe('/api/settings');
    expect(pair.cliWire?.query).toEqual({});
    expect(pair.cliWire?.body).toBeUndefined();
    expect(pair.cli.text).toContain('"goalMinutes": 20');
    expect(pair.mcp.text).toBe(pair.cli.text);
  });

  it('sends the same goal history read and renders the same goals', async () => {
    const pair = await runBoth({
      resource: 'goals',
      argv: ['goals', 'list'],
      tool: 'goals_list',
      args: {},
    });

    expectSuccessful(pair);
    expect(pair.cliWire?.method).toBe('GET');
    expect(pair.cliWire?.path).toBe('/api/settings/goals');
    expect(pair.mcp.text).toBe(pair.cli.text);
  });
});

describe('meditation error parity', () => {
  it('refuses a sitting with no fields and sends nothing', async () => {
    const pair = await runBoth({
      resource: 'sittings',
      argv: ['sittings', 'create'],
      tool: 'sittings_create',
      args: {},
    });

    expectFailed(pair);
    expect(pair.cli.text).toBe(EMPTY_SITTING_MESSAGE);
    expect(pair.mcp.text).toBe(pair.cli.text);
    expect(pair.cliWire).toBeUndefined();
    expect(pair.mcpWire).toBeUndefined();
  });

  it('refuses a window with no bounds and sends nothing', async () => {
    const pair = await runBoth({
      resource: 'sittings-days',
      argv: ['sittings-days', 'list'],
      tool: 'sittings-days_list',
      args: {},
    });

    expectFailed(pair);
    expect(pair.cli.text).toBe(OPEN_WINDOW_MESSAGE);
    expect(pair.mcp.text).toBe(pair.cli.text);
    expect(pair.cliWire).toBeUndefined();
    expect(pair.mcpWire).toBeUndefined();
  });

  it('renders a missing token identically and sends nothing', async () => {
    process.env.LIFE_OPS_CREDENTIALS_PATH = join(dirname(credentialsFile), 'absent.json');
    const pair = await runBoth({
      resource: 'sittings',
      argv: ['sittings', 'list'],
      tool: 'sittings_list',
      args: {},
    });

    expectFailed(pair);
    expect(pair.cli.text).toBe(MISSING_TOKEN_MESSAGE);
    expect(pair.mcp.text).toBe(pair.cli.text);
    expect(pair.cliWire).toBeUndefined();
    expect(pair.mcpWire).toBeUndefined();
  });

  it('renders a refused token identically', async () => {
    await storeTokens({
      accessToken: 'bogus',
      refreshToken: undefined,
      expiresAt: Date.now() + ONE_HOUR_MS,
    });
    const pair = await runBoth({
      resource: 'sittings',
      argv: ['sittings', 'list'],
      tool: 'sittings_list',
      args: {},
    });

    expectFailed(pair);
    expect(pair.cli.text).toBe(REFUSED_TOKEN_MESSAGE);
    expect(pair.mcp.text).toBe(pair.cli.text);
  });
});

/** Runs one call through both adapters, each against an identically seeded stub. */
async function runBoth(call: AdapterCall): Promise<AdapterPair> {
  const cliStub = await startMeditationStub(call.resource);
  const mcpStub = await startMeditationStub(call.resource);
  try {
    const cli = await driveCli(call, cliStub);
    const mcp = await driveMcp(call, mcpStub);
    return { cli, mcp, cliWire: wireShapeOf(cliStub), mcpWire: wireShapeOf(mcpStub) };
  } finally {
    await cliStub.stop();
    await mcpStub.stop();
  }
}

/** The meditation contract's own shape: the resource's base path, and the rows the service keeps. */
function startMeditationStub(resourceName: string): Promise<RecordingStubApi> {
  return startStubApi({
    ownerSubject: OWNER_SUBJECT,
    rows: seededRows(resourceName),
    collectionPath: registryOf(resourceName).basePath,
  });
}

async function driveCli(call: AdapterCall, stub: StubApi): Promise<CliOutcome> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const registry = registryOf(call.resource);
  const exit = await runCli({
    argv: call.argv,
    service: async () => ({ registry }),
    env: { ...process.env, LIFE_OPS_API_BASE: stub.baseUrl },
    stdout: (line) => {
      stdout.push(line);
    },
    stderr: (line) => {
      stderr.push(line);
    },
    signIn: async () => {},
  });
  return { exit, text: exit === 0 ? stdout.join('\n') : stderr.join('\n') };
}

async function driveMcp(call: AdapterCall, stub: StubApi): Promise<McpOutcome> {
  const server = createMcpServer({
    registry: registryOf(call.resource),
    apiBase: stub.baseUrl,
    env: process.env,
    stdout: () => {},
    stderr: () => {},
  });
  const reply = (await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: call.tool, arguments: call.args },
  })) as { result: { content: { type: string; text: string }[]; isError?: boolean } };
  return { text: reply.result.content[0].text, failed: reply.result.isError === true };
}

function registryOf(resourceName: string): ResourceRegistry {
  const resource = meditationService.resources.find((candidate) => candidate.name === resourceName);
  if (resource === undefined) throw new Error(`unknown meditation resource: ${resourceName}`);
  return resource;
}

/** Every op kind the resource declares, in declaration order — the exclusion pins read this. */
function kindsOf(resourceName: string): string[] {
  return registryOf(resourceName).ops.map((operation) => operation.kind);
}

/** Every `<resource>_<op>` tool name the module declares, in declaration order. */
function opNames(): string[] {
  return meditationService.resources.flatMap((resource) =>
    resource.ops.map((operation) => `${resource.name}_${operation.kind}`),
  );
}

/** The rows each resource's read answers with: sittings and their days, the aim, the settings row. */
function seededRows(resourceName: string): SampleRow[] {
  if (resourceName === 'sittings') return sittingRows();
  if (resourceName === 'sittings-days') return sittingDayRows();
  if (resourceName === 'goals') return goalRows();
  return [settingsRow()];
}

function sittingRows(): SampleRow[] {
  return [
    sittingRow({ id: 'sitting-a', day: '2026-10-13', outcome: 'finished' }),
    sittingRow({ id: 'sitting-b', day: '2026-10-14', outcome: 'kept' }),
  ];
}

/** One stored sitting: the day it is filed under and how it ended. */
function sittingRow(fields: { id: string; day: string; outcome: string }): SampleRow {
  return {
    id: fields.id,
    ownerSub: OWNER_SUBJECT,
    version: 0,
    day: fields.day,
    startedAt: `${fields.day}T07:00:00.000Z`,
    endedAt: `${fields.day}T07:15:00.000Z`,
    plannedMinutes: 15,
    elapsedSeconds: 900,
    outcome: fields.outcome,
  };
}

/** The window's rows: one day, and the whole minutes sat on it. */
function sittingDayRows(): SampleRow[] {
  return [
    { id: 'day-a', ownerSub: OWNER_SUBJECT, version: 0, day: '2026-10-13', totalMinutes: 15 },
    { id: 'day-b', ownerSub: OWNER_SUBJECT, version: 0, day: '2026-10-14', totalMinutes: 25 },
  ];
}

/** The one settings row: the aim this package may read and never writes. */
function settingsRow(): SampleRow {
  return {
    id: 'settings-a',
    ownerSub: OWNER_SUBJECT,
    version: 0,
    goalMinutes: 20,
    plannedMinutes: 15,
    bells: { enabled: false, offsetSec: 0, intervalSec: 600, repeat: null },
  };
}

/** The aim's history: one row per day a goal was set on. */
function goalRows(): SampleRow[] {
  return [
    { id: 'goal-a', ownerSub: OWNER_SUBJECT, version: 0, date: '2026-10-13', minutes: 20 },
    { id: 'goal-b', ownerSub: OWNER_SUBJECT, version: 0, date: '2026-10-14', minutes: 25 },
  ];
}

/** The adapter-owned shape of the last recorded request; `undefined` when none arrived. */
function wireShapeOf(stub: StubApi): WireShape | undefined {
  const recorded = stub.requestLog[stub.requestLog.length - 1];
  if (recorded === undefined) return undefined;
  return {
    method: recorded.method,
    path: recorded.path,
    query: recorded.query,
    body: recorded.body,
    authorization: recorded.headers['authorization'],
  };
}

function expectSuccessful(pair: AdapterPair): void {
  expect(pair.cli.exit).toBe(0);
  expect(pair.mcp.failed).toBe(false);
  expect(pair.mcpWire).toEqual(pair.cliWire);
}

function expectFailed(pair: AdapterPair): void {
  expect(pair.cli.exit).toBe(1);
  expect(pair.mcp.failed).toBe(true);
}

/** Creates assign server-chosen ids, so the comparison redacts that one volatile field. */
function redactedId(rendered: string): string {
  const parsed = JSON.parse(rendered) as Record<string, unknown>;
  return JSON.stringify({ ...parsed, id: '<id>' });
}
