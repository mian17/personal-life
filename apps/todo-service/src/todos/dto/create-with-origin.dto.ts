import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { CreateTodoDto } from './create-todo.dto.js';
import { SELF_SERVICE_ORIGINS, type SelfServiceOrigin } from './grant-own-origin.dto.js';

/** The producer's own id for a todo it creates — opaque to this service. */
export const ORIGIN_ID_MAX = 128;

/**
 * `POST /api/todos/origin` — a `CreateTodoDto` plus the origin values a request may
 * supply (`SPEC-todo-origin` §7). `ownerSub` comes from the token's `sub`, so it has
 * no field here.
 *
 * `originService` **is** a field, and naming one the caller was not granted is a 403:
 * one client may hold a write grant per origin (meals and meditation side by side), so
 * the request has to say which origin it acts for. The closed allowlist refuses a name
 * outside it with a 400 before anything is read, and the service checks the name
 * against the grant table before writing — the value is named, never trusted.
 */
export class CreateWithOriginDto extends CreateTodoDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(ORIGIN_ID_MAX)
  originId: string;

  /** The origin this write acts for; one of `SELF_SERVICE_ORIGINS`. */
  @IsString()
  @IsIn(SELF_SERVICE_ORIGINS, {
    message: `originService must be one of: ${SELF_SERVICE_ORIGINS.join(', ')}`,
  })
  originService: SelfServiceOrigin;
}
