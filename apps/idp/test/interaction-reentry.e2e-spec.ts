import { jest } from '@jest/globals';
import { INestApplication } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { rmSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { Client } from './oidc-harness.js';
import { SESSION_COOKIE } from '../src/login/cookies.js';
import { OidcAdapterService } from '../src/oidc/adapter/oidc-adapter.service.js';
import { OidcService } from '../src/oidc/oidc.service.js';
import { SessionsService } from '../src/sessions/sessions.service.js';
import { UsersService } from '../src/users/users.service.js';

const TEST_DB = join(import.meta.dirname, 'test-idp-interaction.db');
const TEST_KEYS = join(import.meta.dirname, 'test-idp-interaction-keys.json');
const PASSWORD = 'fixture-password-not-a-secret';
const ISSUER = 'http://127.0.0.1:3003';
/** The app a finished browser is handed back to: the first registered callback's origin. */
const APP_ORIGIN = 'http://localhost:3000';
const APP_CALLBACK = `${APP_ORIGIN}/auth/callback`;
const INTERACTION_COOKIE = '_interaction';
const EXPIRED_BODY = 'interaction expired or invalid';
const INTERACTION_ERROR_BODY = 'interaction error';

process.env.DB_PATH = TEST_DB;
process.env.KEYS_PATH = TEST_KEYS;
process.env.IDP_ISSUER = ISSUER;
// Pinned, so the redirect target is the value under test rather than whatever
// the shell running jest happens to carry. The second entry is the other
// loopback spelling the dev stack registers; only the first names the app.
process.env.OIDC_APP_REDIRECT_URIS = `${APP_CALLBACK},http://127.0.0.1:3000/auth/callback`;

describe('Spent interaction re-entry (e2e)', () => {
  let app: INestApplication;

  const newBrowser = () => new Client(() => app.getHttpServer());

  beforeAll(async () => {
    rmSync(TEST_DB, { force: true });
    rmSync(TEST_KEYS, { force: true });
    const { createApp } = await import('../src/app.factory.js');
    app = await createApp();
    await app.init();
    await app.get(UsersService).createUser('alice', PASSWORD);
  });

  afterAll(async () => {
    await app.close();
    rmSync(TEST_DB, { force: true });
    rmSync(TEST_KEYS, { force: true });
  });

  it('starts an anonymous authorize on the login form at the interaction URL', async () => {
    const browser = newBrowser();
    const interactionPath = await startInteraction(browser);

    const form = await browser.get(interactionPath);
    expect(form.status).toBe(200);
    expect(form.type).toBe('text/html');
    expect(form.body).toContain(`action="${interactionPath}"`);
  });

  it('answers a provider failure that is not a spent interaction with a 500', async () => {
    const browser = newBrowser();
    const interactionPath = await startInteraction(browser);
    const interactionDetails = rejectNextInteractionDetails(new Error('boom'));

    try {
      const failed = await browser.get(interactionPath);

      expect(failed.status).toBe(500);
      expect(failed.body).toBe(INTERACTION_ERROR_BODY);
    } finally {
      interactionDetails.mockRestore();
    }
  });

  describe('a browser that already finished its interaction', () => {
    let browser: Client;
    let interactionPath: string;
    let uid: string;

    beforeAll(async () => {
      browser = newBrowser();
      interactionPath = await startInteraction(browser);
      uid = uidOf(interactionPath);

      // Signing in is what puts a live session on this browser; it leaves the
      // interaction cookie alone, so the browser ends up holding both.
      const signedIn = await browser.postForm('/login', { username: 'alice', password: PASSWORD });
      expect(signedIn.status).toBe(200);

      // The live session finishes the pending interaction, and the resume route
      // that follows retires the interaction row. The cookie stays behind — that
      // pair is the stale URL this suite is about.
      const finished = await browser.get(interactionPath);
      expect(finished.status).toBe(303);
      const resumed = await browser.get(new URL(finished.location!, ISSUER).pathname);
      expect(resumed.status).toBe(303);
      expect(resumed.location ?? '').toContain('code=');
    });

    it('leaves no interaction row behind', async () => {
      const interaction = app.get(OidcAdapterService).factory()('Interaction');
      expect(await interaction.find(uid)).toBeUndefined();
    });

    it('sends the spent URL back to the app instead of dead-ending on a 400', async () => {
      const replayed = await browser.postForm(interactionPath, {
        username: 'alice',
        password: PASSWORD,
      });

      expect(replayed.status).toBe(303);
      expect(replayed.location).toBe(`${APP_ORIGIN}/auth/login`);
      expect(clearsInteractionCookieFor(replayed.setCookie, uid)).toBe(true);
    });

    it('treats an error that names the interaction as the provider losing it', async () => {
      // The library's own class is not the only way a lookup announces a spent
      // interaction, so a message that names one is spent too.
      const interactionDetails = rejectNextInteractionDetails(
        new Error('interaction session not found'),
      );

      try {
        const replayed = await browser.get(interactionPath);

        expect(replayed.status).toBe(303);
        expect(replayed.location).toBe(`${APP_ORIGIN}/auth/login`);
      } finally {
        interactionDetails.mockRestore();
      }
    });

    it('keeps the 400 when the cookie names a session that was destroyed', async () => {
      // A cookie is not a session: this browser offers one whose row is gone, so
      // there is nothing to resume and the answer stays fail-closed.
      const replayed = await request(app.getHttpServer())
        .get(interactionPath)
        .set('Cookie', `${SESSION_COOKIE}=${await destroyedSessionToken()}`);

      expect(replayed.status).toBe(400);
      expect(replayed.text).toBe(EXPIRED_BODY);
    });

    describe('when this run cannot name the app', () => {
      let registered: string | undefined;

      beforeEach(() => {
        registered = process.env.OIDC_APP_REDIRECT_URIS;
        process.env.OIDC_APP_REDIRECT_URIS = 'not a url';
      });

      afterEach(() => {
        if (registered === undefined) delete process.env.OIDC_APP_REDIRECT_URIS;
        else process.env.OIDC_APP_REDIRECT_URIS = registered;
      });

      it('keeps the 400 for a live session the run has no app to hand back to', async () => {
        const replayed = await browser.get(interactionPath);

        expect(replayed.status).toBe(400);
        expect(replayed.body).toBe(EXPIRED_BODY);
      });
    });

    it('keeps the 400 when the spent URL arrives without a live session', async () => {
      // The stale cookie on a browser whose session is gone: nothing to resume.
      const staleCookieOnly = await postInteraction(
        interactionPath,
        `${INTERACTION_COOKIE}=${uid}`,
      );
      expect(staleCookieOnly.status).toBe(400);
      expect(staleCookieOnly.text).toBe(EXPIRED_BODY);

      // And the same request from a browser holding no cookies at all.
      const anonymous = await postInteraction(interactionPath);
      expect(anonymous.status).toBe(400);
      expect(anonymous.text).toBe(EXPIRED_BODY);
    });

    /** Submit the interaction form the way a reload of the spent URL would. */
    function postInteraction(path: string, cookie?: string) {
      const submitted = request(app.getHttpServer()).post(path).type('form');
      if (cookie) submitted.set('Cookie', cookie);
      return submitted.send({ username: 'alice', password: PASSWORD });
    }
  });

  /** Opens an authorization request and returns the interaction path it hands back. */
  async function startInteraction(browser: Client): Promise<string> {
    const authorize = await browser.get(authorizePath());
    expect(authorize.status).toBe(303);
    return new URL(authorize.location!, ISSUER).pathname;
  }

  /** Makes the provider fail its next interaction lookup with `error`. */
  function rejectNextInteractionDetails(error: unknown) {
    return jest
      .spyOn(app.get(OidcService).provider(), 'interactionDetails')
      .mockRejectedValueOnce(error);
  }

  /** A token naming a session that no longer exists — the cookie a closed tab keeps. */
  async function destroyedSessionToken(): Promise<string> {
    const owner = await app.get(UsersService).findByUsername('alice');
    if (!owner) throw new Error('the alice fixture is missing');
    const sessions = app.get(SessionsService);
    const token = await sessions.create(owner);
    await sessions.destroy(token);
    return token;
  }
});

/** A code+PKCE authorization request for the `app` client, as the BFF sends it. */
function authorizePath(): string {
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: 'app',
    response_type: 'code',
    scope: 'openid',
    redirect_uri: APP_CALLBACK,
    state: randomBytes(4).toString('hex'),
    nonce: randomBytes(8).toString('hex'),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  return `/auth?${params.toString()}`;
}

/** The single-use identifier an interaction path carries. */
function uidOf(interactionPath: string): string {
  return interactionPath.slice('/interaction/'.length);
}

/** True when the response retires one interaction's cookie, scoped to its own path. */
function clearsInteractionCookieFor(setCookie: string[] | undefined, uid: string): boolean {
  return (setCookie ?? []).some(
    (cookie) =>
      cookie.startsWith(`${INTERACTION_COOKIE}=;`) && cookie.includes(`Path=/interaction/${uid}`),
  );
}
