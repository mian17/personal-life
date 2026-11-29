import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import request from 'supertest';
import {
  createServiceApplication,
  securityHeaders,
  type SecurityHeadersOptions,
  type SecurityHeadersRequest,
  type SecurityHeadersResponse,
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

/** The values a browser is promised; a change here is a change of contract. */
const DEFAULT_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const HSTS = 'max-age=31536000; includeSubDomains';

interface Stamped {
  headers: Record<string, string>;
  forwarded: boolean;
}

/** Run the middleware over one request and read back what it stamped. */
function stamp(request_: SecurityHeadersRequest = {}, options?: SecurityHeadersOptions): Stamped {
  const headers: Record<string, string> = {};
  const response: SecurityHeadersResponse = {
    setHeader: (name, value) => {
      headers[name] = value;
    },
  };
  let forwarded = false;
  securityHeaders(options)(request_, response, () => {
    forwarded = true;
  });
  return { headers, forwarded };
}

/** The app `createServiceApplication` builds for a service that passes these options. */
async function bootProbe(options: Parameters<typeof createServiceApplication>[1] = {}) {
  const app = await createServiceApplication(ProbeModule, options);
  await app.init();
  return app;
}

describe('securityHeaders middleware', () => {
  it('stamps every default header with its exact value', () => {
    expect(stamp().headers).toEqual(DEFAULT_HEADERS);
  });

  it('adds HSTS to an https request and to no other', () => {
    expect(stamp({ secure: true }).headers['Strict-Transport-Security']).toBe(HSTS);
    expect(stamp({ protocol: 'https' }).headers['Strict-Transport-Security']).toBe(HSTS);
    expect(stamp({ protocol: 'http' }).headers).not.toHaveProperty('Strict-Transport-Security');
    expect(stamp({}).headers).not.toHaveProperty('Strict-Transport-Security');
  });

  it('relaxes the policy it was given and leaves the other headers alone', () => {
    const relaxed = stamp({}, { contentSecurityPolicy: "default-src 'self'" });

    expect(relaxed.headers).toEqual({
      ...DEFAULT_HEADERS,
      'Content-Security-Policy': "default-src 'self'",
    });
  });

  it('forwards the request it stamped', () => {
    expect(stamp().forwarded).toBe(true);
  });
});

describe('createServiceApplication security headers', () => {
  let app: Awaited<ReturnType<typeof bootProbe>>;

  afterEach(async () => {
    await app?.close();
  });

  it('sends them on a served route, so no service has to ask', async () => {
    app = await bootProbe();
    const response = await request(app.getHttpServer()).get('/probe').expect(200);

    for (const [name, value] of Object.entries(DEFAULT_HEADERS)) {
      expect(response.headers[name.toLowerCase()]).toBe(value);
    }
    // supertest speaks http, so the transport-only header is correctly absent.
    expect(response.headers['strict-transport-security']).toBeUndefined();
  });

  it('sends them on a response no route produced', async () => {
    app = await bootProbe();
    const response = await request(app.getHttpServer()).get('/nowhere-at-all').expect(404);

    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('DENY');
  });

  it('leaves responses untouched when the service opts out', async () => {
    app = await bootProbe({ securityHeaders: false });
    const response = await request(app.getHttpServer()).get('/probe').expect(200);

    expect(response.headers['x-content-type-options']).toBeUndefined();
    expect(response.headers['content-security-policy']).toBeUndefined();
  });

  it('applies the relaxation a service states', async () => {
    app = await bootProbe({ securityHeaders: { contentSecurityPolicy: "default-src 'self'" } });
    const response = await request(app.getHttpServer()).get('/probe').expect(200);

    expect(response.headers['content-security-policy']).toBe("default-src 'self'");
    expect(response.headers['x-frame-options']).toBe('DENY');
  });
});
