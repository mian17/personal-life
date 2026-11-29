import { jest } from '@jest/globals';
import 'reflect-metadata';
import { Controller, Get, HttpException, Module, type ExecutionContext } from '@nestjs/common';
import request from 'supertest';
import {
  createServiceApplication,
  RateLimitGuard,
  rateLimitKey,
  sanitizeCallerId,
  TOO_MANY_REQUESTS_MESSAGE,
  type RateLimitClient,
  type RateLimitOptions,
} from '../src/index.js';

@Controller()
class ProbeController {
  @Get('probe')
  answer(): { served: boolean } {
    return { served: true };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

const LIMITS: RateLimitOptions = {
  service: 'note-service',
  scope: 'http',
  windowMs: 60_000,
  max: 2,
};

interface FakeRedis extends RateLimitClient {
  keys: string[];
  expiries: Array<[string, number]>;
}

/** A client that counts exactly as Redis would, and remembers what it was asked. */
function fakeRedis(): FakeRedis {
  const counts = new Map<string, number>();
  const keys: string[] = [];
  const expiries: Array<[string, number]> = [];
  return {
    keys,
    expiries,
    async incr(key) {
      keys.push(key);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return count;
    },
    async pExpire(key, milliseconds) {
      expiries.push([key, milliseconds]);
      return 1;
    },
  };
}

/** The slice of `ExecutionContext` the guard reads. */
function contextFor(request_: Record<string, unknown>): ExecutionContext {
  return {
    getHandler: () => () => undefined,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => request_ }),
  } as unknown as ExecutionContext;
}

function guardFor(options: Partial<RateLimitOptions> = {}): RateLimitGuard {
  return new RateLimitGuard({ ...LIMITS, ...options });
}

/** Whether the guard lets this request through, without caring how it refuses. */
async function allows(guard: RateLimitGuard, caller: Record<string, unknown>): Promise<boolean> {
  try {
    return await guard.canActivate(contextFor(caller));
  } catch (error) {
    if (error instanceof HttpException) return false;
    throw error;
  }
}

const CALLER = { principal: { sub: 'user-1' }, ip: '10.0.0.9' };

describe('RateLimitGuard counting', () => {
  it('allows `max` requests and refuses the one after', async () => {
    const guard = guardFor({ client: fakeRedis() });

    expect(await allows(guard, CALLER)).toBe(true);
    expect(await allows(guard, CALLER)).toBe(true);
    expect(await allows(guard, CALLER)).toBe(false);
  });

  it('reads the count the counter answered, so a counter that never rose would allow everything', async () => {
    const client = fakeRedis();
    const guard = guardFor({ client });

    await allows(guard, CALLER);
    await allows(guard, CALLER);
    await allows(guard, CALLER);

    // Three attempts, three increments of one key: the slot the key names.
    expect(client.keys).toHaveLength(3);
    expect(new Set(client.keys).size).toBe(1);
    expect(client.keys[0]).toMatch(/^note-service:rl:http:user-1:\d+$/);
  });

  it('retires the window key once, on the hit that created it', async () => {
    const client = fakeRedis();
    const guard = guardFor({ client });

    await allows(guard, CALLER);
    await allows(guard, CALLER);

    expect(client.expiries).toEqual([[client.keys[0], LIMITS.windowMs]]);
  });

  it('gives each caller its own budget', async () => {
    const guard = guardFor({ client: fakeRedis(), max: 1 });
    const other = { principal: { sub: 'user-2' }, ip: '10.0.0.9' };

    expect(await allows(guard, CALLER)).toBe(true);
    expect(await allows(guard, CALLER)).toBe(false);
    expect(await allows(guard, other)).toBe(true);
  });

  it('keeps one caller out of another caller’s budget by sanitizing the id', () => {
    expect(sanitizeCallerId('user:1')).toBe('user_1');
    expect(sanitizeCallerId('x'.repeat(200))).toHaveLength(64);
  });

  it('refuses with a 429 that names no counter state', async () => {
    const guard = guardFor({ client: fakeRedis(), max: 1 });
    await allows(guard, CALLER);

    const refusal = guard.canActivate(contextFor(CALLER));

    await expect(refusal).rejects.toBeInstanceOf(HttpException);
    await expect(refusal).rejects.toMatchObject({
      message: TOO_MANY_REQUESTS_MESSAGE,
      status: 429,
    });
  });
});

describe('RateLimitGuard windows', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('treats the next window as a fresh budget', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
    const guard = guardFor({ client: fakeRedis(), max: 1, windowMs: 1_000 });

    expect(await allows(guard, CALLER)).toBe(true);
    expect(await allows(guard, CALLER)).toBe(false);

    jest.setSystemTime(new Date('2026-03-01T00:00:01.000Z'));
    expect(await allows(guard, CALLER)).toBe(true);
  });

  it('names the window in the key, so a counter is one window wide', () => {
    const options = { ...LIMITS, windowMs: 1_000 };
    const start = Date.parse('2026-03-01T00:00:00.500Z');

    expect(rateLimitKey(options, 'user-1', start)).toBe('note-service:rl:http:user-1:1772323200');
    expect(rateLimitKey(options, 'user-1', start + 500)).toBe(
      'note-service:rl:http:user-1:1772323201',
    );
  });
});

describe('RateLimitGuard failure modes', () => {
  it('fails open when the counter cannot count', async () => {
    const failing: RateLimitClient = {
      incr: async () => {
        throw new Error('ECONNREFUSED');
      },
      pExpire: async () => 1,
    };
    const guard = guardFor({ client: failing, max: 1 });

    expect(await allows(guard, CALLER)).toBe(true);
    expect(await allows(guard, CALLER)).toBe(true);
  });

  it('fails open when the window could be counted but not retired', async () => {
    const failing: RateLimitClient = {
      incr: async () => 1,
      pExpire: async () => {
        throw new Error('READONLY replica');
      },
    };

    expect(await allows(guardFor({ client: failing }), CALLER)).toBe(true);
  });

  it('counts in process when no client was supplied', async () => {
    const guard = guardFor({ max: 1 });

    expect(await allows(guard, CALLER)).toBe(true);
    expect(await allows(guard, CALLER)).toBe(false);
  });

  it('refuses to boot on a limit that could never apply', () => {
    expect(() => guardFor({ max: 0 })).toThrow('rate limit max must be a positive integer');
    expect(() => guardFor({ windowMs: 0 })).toThrow(
      'rate limit windowMs must be a positive integer',
    );
    expect(() => guardFor({ service: ' ' })).toThrow(
      'rate limit needs a service and a scope: they name the key namespace',
    );
  });
});

describe('createServiceApplication rate limit', () => {
  it('applies the budget a service declared, to the caller it can identify', async () => {
    const app = await createServiceApplication(ProbeModule, {
      rateLimit: { service: 'probe', scope: 'http', windowMs: 60_000, max: 1 },
    });
    await app.init();

    await request(app.getHttpServer()).get('/probe').expect(200);
    const refused = await request(app.getHttpServer()).get('/probe').expect(429);
    expect(refused.body.message).toBe(TOO_MANY_REQUESTS_MESSAGE);

    await app.close();
  });
});
