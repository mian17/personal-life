import { Body, Controller, Get, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { RateLimitGuard } from '@life/service-kit';
import type { Request, Response } from 'express';
import { errors } from 'oidc-provider';
import { GENERIC_LOGIN_ERROR } from './credentials.js';
import { LoginDto } from './dto/login.dto.js';
import { SESSION_COOKIE, readSessionToken, sessionCookieOptions } from './cookies.js';
import { secureCookie } from './dev-stack.js';
import { loginPage } from './login.view.js';
import { INTERACTION_BUDGET } from '../limits/request-budgets.js';
import { PasswordGate, refuseLockedOut } from './password-gate.js';
import { appRedirectUris } from '../oidc/clients.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { OidcService } from '../oidc/oidc.service.js';

const { SessionNotFound } = errors;

/** Fail closed: nothing identified the caller, so the interaction stays private. */
const EXPIRED = 'interaction expired or invalid';
/** Something other than a spent interaction went wrong. */
const INTERACTION_FAILED = 'interaction error';

/**
 * Where a spent interaction hands the browser back to: the app's origin, taken
 * from the redirect URI the app already registers. A URI this run cannot parse
 * yields no origin, and the caller keeps the fail-closed answer.
 */
function appOrigin(): string | undefined {
  try {
    return new URL(appRedirectUris(process.env)[0]).origin;
  } catch {
    return undefined;
  }
}

/** True when the provider no longer holds the interaction this request names. */
function interactionIsSpent(err: unknown): boolean {
  return (
    err instanceof SessionNotFound || (err instanceof Error && /interaction/.test(err.message))
  );
}

/**
 * Bridges oidc-provider's `login` prompt to the Task 3 login. There is no second
 * login UI: an unauthenticated authorize request lands here, we render the same
 * login form, and on success we finish the interaction with the account id. A
 * valid IdP session (Task 3 cookie) short-circuits the form and finishes the
 * interaction immediately, so the flow resumes without re-login.
 */
@Controller('interaction')
export class InteractionController {
  constructor(
    private readonly oidc: OidcService,
    private readonly sessions: SessionsService,
    private readonly passwords: PasswordGate,
  ) {}

  @Get(':uid')
  async show(@Param('uid') uid: string, @Req() req: Request, @Res() res: Response) {
    const provider = this.oidc.provider();
    let details;
    try {
      details = await provider.interactionDetails(req, res);
    } catch (err) {
      await this.expired(err, uid, req, res);
      return;
    }

    if (details.prompt.name !== 'login') {
      // Consent and every other prompt are out of scope (single-user, no consent).
      await this.expired(new Error(`unsupported prompt: ${details.prompt.name}`), uid, req, res);
      return;
    }

    const user = await this.sessions.findValid(readSessionToken(req.headers.cookie));
    if (user) {
      await provider.interactionFinished(
        req,
        res,
        { login: { accountId: user.id, ts: Math.floor(Date.now() / 1000) } },
        { mergeWithLastSubmission: false },
      );
      return;
    }

    res
      .type('html')
      .status(200)
      .send(loginPage(undefined, `/interaction/${uid}`));
  }

  @Post(':uid')
  @UseGuards(new RateLimitGuard(INTERACTION_BUDGET))
  async submit(
    @Param('uid') uid: string,
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const provider = this.oidc.provider();
    try {
      const details = await provider.interactionDetails(req, res);
      if (details.prompt.name !== 'login') {
        throw new Error(`unsupported prompt: ${details.prompt.name}`);
      }
    } catch (err) {
      await this.expired(err, uid, req, res);
      return;
    }

    const verdict = await this.passwords.attempt(dto.username, dto.password, req.ip);
    if (verdict.kind === 'locked-out') {
      refuseLockedOut(res, verdict.retryAfterSeconds);
      return;
    }
    if (verdict.kind === 'rejected') {
      res
        .type('html')
        .status(401)
        .send(loginPage(GENERIC_LOGIN_ERROR, `/interaction/${uid}`));
      return;
    }

    // Establish the Task 3 session, then hand the account to the provider so the
    // authorization request resumes (303 back to the authorization endpoint).
    const token = await this.sessions.create(verdict.user);
    res.cookie(SESSION_COOKIE, token, sessionCookieOptions(secureCookie()));
    await provider.interactionFinished(
      req,
      res,
      { login: { accountId: verdict.user.id, ts: Math.floor(Date.now() / 1000) } },
      { mergeWithLastSubmission: false },
    );
  }

  /**
   * The interaction behind this request is gone: it was finished already, it
   * expired, or it was never ours. A browser that still holds a live IdP session
   * is handed back to the app, which restarts the authorization and completes
   * through SSO; without one, the request fails closed.
   */
  private async expired(err: unknown, uid: string, req: Request, res: Response): Promise<void> {
    // Express warns once a response is under way; there is nothing left to write.
    if (res.headersSent) return;

    if (!interactionIsSpent(err)) {
      res.status(500).type('text/plain').send(INTERACTION_FAILED);
      return;
    }

    const user = await this.sessions.findValid(readSessionToken(req.headers.cookie));
    const app = appOrigin();
    if (!user || !app) {
      res.status(400).type('text/plain').send(EXPIRED);
      return;
    }

    this.retireInteractionCookie(uid, res);
    res.redirect(303, `${app}/auth/login`);
  }

  /**
   * The provider's interaction cookie outlives its row by up to the interaction
   * TTL, so a browser keeps offering a spent one. Retire it for the path the
   * provider scoped it to, then the browser stops carrying the dead URL.
   */
  private retireInteractionCookie(uid: string, res: Response): void {
    res.clearCookie(this.oidc.provider().cookieName('interaction'), {
      path: `/interaction/${uid}`,
      httpOnly: true,
      sameSite: 'lax',
      secure: secureCookie(),
    });
  }
}
