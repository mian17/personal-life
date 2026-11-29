/**
 * The receiver spawns `git`, `gh` and `pi-sbx` with repository write
 * credentials, and its only intended caller is the SonarQube instance on
 * loopback. Binding every interface put an unthrottled agent trigger on the LAN,
 * where the HMAC gate still stops forgery but nothing stops a peer from trying.
 *
 * Asserted from the live server rather than from the source text: `0.0.0.0` and
 * `::` are the values that make `address()` report a wildcard, and only a real
 * bind tells them apart from `127.0.0.1`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { start } from '../receiver.mjs';

test('start listens on loopback only', async () => {
  const server = await start({
    port: 0,
    projectKey: 'personal-life',
    webhookSecret: 'test-secret',
    sonarToken: 'test-token',
    stateDir: mkdtempSync(join(tmpdir(), 'sonar-autofix-listen-')),
    dryRun: true,
  });
  await once(server, 'listening');
  try {
    assert.equal(server.address().address, '127.0.0.1');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
