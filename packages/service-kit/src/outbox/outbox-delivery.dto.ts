import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { OUTBOX_SWEEP_BATCH } from './outbox-poller.service.js';

/**
 * Body of `POST <area>/published` — what became of the intents the caller was handed
 * by `GET <area>/pending`.
 *
 * One body carries both outcomes on purpose: a batch whose rows partly succeeded takes
 * one round trip, and a row that failed learns *why* in the same write that leaves it
 * pending. A publish-only route would leave a stuck row with no reason to diagnose it
 * by — the silent-failure shape this codebase refuses.
 *
 * The cap is the pending read's own batch constant, so no caller can be asked to report
 * on more rows than one read can have handed it. It lives here rather than in each
 * producer because the BFF's relay keys on one shape
 * (`apps/app/lib/outbox-relay.ts`): a service-local copy could drift in its bounds while
 * every test of that service still passed.
 */
export class OutboxOutcomesDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(OUTBOX_SWEEP_BATCH)
  @ValidateNested({ each: true })
  @Type(() => OutboxOutcomeDto)
  records: OutboxOutcomeDto[];
}

/**
 * One row's outcome. `id` is this service's delivery id, never a todo id.
 *
 * `published: false` means the caller attempted delivery and it did not take: the row
 * stays pending with `lastError` as the reason. A reason longer than the column's bound
 * is flattened and cut to it by the writer (`oneLine`), never refused: a caller
 * reporting a noisy upstream error must still be able to close its batch.
 */
export class OutboxOutcomeDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsBoolean()
  published: boolean;

  @IsOptional()
  @IsString()
  lastError?: string;
}
