import 'reflect-metadata';
import { jest } from '@jest/globals';
import type { Repository } from 'typeorm';
import { GrantsService } from '../src/grants/grants.service.js';
import { OriginGrant } from '../src/grants/origin-grant.entity.js';

/**
 * The grant lookup contract: `(ownerSub, clientId, direction, originService)` is the
 * key, and a write lookup answers only for the origin it was asked about — a key with
 * no row is not granted anything, which is the caller's cue to answer 403 rather than
 * write somewhere unintended.
 *
 * A grant is per owner, so the same client id granted by two users is two rows: the
 * lookup must never answer one user's grant to another user's request.
 *
 * The last two blocks are the load-bearing ones. The BFF presents one `client_id`
 * (`app`) for every app it proxies, so meals and focus hold rows for the identical
 * `(ownerSub, clientId)` pair — which is why `direction` is in the primary key — and a
 * user who enables both meals and meditation holds two **write** rows for that same
 * pair, which is why `originService` is in the key too. With a three-column key
 * enabling meditation rewrote the meals row and a `meal:breakfast` tick answered 404.
 */

const ownerA = 'user-a';
const ownerB = 'user-b';
const producerA = 'producer-a';
const appClient = 'app';
const grantedAt = new Date('2026-01-01T00:00:00.000Z');

type Where = { ownerSub?: string; clientId?: string; direction?: string; originService?: string };

/** A write grant row, the shape every row predating the direction column has. */
const writeGrant = (ownerSub: string, clientId: string, originService: string): OriginGrant =>
  ({
    ownerSub,
    clientId,
    direction: 'write',
    originService,
    scope: null,
    grantedAt,
    disclosure: null,
    disclosureHash: null,
  }) as OriginGrant;

/** A read grant row: the second capability the same pair may hold. */
const readGrant = (
  ownerSub: string,
  clientId: string,
  originService: string,
  scope: 'own-origin' | 'all' | null,
): OriginGrant =>
  ({
    ownerSub,
    clientId,
    direction: 'read',
    originService,
    scope,
    grantedAt,
    disclosure: null,
    disclosureHash: null,
  }) as OriginGrant;

function serviceWithGrants(rows: OriginGrant[]): GrantsService {
  const matches = (row: OriginGrant, where: Where): boolean =>
    row.ownerSub === where.ownerSub &&
    row.clientId === where.clientId &&
    (where.direction === undefined || row.direction === where.direction) &&
    (where.originService === undefined || row.originService === where.originService);
  const originGrants = {
    findOne: jest.fn(async ({ where }: { where: Where }) => {
      const found = rows.find((row) => matches(row, where));
      return found ?? null;
    }),
  } as unknown as Repository<OriginGrant>;
  return new GrantsService(originGrants);
}

