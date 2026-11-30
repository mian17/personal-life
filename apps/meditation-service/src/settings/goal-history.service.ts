import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, type EntityManager } from 'typeorm';
import { ENC_PREFIX, decryptField, encryptField } from '@life/crypto';
import {
  KeysService,
  TODOS_RENAME_PRODUCER,
  oneLine,
  type TodoTitleRefresher,
} from '@life/service-kit';
import { MEDITATION_CACHE, type MeditationCache } from '../cache/meditation-cache.js';
import { DATE_ONLY } from './goal-history.dto.js';
import { GoalHistory } from './goal-history.entity.js';

/**
 * Field AAD for one day's goal envelope, byte-exact and uniform: the identical string is
 * rebuilt at encrypt and decrypt, and both the owner's `sub` and the day are in it, so one
 * owner's envelope cannot be replayed as another's — nor one day's as another day's.
 */
function goalAad(ownerSub: string, validFrom: string): string {
  return `life.v1|${ownerSub}|meditation|goal|${validFrom}`;
}

/** A goal row as the routes serve it: the day it took effect on, and the minutes it aimed for. */
export interface GoalRow {
  validFrom: string;
  minutes: number;
}

/** A goal row as stored — the shape the cache holds, ciphertext and all. */
interface CachedGoalRow {
  ownerSub: string;
  validFrom: string;
  content: string;
}

/** The sealed part of a goal row: the minutes, wrapped so no number is ever a column value. */
interface GoalContent {
  minutes: number;
}

function sealGoal(dek: Buffer, ownerSub: string, day: string, minutes: number): string {
  const content: GoalContent = { minutes };
  return encryptField(dek, JSON.stringify(content), goalAad(ownerSub, day));
}

/** A list is usable from the cache only when every row carries the envelope; one plaintext row is a miss. */
function areCiphertextGoalRows(rows: CachedGoalRow[]): boolean {
  return rows.every((row) => row.content.startsWith(ENC_PREFIX));
}

function decodeGoal(dek: Buffer, row: CachedGoalRow): GoalRow {
  if (!row.content.startsWith(ENC_PREFIX)) throw new Error('goal entry is not ciphertext');
  const plaintext = decryptField(dek, row.content, goalAad(row.ownerSub, row.validFrom));
  return { validFrom: row.validFrom, minutes: (JSON.parse(plaintext) as GoalContent).minutes };
}

/**
 * The locked day→goal rule (`SPEC-meditation-app` §1, copied from `focus-service` §1): for a
 * day, the goal is the minutes of the newest row that took effect on or before it. A day
 * preceding every row has no goal at all — `null`, never a fallback value.
 *
 * Rows arrive oldest first (`GET /settings/goals` and the loader both order by `validFrom`),
 * so the scan keeps the last row that applies. Text days compare lexically, which
 * `YYYY-MM-DD` makes exactly calendar order.
 */
export function resolveGoal(rows: GoalRow[], day: string): number | null {
  let applicable: number | null = null;
  for (const row of rows) {
    if (row.validFrom <= day) applicable = row.minutes;
  }
  return applicable;
}

/**
 * What a goal write needs from this service's producer: the shared title refresh, and the one
 * case the shared shape cannot name — a save that named no day at all.
 *
 * Extending rather than widening `TodoTitleRefresher` keeps the shared contract every producer
 * answers (meals has no history, so a day always exists for it), while stating the second
 * question where it is actually asked: "re-title from the aim in force now", not "a day before
 * every dated goal", which was a date pretending to be an absence.
 */
interface MeditationTitleRefresher extends TodoTitleRefresher {
  /** Re-title the owner's open task from the aim the settings row holds right now. */
  refreshTitlesToCurrentAim(ownerSub: string, manager: EntityManager): Promise<void>;
}

/**
 * The client's own day, or a 400. The service never reads its own clock for "today", so a
 * missing or impossible day is refused rather than defaulted. A shape-valid day that is not a
 * real calendar day (`2026-02-31`) is impossible too: the round trip through UTC shows it did
 * not survive.
 */
export function requireDay(date: string | undefined): string {
  if (date === undefined) throw new BadRequestException('date is required (YYYY-MM-DD)');
  if (!DATE_ONLY.test(date)) throw new BadRequestException('date must be YYYY-MM-DD');

  const asUtc = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(asUtc.getTime()) || asUtc.toISOString().slice(0, 10) !== date) {
    throw new BadRequestException('date must be a real calendar day');
  }
  return date;
}

/**
 * The owner's daily-goal history (`SPEC-meditation-app` §1): one row per day a goal was set,
 * so a past day keeps the goal that applied then instead of being re-measured against today's.
 *
 * Reads go `cache → database`: the loader inside `getThrough` is the only place that touches the
 * repository, and it reads the ciphertext rows as persisted, under the one per-owner `goals` key
 * — the whole list, because it is tiny and carries no fetch parameters. Writes go
 * `database → generation bump`, and decryption happens after the hit, never inside the cache.
 */
