/**
 * In a compose deployment the browser-facing issuer and the address the app's
 * own discovery/token calls dial differ. `IDP_INTERNAL_ISSUER` supplies the
 * second one, so these tests pin what the rewritten request looks like and that
 * anything not addressed to the public issuer is left alone. Discovery is
 * mocked, so no network is involved.
 */

jest.mock('openid-client', () => ({
  ...jest.requireActual('openid-client'),
  discovery: jest.fn(),
}));

import * as client from 'openid-client';
import { getConfiguration, resetConfigurationCache } from '@/lib/auth/oidc-client';
import type { AuthEnv } from '@/lib/auth/env';

const mockedDiscovery = client.discovery as jest.MockedFunction<typeof client.discovery>;

const PUBLIC_ISSUER = 'https://host.example.ts.net:8443';
const INTERNAL_ISSUER = 'http://idp:3003';

const env: AuthEnv = {
  issuer: PUBLIC_ISSUER,
  internalIssuer: INTERNAL_ISSUER,
  clientId: 'app',
  clientSecret: 's',
  redirectUri: 'https://host.example.ts.net/auth/callback',
  resource: 'https://note-service',
};

/** The route fetch `getConfiguration` handed to the library, if any. */
function installedRouteFetch(): client.CustomFetch | undefined {
  const options = mockedDiscovery.mock.calls[0]?.[4] as client.DiscoveryRequestOptions | undefined;
  return options?.[client.customFetch];
}

function optionsOfRequest(): client.CustomFetchOptions {
  return {
    method: 'POST',
    headers: {},
    body: new URLSearchParams({ grant_type: 'authorization_code' }),
    redirect: 'manual',
  };
}

describe('getConfiguration internal issuer routing', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    resetConfigurationCache();
    mockedDiscovery.mockResolvedValue({} as client.Configuration);
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
  });

  afterEach(() => jest.restoreAllMocks());

  it('installs no route fetch when the internal issuer is unset', async () => {
    await getConfiguration({ ...env, internalIssuer: undefined });

    expect(installedRouteFetch()).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rewrites public-issuer requests to the internal origin and forwards the browser-facing host', async () => {
    const config = await getConfiguration(env);
    const routeFetch = installedRouteFetch();
    expect(routeFetch).toBeDefined();

    await routeFetch!(`${PUBLIC_ISSUER}/token`, optionsOfRequest());

    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(url.href).toBe('http://idp:3003/token');
    const headers = init.headers as Headers;
    expect(headers.get('host')).toBe('host.example.ts.net:8443');
    expect(headers.get('x-forwarded-proto')).toBe('https');
    expect(headers.get('x-forwarded-host')).toBe('host.example.ts.net:8443');
    expect(init.redirect).toBe('manual');

    // `completeAuthorization`/`refreshTokens` read the config's own fetch later.
    expect((config as unknown as Record<symbol, unknown>)[client.customFetch]).toBe(routeFetch);
  });

  it('never rewrites a request addressed to another origin', async () => {
    await getConfiguration(env);
    const routeFetch = installedRouteFetch();

    await routeFetch!('https://keys.example.com/jwks', optionsOfRequest());

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://keys.example.com/jwks');
    expect(new Headers(init.headers).get('host')).toBeNull();
    expect(new Headers(init.headers).get('x-forwarded-host')).toBeNull();
  });

  it('rediscovers when only the internal issuer changes', async () => {
    await getConfiguration(env);
    await getConfiguration({ ...env, internalIssuer: undefined });

    expect(mockedDiscovery).toHaveBeenCalledTimes(2);
  });
});
