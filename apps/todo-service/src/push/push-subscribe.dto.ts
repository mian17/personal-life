import { Type } from 'class-transformer';
import {
  IsDefined,
  IsNotEmpty,
  IsString,
  registerDecorator,
  ValidateNested,
  type ValidationArguments,
} from 'class-validator';
import { checkPushEndpoint } from './push-endpoint-policy.js';

/** The nested `keys` of a `PushSubscribeInput` endpoint. */
export class PushSubscribeKeysDto {
  @IsString()
  @IsNotEmpty()
  p256dh: string;

  @IsString()
  @IsNotEmpty()
  auth: string;
}

/**
 * Wire form of the shared `PushSubscribeInput`. A decorated class is required:
 * the global `ValidationPipe({ whitelist, transform, forbidNonWhitelisted })`
 * cannot validate an erased TypeScript interface, so an interface-typed body
 * would accept arbitrary payloads.
 */
export class PushSubscribeDto {
  /** The browser's push endpoint, judged by {@link IsPushEndpoint}. */
  @IsString()
  @IsNotEmpty()
  @IsPushEndpoint()
  endpoint: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => PushSubscribeKeysDto)
  keys: PushSubscribeKeysDto;
}

/**
 * `DELETE /api/push/subscribe` body: the endpoint to remove.
 *
 * Deliberately outside the push-endpoint policy: removing a subscription is not
 * delivery to it, and a row stored before the policy existed must stay removable
 * by the owner who stored it.
 */
export class PushUnsubscribeDto {
  @IsString()
  @IsNotEmpty()
  endpoint: string;
}

/**
 * `@IsPushEndpoint()`: the DTO half of the push-endpoint policy. The rejection
 * message carries the policy's own reason, so a refused subscription says which
 * rule it broke (`must use https, not http://`) rather than a generic
 * "invalid URL" the client cannot act on.
 */
export function IsPushEndpoint(): PropertyDecorator {
  return (target, propertyName) =>
    registerDecorator({
      name: 'isPushEndpoint',
      target: target.constructor,
      propertyName: String(propertyName),
      options: { message: refusalMessage },
      validator: { validate: isDeliverablePushEndpoint },
    });
}

/** The validator half: `allowed` is the policy's answer, the reason is not needed. */
function isDeliverablePushEndpoint(endpoint: unknown): boolean {
  return checkPushEndpoint(endpoint).allowed;
}

/** The message half: class-validator only asks for this once the endpoint was refused. */
function refusalMessage(args: ValidationArguments): string {
  const verdict = checkPushEndpoint(args.value);
  return verdict.allowed
    ? 'endpoint is not a deliverable push endpoint'
    : `endpoint ${verdict.reason}`;
}