@Injectable()
export class GoalHistoryService {
  private readonly logger = new Logger(GoalHistoryService.name);

  constructor(
    @InjectRepository(GoalHistory) private readonly goals: Repository<GoalHistory>,
    @Inject(MEDITATION_CACHE) private readonly cache: MeditationCache,
    private readonly keys: KeysService,
    /**
     * The todo producer a goal change reports itself to, reached by token rather than by
     * class: the producer injects this service, so importing its class here would be a module
     * cycle `emitDecoratorMetadata` turns into a boot-time reference error. `forwardRef` around
     * the token closes the DI edge the token itself makes.
     *
     * Optional only so a hand-built service in a unit suite still constructs; the shipped graph
     * always provides it. `@Optional()` keeps an absent token from failing boot, and
     * `retitleOpenTask` then warns by token name — so the gap is visible in the log and the
     * owner's goal write still succeeds.
     */
    @Optional()
    @Inject(forwardRef(() => TODOS_RENAME_PRODUCER))
    private readonly titleRefresher?: MeditationTitleRefresher,
  ) {}

  /**
   * Upsert the goal for exactly `day`; every other day's row is left untouched, so a past day
   * keeps what it resolved to. The unique `(ownerSub, validFrom)` index turns this into "replace
   * that day's row, touch no other", in one statement — no read-then-write race.
   */
  async setGoal(ownerSub: string, date: string | undefined, minutes: number): Promise<GoalRow> {
    const validFrom = requireDay(date);
    const dek = await this.keys.getOrCreateDek(ownerSub);

    await this.goals.upsert(
      { ownerSub, validFrom, content: sealGoal(dek, ownerSub, validFrom, minutes) },
      ['ownerSub', 'validFrom'],
    );

    // Bump AFTER the write: a read landing during it must not repopulate the new generation
    // with pre-write rows, and a thrown write never bumps.
    await this.cache.bumpGeneration(ownerSub);
    await this.retitleOpenTask(ownerSub, validFrom);
    return { validFrom, minutes };
  }

  /**
   * Re-title the owner's open task from the goal valid on `day` — the dated goal write's case.
   *
   * The day is only what the goal is read for; the intent itself carries none, because a rename
   * names no occurrence.
   */
  async retitleOpenTask(ownerSub: string, day: string): Promise<void> {
    await this.retitle(ownerSub, (refresher) =>
      refresher.refreshTitles(ownerSub, day, this.goals.manager),
    );
  }

  /**
   * Re-title the owner's open task from the aim in force now — the undated settings save's case.
   *
   * That save names no day, so there is no history row to resolve a goal from; the title follows
   * the settings row the save just wrote, which is the same number the app counts a day against.
   */
  async retitleOpenTaskToCurrentAim(ownerSub: string): Promise<void> {
    await this.retitle(ownerSub, (refresher) =>
      refresher.refreshTitlesToCurrentAim(ownerSub, this.goals.manager),
    );
  }

  /**
   * Run one title refresh, degraded.
   *
   * A title is never worth a failed settings save, so both ways this can miss — no producer
   * wired, or a producer that throws before its own guard runs — come out as one ids-only line
   * and nothing else.
   */
  private async retitle(
    ownerSub: string,
    work: (refresher: MeditationTitleRefresher) => Promise<void>,
  ): Promise<void> {
    const refresher = this.titleRefresher;
    if (refresher === undefined) {
      this.logger.warn(
        `todo title refresh skipped for ${ownerSub}: TODOS_RENAME_PRODUCER is not provided`,
      );
      return;
    }
    try {
      await work(refresher);
    } catch (err) {
      this.logger.warn(`todo title refresh failed for ${ownerSub}: ${oneLine(err)}`);
    }
  }

  /** The owner's whole history, oldest first, decrypted after the cache — never inside its loader. */
  async findAll(ownerSub: string): Promise<GoalRow[]> {
    const rows = await this.cache.getThrough(ownerSub, 'goals', () => this.loadAll(ownerSub), {
      cacheable: areCiphertextGoalRows,
    });
    if (rows.length === 0) return [];

    const dek = await this.keys.getDekForRead(ownerSub);
    return rows.map((row) => decodeGoal(dek, row));
  }

  /** The rows as stored, owner-scoped; lives inside the cache's loader and nowhere else. */
  private async loadAll(ownerSub: string): Promise<CachedGoalRow[]> {
    const rows = await this.goals.find({
      where: { ownerSub },
      order: { validFrom: 'ASC' },
    });
    return rows.map((row) => ({
      ownerSub,
      validFrom: row.validFrom,
      content: row.content,
    }));
  }
}
