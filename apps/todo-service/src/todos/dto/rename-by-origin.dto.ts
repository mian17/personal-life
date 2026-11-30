import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { TODO_TITLE_MAX } from '@life/shared';
import { SELF_SERVICE_ORIGINS, type SelfServiceOrigin } from './grant-own-origin.dto.js';

/**
 * `POST /api/todos/origin/:originId/rename` body — the origin the rename acts for,
 * and the title a producer wants an open todo to carry (`SPEC-todo-origin` §9.15
 * follow-up).
 *
 * A rename has no day and no occurrence: unlike the tick, it touches one row and
 * nothing about when it is due. The title is required rather than optional — a
 * rename with no title is a request that does nothing, which the caller can only
 * be making by mistake — and it carries the same `TODO_TITLE_MAX` bound as every
 * other title on this surface, so the rule lives in one constant.
 *
 * `originService` is required for the same reason the tick's is: one client may hold
 * a write grant per origin, so the row to rename is only identifiable once the
 * request says which origin it acts for. Naming an origin the caller was not granted
 * is a 403, checked against the grant table.
 */
export class RenameByOriginDto {
  /** The origin this rename acts for; one of `SELF_SERVICE_ORIGINS`. */
  @IsString()
  @IsIn(SELF_SERVICE_ORIGINS, {
    message: `originService must be one of: ${SELF_SERVICE_ORIGINS.join(', ')}`,
  })
  originService: SelfServiceOrigin;

  @IsString()
  @IsNotEmpty()
  @MaxLength(TODO_TITLE_MAX)
  title: string;
}
