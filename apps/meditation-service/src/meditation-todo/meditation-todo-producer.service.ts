import { Injectable, Logger } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import {
  MEDITATION_TODO_DISCLOSURE,
  OutboxService,
  TODOS_COMPLETE,
  TODOS_CREATE,
  TODOS_RENAME,
  disclosureHash,
  oneLine,
  type CreateIntent,
  type RenameIntent,
  type TickIntent,
} from '@life/service-kit';
import { GoalHistoryService, resolveGoal } from '../settings/goal-history.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { MeditationTodoToggle } from './meditation-toggle.entity.js';
import { createIntent, renameIntent, tickIntent } from './todo-intents.js';

/** The caller's transaction and the owner it writes for: the two travel together below. */
interface OwnerWrite {
  ownerSub: string;
  manager: EntityManager;
}

/** One intent ready for the outbox: where it goes, and the body it carries. */
interface TodoIntent {
  destination: string;
  body: CreateIntent | TickIntent | RenameIntent;
}

/**
 * The consent row's evidence, as the settings screen renders it: the sentence stored
 * verbatim, plus the one answer its hash exists to give — is that still our wording?
 */
export interface StoredConsent {
  disclosure: string;
  disclosureHash: string;
  matchesCurrentWording: boolean;
}

/** One owner's todo state for the settings switch: whether it is on, and its evidence when it is. */
export interface MeditationTodoState {
  enabled: boolean;
  consent: StoredConsent | null;
}

/** One decide-and-enqueue step, named so its miss reads in the log. */
interface DegradedStep {
  what: string;
  ownerSub: string;
  work: () => Promise<void>;
}

/**
 * Decides which todo intents an owner is owed and writes them to the outbox
 * (`SPEC-todo-origin` §7, `docs/roadmap/research/outbox-atomicity.md` §1).
 *
 * Three triggers, all of them cheap:
 * - the one daily create, once the owner has enabled the integration;
 * - one tick for the sitting that crosses that day's goal;
 * - one rename per goal change, because the number in the task's title is the goal.
 *
 * Three rules hold everywhere below:
 * - every method takes the caller's `EntityManager`, so an intent commits with the
 *   row it accompanies and a rollback takes both away;
 * - `originId` is stable, so re-enqueueing a create is intended and harmless — the
 *   duplicate is answered by todo-service's unique index and treated as success by
 *   the delivery layer. Nothing here reads the outbox to deduplicate: that read would
 *   sit inside the caller's transaction, it would cost a query on every save, and it
 *   would make correctness depend on rows another process may already have published;
 * - a failure here is degraded, never propagated. Telling another service about a
 *   sitting is worth a missing message; it is never worth failing the user's save, so
 *   every decide-and-enqueue step is guarded and one ids-only line records the miss
 *   (no titles, no content).
 */
@Injectable()
export class MeditationTodoProducerService {
  private readonly logger = new Logger(MeditationTodoProducerService.name);

  constructor(
    private readonly outbox: OutboxService,
    private readonly goalHistory: GoalHistoryService,
    private readonly settings: SettingsService,
  ) {}

  /**
   * Enqueue the owner's one task for `day`, titled from the goal valid on that day.
   * Idempotent by `originId`, so calling it again for the same owner enqueues the
   * same intent and changes nothing downstream.
   */
  async ensureDailyTasks(ownerSub: string, day: string, manager: EntityManager): Promise<void> {
    const write: OwnerWrite = { ownerSub, manager };
    await this.degrade({
      what: 'daily task',
      ownerSub,
      work: async () => {
        if (!(await this.isEnabled(write))) return;
        await this.enqueue(write, {
          destination: TODOS_CREATE,
          body: createIntent(await this.goalMinutesOn(ownerSub, day), day),
        });
      },
    });
  }

  /**
   * Enqueue the tick for one day a sitting just crossed the goal of.
   *
   * The occurrence pin is the day the sitting was recorded on, never this process's
   * clock: a backfilled sitting ticks that past day's task and cannot walk the task
   * forward (`SPEC-todo-origin` §9.16). The minutes arrive from the caller because it
   * already resolved the goal inside its own transaction.
   */
  async tick(
    ownerSub: string,
    day: string,
    minutes: number,
    manager: EntityManager,
  ): Promise<void> {
    const write: OwnerWrite = { ownerSub, manager };
    await this.degrade({
      what: 'day tick',
      ownerSub,
      work: async () => {
        if (!(await this.isEnabled(write))) return;
        await this.enqueue(write, { destination: TODOS_COMPLETE, body: tickIntent(minutes, day) });
      },
    });
  }

  /**
   * Enqueue the rename that re-titles the owner's open task after the goal moved.
   *
   * The intent carries no day, because a rename names no occurrence. The `day` is only what the
   * goal is read for, and it is the caller's (lesson 0019).
   *
   * The destination answers 409 for a done task and writes nothing — this service cannot
   * see that row, so guessing which task is finished would either skip a live one or
   * need a read it has no grant for. `SPEC-todo-origin`'s rename refuses history, and
   * the relay treats that 409 as the intended outcome.
   */
  async refreshTitles(ownerSub: string, day: string, manager: EntityManager): Promise<void> {
    const write: OwnerWrite = { ownerSub, manager };
    await this.degrade({
      what: 'title refresh',
      ownerSub,
      work: async () => {
        if (!(await this.isEnabled(write))) return;
        const minutes = await this.goalMinutesOn(ownerSub, day);
        await this.enqueue(write, { destination: TODOS_RENAME, body: renameIntent(minutes) });
      },
    });
  }

