import { IsIn, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { TODO_TITLE_MAX } from '@life/shared';
import { ISO_DUE } from '../due-time.js';
import { SELF_SERVICE_ORIGINS, type SelfServiceOrigin } from './grant-own-origin.dto.js';

/**
 * `POST /api/todos/origin/:originId/complete` body — the origin the tick acts for,
 * plus an optional refresh of the title, so a producer can carry a changed target
 * (a calorie goal, say) on the tick instead of leaving the user a stale number
 * (`SPEC-todo-origin` §9.15). Omitting the title leaves the stored title untouched.
 *
 * `originService` is required because a tick must name what it ticks: one client may
 * hold a write grant per origin, so "the" granted origin is ambiguous. Naming one the
 * caller was not granted is a 403; the service checks the name against the grant table.
 */
export class CompleteByOriginDto {
  /** The origin this tick acts for; one of `SELF_SERVICE_ORIGINS`. */
  @IsString()
  @IsIn(SELF_SERVICE_ORIGINS, {
    message: `originService must be one of: ${SELF_SERVICE_ORIGINS.join(', ')}`,
  })
  originService: SelfServiceOrigin;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(TODO_TITLE_MAX)
  title?: string;

  /**
   * The occurrence this tick means, in the same shape a due date is written
   * (`ISO_DUE`). A producer should always send it: a redelivery from an outbox
   * after a crash then names the occurrence it already logged, which is a true
   * no-op (`SPEC-todo-origin` §9.16). Omitting it keeps the app's own unpinned
   * behaviour — tick whatever is currently due, so a repeat call advances again.
   */
  @IsOptional()
  @IsString()
  @Matches(ISO_DUE)
  occurrence?: string;
}
