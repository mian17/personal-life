import { Body, Delete, Get, Post } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import { Principal } from '../auth/principal.js';
import { OutboxOutcomesDto } from './outbox-delivery.dto.js';
import { OUTBOX_SWEEP_BATCH } from './outbox-poller.service.js';
import { OutboxService, type PendingIntent } from './outbox.service.js';

/**
 * What a producer service hands the delivery leg: withdraw this owner's switch.
 *
 * Declared as a capability, like `TodoTitleRefresher`, so the shared routes can ask for
 * the one act they perform without naming a producer class — the class belongs to the
 * service, and importing it here would pull one service's domain into every other.
 */
export interface OwnerSwitchRevoker {
  revoke(ownerSub: string, manager: EntityManager): Promise<void>;
}

/**
 * The routes every producer service serves on its switch and its outbox: the switch's
 * revoke, the pending read, and the published write the BFF's relay walks with the
 * user's token (`apps/app/lib/outbox-relay.ts`, `GET <area>/pending` +
 * `POST <area>/published`).
 *
 * They live here rather than in each service for the reason `HealthController` does:
 * one implementation of a contract several services share. A copy per service drifts —
 * these two had already become line-for-line copies whose only difference was the
 * docblock, which is exactly the fork `SPEC-todo-origin` names, and the cost is paid
 * again at every service added.
 *
 * **A base class, not a collaborator to delegate to.** Nest registers inherited
 * handlers: `@nestjs/core`'s `router/paths-explorer.js` scans
 * `metadataScanner.getAllMethodNames(instancePrototype)`, and `metadata-scanner.js`
 * walks `Reflect.getPrototypeOf` up from the concrete prototype until `Object.prototype`
 * — so a `@Controller('<area>')` subclass serves these three under its own prefix
 * without redeclaring them. Parameter decorators survive the same way:
 * `helpers/context-utils.js` reads `Reflect.getMetadata(ROUTE_ARGS_METADATA,
 * instance.constructor, methodName)`, which resolves through the constructor chain. A
 * delegate would have been three methods that only forward.
 *
 * What differs by service is supplied by the subclass: its producer, the outbox it
 * reads, and the connection those writes run on. Nothing here knows about meals,
 * meditation, or any other domain.
 */
export abstract class OutboxDeliveryController {
  /** This service's switch. The routes only ever revoke it. */
  protected abstract readonly producer: OwnerSwitchRevoker;

  /** The queue this service owes its intents to. */
  protected abstract readonly outbox: OutboxService;

  /** The connection the revoke's delete runs through, outside any transaction. */
  protected abstract readonly dataSource: DataSource;

  /** `DELETE <area>` — the explicit revoke spelling of `{enabled: false}`. */
  @Delete()
  async revoke(@Principal() principal: Principal): Promise<{ enabled: false }> {
    await this.producer.revoke(principal.sub, this.dataSource.manager);
    return { enabled: false };
  }

  /**
   * `GET <area>/pending` — the intents this owner still owes, oldest first, at most
   * `OUTBOX_SWEEP_BATCH` of them.
   *
   * This is the delivery leg's read. The BFF drains it with the user's own token, which
   * is the only credential a grant names (`origin_grant` is keyed
   * `(ownerSub, clientId)` and that token's `client_id` is `app`), so no service ever
   * needs to hold a user credential to deliver.
   *
   * `payload` is the exact JSON body todo-service accepts, unreshaped — the deliverer
   * forwards it as it stands. Owner-scoped from `@Principal()`, never a parameter, so
   * one owner's queue can never be read by another.
   *
   * Declared before the parameterless `GET <area>`? Nest matches by path segment, not
   * declaration order, and a producer controller has no `:id` route at all — so
   * `pending` and `published` can never be mistaken for an id here.
   */
  @Get('pending')
  async pending(@Principal() principal: Principal): Promise<{ intents: PendingIntent[] }> {
    return { intents: await this.outbox.pendingFor(principal.sub, OUTBOX_SWEEP_BATCH) };
  }

  /**
   * `POST <area>/published` — record what became of a batch of intents.
   *
   * One call per batch, carrying both outcomes: a published row closes
   * (`publishedAt = now`, `lastError = null`), a failed one stays pending with its
   * reason on `lastError` and its `attempts` counter bumped. `attempts` is a diagnostic
   * counter, never a retry limit — the poller and the BFF both retry indefinitely by
   * design, and a case that must stop retrying is closed by publishing it with a reason
   * (a todo-service 403, say).
   *
   * Every write is owner-scoped, so an id belonging to someone else is silently ignored
   * rather than reported: whether that row exists is not this caller's business.
   * Nothing but these three fields is writable through this route.
   */
  @Post('published')
  async recordOutcomes(
    @Principal() principal: Principal,
    @Body() dto: OutboxOutcomesDto,
  ): Promise<{ updated: number }> {
    return { updated: await this.outbox.recordOutcomes(principal.sub, dto.records) };
  }
}
