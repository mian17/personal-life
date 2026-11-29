import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'node:crypto';
import { Repository } from 'typeorm';
import { User } from '../users/user.entity.js';
import { Session } from './session.entity.js';

/**
 * Absolute session lifetime: twelve hours — the cap that never slides.
 *
 * A session is the browser's proof that someone typed the password, and on a
 * public-facing IdP that proof is worth half a day rather than the month it
 * used to last. A working client stays signed in through the OIDC refresh
 * chain; it does not need a live browser session to do it.
 */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Idle window: thirty minutes without a request ends the session. It slides on
 * every authenticated use (`findValid` moves `lastSeenAt`) but can never move
 * `expiresAt`, so activity cannot stretch a session past `SESSION_TTL_MS`.
 */
export const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;

/** Session tokens are hashed at rest; only this digest is ever persisted. */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Over at the absolute cap, or after the idle window with no use. */
function isOver(session: Session, nowMs: number): boolean {
  return (
    session.expiresAt.getTime() <= nowMs ||
    nowMs - session.lastSeenAt.getTime() >= SESSION_IDLE_TTL_MS
  );
}

@Injectable()
export class SessionsService {
  constructor(@InjectRepository(Session) private readonly sessions: Repository<Session>) {}

  /** Creates a session and returns the raw token for the cookie; only its SHA-256 is stored. */
  async create(user: User): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const nowMs = Date.now();
    const session = this.sessions.create({
      tokenHash: hashToken(token),
      userId: user.id,
      lastSeenAt: new Date(nowMs),
      expiresAt: new Date(nowMs + SESSION_TTL_MS),
    });
    await this.sessions.save(session);
    return token;
  }

  /**
   * Resolves the owning user for a live token; expired, idle or unknown tokens
   * yield null. A live one is touched, which is the idle window sliding.
   */
  async findValid(token: string | undefined): Promise<User | null> {
    if (!token) return null;
    const session = await this.sessions.findOne({
      where: { tokenHash: hashToken(token) },
      relations: { user: true },
    });
    if (!session?.user) return null;
    const nowMs = Date.now();
    if (isOver(session, nowMs)) return null;
    await this.markSeen(session, nowMs);
    return session.user;
  }

  /** Deletes the session row for a token; deleting an absent token is a no-op. */
  async destroy(token: string | undefined): Promise<void> {
    if (!token) return;
    await this.sessions.delete({ tokenHash: hashToken(token) });
  }

  /** One small write per authenticated request; the absolute cap stays put. */
  private async markSeen(session: Session, nowMs: number): Promise<void> {
    session.lastSeenAt = new Date(nowMs);
    await this.sessions.update({ id: session.id }, { lastSeenAt: session.lastSeenAt });
  }
}
