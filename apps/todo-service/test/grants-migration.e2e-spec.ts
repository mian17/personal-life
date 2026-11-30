import 'reflect-metadata';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { OriginGrant } from '@life/service-kit';

/**
 * The key change is a schema change on a table that already holds grants, and prod
 * runs `synchronize: true` with no migrations directory — so the first boot after this
 * ships rebuilds `origin_grant` from the entity. The row a user provisioned before the
 * change is the permission that currently lets meals write their breakfast task, and a
 * rebuild that dropped it would revoke every existing grant silently.
 *
 * The fixture is the **old** DDL, written out exactly as the CLI wrote it, with one row
 * in it. Then the entity's `synchronize` runs over that file, and the assertions are on
 * the row: still there, same origin, still readable through the new key.
 */

const OLD_DDL =
  'CREATE TABLE "origin_grant" ("ownerSub" text NOT NULL, "clientId" text NOT NULL, ' +
  '"direction" text NOT NULL DEFAULT (\'write\'), "originService" text NOT NULL, ' +
  '"scope" text, "grantedAt" datetime NOT NULL, ' +
  '"disclosure" text, "disclosureHash" text, ' +
  'CONSTRAINT "UQ_origin_grant_owner_client_direction" UNIQUE ' +
  '("ownerSub", "clientId", "direction"), ' +
  'PRIMARY KEY ("ownerSub", "clientId", "direction"))';

describe('origin_grant key change over an existing table', () => {
  let dir: string;
  let fixture: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'grant-migration-'));
    fixture = join(dir, 'origin-grant');
    const db = new Database(fixture);
    try {
      db.exec(OLD_DDL);
      db.prepare(
        'INSERT INTO "origin_grant" ' +
          '("ownerSub", "clientId", "direction", "originService", "grantedAt") ' +
          'VALUES (?, ?, ?, ?, ?)',
      ).run('user-a', 'app', 'write', 'meal-service', '2026-01-01 00:00:00.000');
    } finally {
      db.close();
    }
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the existing grant when synchronize rebuilds the table on the new key', async () => {
    const dataSource = new DataSource({
      type: 'better-sqlite3',
      database: fixture,
      entities: [OriginGrant],
      synchronize: true,
    });
    await dataSource.initialize();
    try {
      const [row] = await dataSource.getRepository(OriginGrant).find();
      expect(row).toMatchObject({
        ownerSub: 'user-a',
        clientId: 'app',
        direction: 'write',
        originService: 'meal-service',
      });

      // And the new key accepts a second origin beside it: the whole point of the change.
      await dataSource.getRepository(OriginGrant).insert({
        ownerSub: 'user-a',
        clientId: 'app',
        direction: 'write',
        originService: 'meditation-service',
        scope: null,
        grantedAt: new Date(),
        disclosure: null,
        disclosureHash: null,
      });
      expect(await dataSource.getRepository(OriginGrant).count()).toBe(2);
    } finally {
      await dataSource.destroy();
    }
  });
});
