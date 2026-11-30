import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * A Leader Session's authenticated Commander handle (ADR-0007). The token is
 * minted for exactly one Mission when the Leader turn starts and is revoked when
 * that turn finishes, so a leaked endpoint URL alone can never reach the
 * Commander surface.
 */
export interface CommanderSession {
  missionId: string;
  /**
   * Identity of this one Leader turn. Every tool call is bound to it, so a
   * request authenticated during Turn 1 can never execute after Turn 1 exited
   * — even while Turn 2 has re-opened Mission admission.
   */
  sessionId: string;
  token: string;
  /** Ready-to-use `Authorization` header value. */
  authorization: string;
}

export type CommanderAuthorization =
  | { ok: true; session: CommanderSession }
  | { ok: false; status: 401 | 403; message: string };

/** Leader turns may legitimately run for hours; a token never outlives its turn. */
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface CommanderSessionAuthOptions {
  now?: () => number;
  ttlMs?: number;
}

interface StoredSession extends CommanderSession {
  expiresAt: number;
}

/**
 * Owns the cryptographically random bearer tokens that authenticate a Leader
 * Session to the Commander MCP endpoint. Tokens are compared in constant time
 * against only the sessions of the Mission named in the request URL, so a token
 * minted for Mission A can never authorize a call against Mission B.
 */
export class CommanderSessionAuth {
  private readonly sessions = new Map<string, Map<string, StoredSession>>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: CommanderSessionAuthOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  /** Mints one Leader Session token for a Mission. */
  mint(missionId: string): CommanderSession {
    const sessionId = randomBytes(16).toString("hex");
    const token = randomBytes(32).toString("hex");
    const session: StoredSession = {
      missionId,
      sessionId,
      token,
      authorization: `Bearer ${token}`,
      expiresAt: this.now() + this.ttlMs,
    };
    const missionSessions = this.sessions.get(missionId) ?? new Map();
    missionSessions.set(token, session);
    this.sessions.set(missionId, missionSessions);
    return {
      missionId,
      sessionId,
      token,
      authorization: session.authorization,
    };
  }

  /** Revokes exactly one Leader Session, leaving any other turn untouched. */
  revoke(session: CommanderSession): void {
    const missionSessions = this.sessions.get(session.missionId);
    if (!missionSessions) return;
    missionSessions.delete(session.token);
    if (missionSessions.size === 0) this.sessions.delete(session.missionId);
  }

  /** True while at least one Leader Session of the Mission is still active. */
  hasActiveSession(missionId: string): boolean {
    return this.pruneExpired(missionId).size > 0;
  }

  /**
   * True while THIS Leader turn is still the active one. A tool call binds to
   * the session that authenticated its HTTP request, so a later turn re-opening
   * admission can never revive an earlier turn's authority.
   */
  isSessionActive(missionId: string, sessionId: string): boolean {
    for (const stored of this.pruneExpired(missionId).values()) {
      if (constantTimeEquals(stored.sessionId, sessionId)) return true;
    }
    return false;
  }

  /**
   * Validates an `Authorization: Bearer <token>` header against the active
   * Leader Sessions of one Mission. A missing, malformed, expired, revoked, or
   * foreign token is unauthorized; a valid token for another Mission never
   * authorizes this one.
   */
  authorize(missionId: string, header: string | null): CommanderAuthorization {
    if (header === null || header.trim() === "") {
      return {
        ok: false,
        status: 401,
        message: "Commander requests require an Authorization bearer token",
      };
    }
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (!match || match[1] === undefined) {
      return {
        ok: false,
        status: 401,
        message: "Authorization header must use the Bearer scheme",
      };
    }
    const presented = match[1];
    for (const stored of this.pruneExpired(missionId).values()) {
      if (constantTimeEquals(stored.token, presented)) {
        return {
          ok: true,
          session: {
            missionId: stored.missionId,
            sessionId: stored.sessionId,
            token: stored.token,
            authorization: stored.authorization,
          },
        };
      }
    }
    return {
      ok: false,
      status: 401,
      message: `Invalid or expired Commander token for Mission ${missionId}`,
    };
  }

  private pruneExpired(missionId: string): Map<string, StoredSession> {
    const missionSessions = this.sessions.get(missionId);
    if (!missionSessions) return new Map();
    const now = this.now();
    for (const [token, session] of missionSessions) {
      if (session.expiresAt <= now) missionSessions.delete(token);
    }
    if (missionSessions.size === 0) this.sessions.delete(missionId);
    return missionSessions;
  }
}

/**
 * Compares two tokens without leaking their contents through timing. Lengths are
 * compared first: `timingSafeEqual` requires equal-length buffers, and token
 * length is a fixed public property of the format rather than a secret.
 */
function constantTimeEquals(expected: string, presented: string): boolean {
  const expectedBytes = Buffer.from(expected, "utf8");
  const presentedBytes = Buffer.from(presented, "utf8");
  if (expectedBytes.length !== presentedBytes.length) return false;
  return timingSafeEqual(expectedBytes, presentedBytes);
}
