import 'reflect-metadata';
import { jest } from '@jest/globals';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import webpush from 'web-push';
import { checkPushEndpoint, PUSH_HOST_ALLOWLIST } from '../src/push/push-endpoint-policy.js';
import { PushSubscribeDto } from '../src/push/push-subscribe.dto.js';
import type { PushSubscription } from '../src/push/push-subscription.entity.js';
import type { PushService } from '../src/push/push.service.js';
import {
  type ReminderPayload,
  VAPID_PRIVATE_KEY_ENV,
  VAPID_PUBLIC_KEY_ENV,
  WebPushSender,
} from '../src/reminders/push-sender.js';

/**
 * F-07 — the blind SSRF behind `POST /api/push/subscribe`. The endpoint is a
 * string the client chooses and the reminder sweep later POSTs to from inside
 * the service's network position, so an unchecked endpoint turns the sweep into
 * a probe of the internal network. Two controls are asserted here: the policy
 * itself, and each of its two call sites (the DTO that stores an endpoint, and
 * the sender that delivers to one).
 */

/** An endpoint an attacker would submit, with the reason it must be refused. */
const REFUSED_ENDPOINTS: ReadonlyArray<{ endpoint: string; why: string }> = [
  { endpoint: 'http://169.254.169.254/latest', why: 'the metadata service over plain http' },
  { endpoint: 'https://169.254.169.254/latest', why: 'the metadata service over https' },
  { endpoint: 'https://127.0.0.1/x', why: 'loopback, which @IsUrl() accepts' },
  { endpoint: 'https://evil.example/x', why: 'a host no push service owns' },
  { endpoint: 'https://fcm.googleapis.com.evil.example/x', why: 'a vendor host used as a prefix' },
  {
    endpoint: 'https://evilnotify.windows.com/w/?token=1',
    why: 'no label boundary before the domain',
  },
  { endpoint: '/api/push/subscribe', why: 'a relative path, not a URL' },
];

/** Real endpoints, one per vendor, spelled the way each vendor emits them. */
const DELIVERABLE_ENDPOINTS = [
  'https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bH-3n',
  'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABm',
  'https://wns2-sg2p.notify.windows.com/w/?token=AwYAAAB',
  'https://web.push.apple.com/QGx4d3J',
];

describe('the push-endpoint policy', () => {
  it.each(REFUSED_ENDPOINTS)('refuses $endpoint ($why)', ({ endpoint }) => {
    expect(checkPushEndpoint(endpoint)).toEqual({ allowed: false, reason: expect.any(String) });
  });

  it.each(DELIVERABLE_ENDPOINTS)('accepts %s', (endpoint) => {
    expect(checkPushEndpoint(endpoint)).toEqual({ allowed: true });
  });

  it('names exactly the four vendors that terminate Web Push', () => {
    expect([...PUSH_HOST_ALLOWLIST]).toEqual([
      'fcm.googleapis.com',
      '*.push.services.mozilla.com',
      '*.notify.windows.com',
      '*.push.apple.com',
    ]);
  });

  it('refuses plain http before it even looks at the host', () => {
    expect(refusalReasonFor('http://169.254.169.254/latest')).toContain(
      'must use https, not http://',
    );
  });

  it('names the refused host and every host it would have accepted', () => {
    const reason = refusalReasonFor('https://evil.example/x');

    expect(reason).toContain('evil.example');
    for (const allowlisted of PUSH_HOST_ALLOWLIST) expect(reason).toContain(allowlisted);
  });
});

describe('PushSubscribeDto', () => {
  it.each(REFUSED_ENDPOINTS)(
    'refuses $endpoint before it can be stored ($why)',
    async ({ endpoint }) => {
      const messages = await endpointMessagesFor(endpoint);

      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain('endpoint ');
    },
  );

  it('accepts the endpoint a browser actually subscribed with', async () => {
    await expect(endpointMessagesFor(DELIVERABLE_ENDPOINTS[0])).resolves.toEqual([]);
  });

  it('explains which rule broke, in the 400 the client receives', async () => {
    await expect(endpointMessagesFor('http://169.254.169.254/latest')).resolves.toEqual([
      expect.stringContaining('must use https, not http://'),
    ]);
  });
});

describe('WebPushSender', () => {
  const environment = { ...process.env };

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...environment };
  });

  it('never POSTs to a stored endpoint the policy refuses', async () => {
    const sendNotification = jest.spyOn(webpush, 'sendNotification');
    const endpoint = 'http://169.254.169.254/latest';
    const sender = configuredSender(storing([subscriptionFor(endpoint)]));

    const result = await sender.send('sub-1', endpoint, REMINDER_PAYLOAD);

    expect(sendNotification).not.toHaveBeenCalled();
    expect(result).toEqual({ endpoint, statusCode: 404 });
  });

  it('still POSTs an allowlisted endpoint, with the stored keys', async () => {
    const sendNotification = jest
      .spyOn(webpush, 'sendNotification')
      .mockResolvedValue({ statusCode: 201, body: 'Created', headers: {} });
    const endpoint = DELIVERABLE_ENDPOINTS[0];
    const sender = configuredSender(storing([subscriptionFor(endpoint)]));

    const result = await sender.send('sub-1', endpoint, REMINDER_PAYLOAD);

    expect(result).toEqual({ endpoint, statusCode: 201 });
    expect(sendNotification).toHaveBeenCalledWith(
      { endpoint, keys: { p256dh: 'client-public-key', auth: 'client-auth-secret' } },
      JSON.stringify(REMINDER_PAYLOAD),
    );
  });
});

/** The notification the sweep builds; the title is the only content. */
const REMINDER_PAYLOAD: ReminderPayload = {
  title: 'Buy milk',
  body: 'Todo reminder',
  url: '/todos/1/edit',
};

/** The reason `endpoint` was refused, failing the test when it was not refused. */
function refusalReasonFor(endpoint: string): string {
  const verdict = checkPushEndpoint(endpoint);
  if (verdict.allowed) throw new Error(`${endpoint} was allowed by the policy`);
  return verdict.reason;
}

/** The DTO's validation messages for a subscribe body naming `endpoint`. */
async function endpointMessagesFor(endpoint: string): Promise<string[]> {
  const body = plainToInstance(PushSubscribeDto, {
    endpoint,
    keys: { p256dh: 'client-public-key', auth: 'client-auth-secret' },
  });
  const errors = await validate(body);
  return errors.flatMap((error) => Object.values(error.constraints ?? {}));
}

/** A sender with VAPID keys set, so a refusal can never be mistaken for "unconfigured". */
function configuredSender(push: PushService): WebPushSender {
  const keys = webpush.generateVAPIDKeys();
  process.env[VAPID_PUBLIC_KEY_ENV] = keys.publicKey;
  process.env[VAPID_PRIVATE_KEY_ENV] = keys.privateKey;
  return new WebPushSender(push);
}

/** A `PushService` whose only stored subscriptions are `stored`. */
function storing(stored: PushSubscription[]): PushService {
  return { listFor: async () => stored } as unknown as PushService;
}

/** A stored row as `PushService.listFor` returns it. */
function subscriptionFor(endpoint: string): PushSubscription {
  return {
    id: '6f1a7c1e-0f6f-4f4f-9a1e-1f1b2c3d4e5f',
    ownerSub: 'sub-1',
    endpoint,
    p256dh: 'client-public-key',
    auth: 'client-auth-secret',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}