describe('GrantsService.hasWriteGrant', () => {
  it('answers true for the origin the owner granted to the client', async () => {
    const grants = serviceWithGrants([writeGrant(ownerA, producerA, 'meal-service')]);

    await expect(grants.hasWriteGrant(ownerA, producerA, 'meal-service')).resolves.toBe(true);
  });

  it('answers each owner its own grant when two owners grant the same client', async () => {
    const grants = serviceWithGrants([
      writeGrant(ownerA, producerA, 'meal-service'),
      writeGrant(ownerB, producerA, 'calendar-service'),
    ]);

    await expect(grants.hasWriteGrant(ownerA, producerA, 'meal-service')).resolves.toBe(true);
    await expect(grants.hasWriteGrant(ownerB, producerA, 'calendar-service')).resolves.toBe(true);
  });

  it("never answers another owner's grant for the same client", async () => {
    const grants = serviceWithGrants([writeGrant(ownerA, producerA, 'meal-service')]);

    await expect(grants.hasWriteGrant(ownerB, producerA, 'meal-service')).resolves.toBe(false);
  });

  it('answers false for a pair that holds no grant row', async () => {
    const grants = serviceWithGrants([writeGrant(ownerA, producerA, 'meal-service')]);

    await expect(grants.hasWriteGrant(ownerA, 'producer-b', 'meal-service')).resolves.toBe(false);
  });

  it('ignores a read grant: a reader may not write', async () => {
    // The same pair holding only a read row must resolve to no write permission, or the
    // focus app could create todos it was never granted the ability to create.
    const grants = serviceWithGrants([readGrant(ownerA, producerA, 'focus-service', 'all')]);

    await expect(grants.hasWriteGrant(ownerA, producerA, 'focus-service')).resolves.toBe(false);
  });

  it('answers true for both origins when one client holds two write grants', async () => {
    // The production shape since the key change: the BFF's single `app` client writes
    // for meals and for meditation, and each keeps its own row.
    const grants = serviceWithGrants([
      writeGrant(ownerA, appClient, 'meal-service'),
      writeGrant(ownerA, appClient, 'meditation-service'),
    ]);

    await expect(grants.hasWriteGrant(ownerA, appClient, 'meal-service')).resolves.toBe(true);
    await expect(grants.hasWriteGrant(ownerA, appClient, 'meditation-service')).resolves.toBe(true);
  });

  it('answers false for an origin the client was never granted', async () => {
    // Holding one write grant says nothing about another origin: naming one it was not
    // granted is a miss, never a silent fallback to the row it does hold.
    const grants = serviceWithGrants([writeGrant(ownerA, appClient, 'meal-service')]);

    await expect(grants.hasWriteGrant(ownerA, appClient, 'meditation-service')).resolves.toBe(
      false,
    );
  });
});

describe('GrantsService.findReadGrant', () => {
  it('answers the origin and scope of a read grant', async () => {
    const grants = serviceWithGrants([readGrant(ownerA, appClient, 'focus-service', 'all')]);

    await expect(grants.findReadGrant(ownerA, appClient)).resolves.toEqual({
      originService: 'focus-service',
      scope: 'all',
    });
  });

  it('returns null for a pair that holds only a write grant', async () => {
    // A writer may not read: meals holds the write direction for the same pair and
    // that says nothing about reading the owner's tasks.
    const grants = serviceWithGrants([writeGrant(ownerA, appClient, 'meal-service')]);

    await expect(grants.findReadGrant(ownerA, appClient)).resolves.toBeNull();
  });
});

describe('GrantsService — the key is (owner, client, direction, origin)', () => {
  it('keeps a write grant and a read grant side by side for one (owner, client) pair', async () => {
    // The BFF presents `app` as the client for every app, so this is exactly the
    // production shape: meals holds write, focus holds read, same owner, same client.
    const grants = serviceWithGrants([
      writeGrant(ownerA, appClient, 'meal-service'),
      readGrant(ownerA, appClient, 'focus-service', 'all'),
    ]);

    await expect(grants.hasWriteGrant(ownerA, appClient, 'meal-service')).resolves.toBe(true);
    await expect(grants.findReadGrant(ownerA, appClient)).resolves.toEqual({
      originService: 'focus-service',
      scope: 'all',
    });
  });

  it('keeps two write grants for one client, and granting the second leaves the first', async () => {
    const rows: OriginGrant[] = [writeGrant(ownerA, appClient, 'meal-service')];
    const grants = serviceWithGrants(rows);
    expect(await grants.hasWriteGrant(ownerA, appClient, 'meal-service')).toBe(true);
    // A different key, so the meals row is untouched and both are found.
    rows.push(writeGrant(ownerA, appClient, 'meditation-service'));

    await expect(grants.hasWriteGrant(ownerA, appClient, 'meal-service')).resolves.toBe(true);
    await expect(grants.hasWriteGrant(ownerA, appClient, 'meditation-service')).resolves.toBe(true);
    expect(rows).toHaveLength(2);
  });
});