  /**
   * Enqueue the same rename for a save that named no day: the title follows the aim the settings
   * row holds now, which is the goal that save just wrote.
   *
   * Stated as its own call rather than as a day no calendar has, because it asks a different
   * question — "what am I aiming at?" instead of "what did I aim at on that day?".
   */
  async refreshTitlesToCurrentAim(ownerSub: string, manager: EntityManager): Promise<void> {
    const write: OwnerWrite = { ownerSub, manager };
    await this.degrade({
      what: 'title refresh',
      ownerSub,
      work: async () => {
        if (!(await this.isEnabled(write))) return;
        const minutes = (await this.settings.findOne(ownerSub)).goalMinutes;
        await this.enqueue(write, { destination: TODOS_RENAME, body: renameIntent(minutes) });
      },
    });
  }

  /**
   * Record that `ownerSub` turned the integration on, with the sentence they were
   * shown (`SPEC-todo-origin` assumption 12).
   *
   * An upsert, so enabling twice refreshes one row rather than adding a second, and
   * the consent columns are rewritten with it — the sentence stored is always the one
   * the screen showed on the run that turned it on. This write is deliberately not
   * inside a `degrade` guard: a consent record that silently failed to persist would
   * leave the user enabled with no evidence of what they agreed to. The enqueues that
   * follow keep their own guard, because a failed intent costs a task and must never
   * cost the consent row.
   */
  async recordConsent(ownerSub: string, manager: EntityManager): Promise<void> {
    await manager.getRepository(MeditationTodoToggle).upsert(
      {
        ownerSub,
        enabledAt: new Date(),
        disclosure: MEDITATION_TODO_DISCLOSURE,
        disclosureHash: disclosureHash(MEDITATION_TODO_DISCLOSURE),
      },
      ['ownerSub'],
    );
  }

  /**
   * Turn the integration off: the absence of the row is the off state.
   *
   * This deletes only this service's own record. `origin_grant` in todo-service is
   * left standing on purpose — revoking a producer's origin grant is a separate,
   * deliberate act (it is what stops the producer writing, in any app), so flipping
   * this switch off stops meditation-service producing without silently withdrawing a
   * permission the user granted elsewhere.
   */
  async revoke(ownerSub: string, manager: EntityManager): Promise<void> {
    await manager.getRepository(MeditationTodoToggle).delete({ ownerSub });
  }

  /** Whether this owner turned the integration on, for the settings screen to read. */
  async isEnabledFor(ownerSub: string, manager: EntityManager): Promise<boolean> {
    return this.isEnabled({ ownerSub, manager });
  }

  /**
   * What this owner's consent row holds, for the settings screen to show.
   *
   * The sentence comes back verbatim: the screen renders what the user agreed to, never
   * a second copy of this build's wording. `matchesCurrentWording` is the one fact the
   * stored hash exists to answer — is that sentence still the one this build shows?
   */
  async stateFor(ownerSub: string, manager: EntityManager): Promise<MeditationTodoState> {
    const toggle = await this.toggleFor({ ownerSub, manager });
    if (toggle === null) return { enabled: false, consent: null };

    return {
      enabled: true,
      consent: {
        disclosure: toggle.disclosure,
        disclosureHash: toggle.disclosureHash,
        matchesCurrentWording: toggle.disclosureHash === disclosureHash(MEDITATION_TODO_DISCLOSURE),
      },
    };
  }

  /** Whether this owner turned the integration on; a revoked row is an absent one. */
  private async isEnabled(write: OwnerWrite): Promise<boolean> {
    return (await this.toggleFor(write)) !== null;
  }

  /** The owner's consent row, or `null` when they have not turned the integration on. */
  private async toggleFor(write: OwnerWrite): Promise<MeditationTodoToggle | null> {
    const toggle = await write.manager
      .getRepository(MeditationTodoToggle)
      .findOne({ where: { ownerSub: write.ownerSub } });
    return toggle;
  }

  /**
   * The goal that applies on `day`: the newest history row on or before it, and the
   * settings row's goal when no history row applies yet.
   *
   * The fallback is the same default a day is measured against, so the title can never
   * promise a number the app would not count. Both reads come through their services'
   * existing read-through caches, and both are decrypted after the hit — nothing
   * plaintext enters the cache.
   */
  private async goalMinutesOn(ownerSub: string, day: string): Promise<number> {
    const applicable = resolveGoal(await this.goalHistory.findAll(ownerSub), day);
    if (applicable !== null) return applicable;
    return (await this.settings.findOne(ownerSub)).goalMinutes;
  }

  /** One intent, in the caller's transaction. */
  private async enqueue(write: OwnerWrite, intent: TodoIntent): Promise<void> {
    await this.outbox.enqueue(write.manager, {
      ownerSub: write.ownerSub,
      destination: intent.destination,
      payload: JSON.stringify(intent.body),
    });
  }

  /**
   * Run one decide-and-enqueue step, turning a failure into a missed message and a
   * single ids-only log line. The caller's write is never affected.
   */
  private async degrade(step: DegradedStep): Promise<void> {
    try {
      await step.work();
    } catch (err) {
      this.logger.warn(`todo producer skipped ${step.what} for ${step.ownerSub}: ${oneLine(err)}`);
    }
  }
}
