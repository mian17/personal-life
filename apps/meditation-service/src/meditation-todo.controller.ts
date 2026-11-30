import {
  BadGatewayException,
  ServiceUnavailableException,
  Body,
  Controller,
  Get,
  Headers,
  Logger,
  Post,
  Query,
} from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  ORIGIN_GRANT_PATH,
  OutboxDeliveryController,
  OutboxService,
  Principal,
} from '@life/service-kit';
import { MeditationTodoProducerService } from './meditation-todo/meditation-todo-producer.service.js';
import type { MeditationTodoState } from './meditation-todo/meditation-todo-producer.service.js';
import { MEDITATION_ORIGIN_SERVICE } from './meditation-todo/todo-intents.js';
import { requireDay } from './settings/goal-history.service.js';

/** Env var holding the todo-service base URL the origin grant is asked of. */
const TODOS_API_URL = 'MEDITATION_TODOS_API_URL';

/**
 * Body of `POST /api/meditation-todo` (`SPEC-todo-origin` assumption 12).
 *
 * One field: the state the user asked for. `ownerSub` is absent — it comes from
 * `@Principal()` only — and the day is a required query rather than a body field, so
 * it reads the same way as `GET /api/target?date=`.
 */
export class MeditationTodoStateDto {
  /** `true` turns the integration on, `false` revokes it — the same outcome as DELETE. */
  @IsBoolean()
  enabled: boolean;
}

/**
 * The meditation settings switch (`SPEC-todo-origin` assumption 12,
 * `SPEC-meditation-todos` §8.1).
 *
 * Turning the integration on is one act in two writes, in this order: this service grants
 * itself the origin in todo-service — the only place a producer's write is authorized —
 * and only then, in **one transaction**, records that the user agreed (its own toggle row,
 * with the sentence verbatim) and seeds the day's task. The grant goes first because a
 * refusal is the one failure the user has to hear about: doing it last would leave a
 * consent row saying the integration is on for something that can never produce. After the
 * grant, a failure leaves an unused permission and nothing else — never a half-on switch.
 *
 * The switch's effect is therefore visible on the todos screen in the same request rather
 * than on a later sweep.
 *
 * **POST is idempotent set-state.** `{enabled: true}` on an owner already enabled
 * refreshes the consent row and re-enqueues the day's create, which is harmless: the
 * producer's id is stable, so todo-service answers the duplicate 409 as a no-op.
 * `{enabled: false}` revokes, which is exactly what `DELETE` does — DELETE is the
 * explicit revoke spelling for a caller with no body to send, not a different outcome.
 * Neither withdraws the origin grant: that permission was granted elsewhere and
 * revoking it is its own deliberate act.
 *
 * `date` is a **required query**, never this service's clock: the day a task is owed
 * for is the client's (lesson 0019). A missing or malformed day is a 400 rather than a
 * guess, because a guess enqueues a task for a day the user is not on.
 *
 * The switch's delivery leg — `DELETE`, `GET pending`, `POST published` — is
 * inherited from `OutboxDeliveryController`: those three serve the same contract in
 * every producer service, so what this class adds is only what is meditation's.
 */
@Controller('api/meditation-todo')
export class MeditationTodoController extends OutboxDeliveryController {
  private readonly logger = new Logger(MeditationTodoController.name);

  constructor(
    protected readonly producer: MeditationTodoProducerService,
    protected readonly outbox: OutboxService,
    @InjectDataSource() protected readonly dataSource: DataSource,
  ) {
    super();
  }

  /**
   * `GET /api/meditation-todo` — this owner's state: whether the integration is on, and
   * the consent row's evidence when it is.
   *
   * The sentence travels rather than being re-composed by the screen, because the point
   * of storing it verbatim is that the screen shows what the user agreed to. `enabled`
   * alone would leave the settings row unable to say anything the service actually holds.
   */
  @Get()
  async get(@Principal() principal: Principal): Promise<MeditationTodoState> {
    const state = await this.producer.stateFor(principal.sub, this.dataSource.manager);
    return state;
  }

  /**
   * `POST /api/meditation-todo?date=` — set this owner's state.
   *
   * The grant is written before anything of this service's own: the other order would owe
   * the destination a create it is about to refuse, which the delivery layer reads as a
   * retryable failure and would retry indefinitely — and worse, it would leave a consent
   * row reporting an integration that cannot work. Granting first makes a refusal a 502
   * that changed nothing here at all; a refusal of any later step leaves one unused
   * permission and no claim of an integration.
   */
  @Post()
  async set(
    @Principal() principal: Principal,
    @Body() dto: MeditationTodoStateDto,
    @Query('date') date: string | undefined,
    @Headers('authorization') authorization: string | undefined,
  ): Promise<{ enabled: boolean }> {
    const day = requireDay(date);
    if (!dto.enabled) {
      await this.producer.revoke(principal.sub, this.dataSource.manager);
      return { enabled: false };
    }
    await this.grantOwnOrigin(authorization);
    await this.enableForTheDay(principal.sub, day);
    return { enabled: true };
  }

  /**
   * Record the consent and seed the day's task as one write.
   *
   * One transaction, both rows or neither: the switch reports `enabled: true` off the
   * consent row, so a consent row that outlived a failed seed would be the silent half-on
   * this route exists to prevent. Both enqueues run on the transaction's own manager, so
   * the toggle and the intent commit together.
   */
  private async enableForTheDay(ownerSub: string, day: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await this.producer.recordConsent(ownerSub, manager);
      await this.producer.ensureDailyTasks(ownerSub, day, manager);
    });
  }

  /**
   * Ask todo-service for this service's origin on the caller's behalf, forwarding the
   * caller's own bearer token rather than minting a service credential.
   *
   * The grant is keyed to the client that token names — `app` for the BFF — and that is
   * the correct grantee, because the BFF is what holds that token when intents are
   * later delivered. A token with no `client_id` is refused by todo-service (403).
   *
   * A refusal here is **not** degraded: the user asked for the integration and it
   * cannot work without the grant, so the failure surfaces (502) instead of leaving a
   * switch that reports on and produces nothing.
   */
  private async grantOwnOrigin(authorization: string | undefined): Promise<void> {
    const response = await fetch(`${this.todosBaseUrl()}${ORIGIN_GRANT_PATH}`, {
      method: 'POST',
      headers: {
        ...(authorization === undefined ? {} : { authorization }),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ originService: MEDITATION_ORIGIN_SERVICE }),
    });
    if (!response.ok) {
      this.logger.warn(`origin grant refused: ${response.status}`);
      throw new BadGatewayException(`todo-service refused the origin grant: ${response.status}`);
    }
  }

  /**
   * The todo-service base URL this service calls.
   *
   * There is no fallback port: a guessed one dials a closed door, and the first use
   * then half-succeeds — a consent row with no grant and no task. An unset variable is
   * a 503 that names it.
   */
  private todosBaseUrl(): string {
    const configured = (process.env[TODOS_API_URL] ?? '').trim();
    if (configured === '') {
      throw new ServiceUnavailableException(
        `${TODOS_API_URL} is unset: this service cannot reach todo-service`,
      );
    }
    return configured;
  }
}
