import { randomBytes, timingSafeEqual } from "node:crypto";
import { DomainError } from "@kuro/core";
import type { ControlToolName } from "@kuro/core";

/**
 * Unified security and scoped-session auth (`control-plane.md` §6.1, §7).
 *
 * Three boundaries live here because they are one policy:
 *
 * 1. **Loopback Host/Origin defence** — the Daemon only ever listens on
 *    `127.0.0.1`, so a browser page on another origin (DNS rebinding, a
 *    malicious local site) must be refused before any route runs.
 * 2. **The human control token** — compared in constant time, and only ever
 *    compared here.
 * 3. **Scoped session tokens** — an Agent holds a single-run token that names
 *    its Thread, Project, Turn and Run plus the control tools it may call. The
 *    token is fenced the moment its run ends, so a leaked token can never reach
 *    a *later* turn's state.
 */

/* ---------------------------------------------------------------------------
 * Route vocabulary
 *
 * The Daemon and `kuro-ctl` must agree on these paths byte for byte; naming them
 * once here means a rename can never desynchronize the two projections.
 * ------------------------------------------------------------------------- */

export const CONTROL_READ_CONTEXT_PATH = "/control/read-context";
export const CONTROL_SEARCH_THREADS_PATH = "/control/search-threads";
export const CONTROL_DELEGATE_PATH = "/control/delegate";
export const CONTROL_ASK_HUMAN_PATH = "/control/ask-human";

/** The Thread-scoped MCP endpoint (everything below it belongs to one Thread). */
export const CONTROL_MCP_PATH_PREFIX = "/mcp/control";
export const CONTROL_MCP_PATH = "/mcp/control/:threadId";

/**
 * The only control tools a read-only Thread may call. `delegate` spawns work and
 * `ask_human` blocks a human, so neither belongs to a Thread that cannot write.
 */
export const READ_ONLY_CONTROL_TOOLS: readonly ControlToolName[] = [
  "read_context",
  "search_threads",
];

/* ---------------------------------------------------------------------------
 * Errors
 * ------------------------------------------------------------------------- */

/** A caller reached past its own Thread/Project scope. */
export class ControlScopeViolationError extends DomainError {
  constructor(message: string) {
    super(403, "control_scope_violation", message);
  }
}

/** A `read_context` target that does not exist (or is not visible here). */
export class ControlTargetNotFoundError extends DomainError {
  readonly target: string;

  constructor(target: string) {
    super(404, "context_target_not_found", `Unknown context target: ${target}`);
    this.target = target;
  }
}

/** The session's Run is over: its token is spent and must not be reused. */
export class ControlSessionFencedError extends DomainError {
  readonly threadId: string;

  constructor(threadId: string) {
    super(
      409,
      "session_fenced",
      `The control session for Thread ${threadId} has been fenced`,
    );
    this.threadId = threadId;
  }
}

/** The session is valid but this Thread boundary does not allow that tool. */
export class ControlToolForbiddenError extends DomainError {
  readonly tool: ControlToolName;

  constructor(tool: ControlToolName) {
    super(403, "control_tool_forbidden", `Control tool not allowed: ${tool}`);
    this.tool = tool;
  }
}

/* ---------------------------------------------------------------------------
 * Host / Origin hardening
 * ------------------------------------------------------------------------- */

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "::1") return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map((octet) => Number.parseInt(octet ?? "", 10));
  return (
    octets.every((octet) => octet >= 0 && octet <= 255) && octets[0] === 127
  );
}

/**
 * True only for a loopback `Host` header, with or without a port. A bracketed
 * IPv6 literal must be well formed and any port must be numeric: a malformed
 * authority is refused instead of being trimmed into something that parses.
 */
export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const value = hostHeader.trim().toLowerCase();
  if (value.length === 0) return false;
  let hostname: string;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return false;
    hostname = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (rest !== "" && !/^:\d+$/.test(rest)) return false;
  } else {
    const colon = value.lastIndexOf(":");
    if (colon === -1) {
      hostname = value;
    } else {
      if (!/^\d+$/.test(value.slice(colon + 1))) return false;
      hostname = value.slice(0, colon);
    }
  }
  return isLoopbackHostname(hostname);
}

/** Lowercases an origin and strips trailing slashes so comparisons are exact. */
export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * True for an origin a packaged or dev Desktop shell can present: a loopback
 * HTTP origin, the Electron `app://` scheme, or a local `file://` document.
 * Anything else — including the literal `null` a sandboxed frame sends — is a
 * foreign page and is refused.
 */
export function isLoopbackOrigin(origin: string): boolean {
  const normalized = normalizeOrigin(origin);
  if (normalized.length === 0 || normalized === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return false;
  }
  if (parsed.protocol === "file:" || parsed.protocol === "app:") return true;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return isLoopbackHostname(parsed.hostname);
}

/**
 * Constant-time string comparison. Length is compared first (a mismatch is not
 * a secret), and the byte comparison never short-circuits.
 */
export function constantTimeEquals(
  expected: string,
  presented: string,
): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(presented, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/* ---------------------------------------------------------------------------
 * Scoped sessions
 * ------------------------------------------------------------------------- */

/** One Run's authority over the Daemon's control surface. */
export interface ControlSession {
  token: string;
  threadId: string;
  projectId: string;
  /** `null` for a Subtask-only run that belongs to no Turn. */
  turnId: string | null;
  runId: string;
  allowedTools: readonly ControlToolName[];
  /** `true` once the Run ended: the token is spent. */
  fenced: boolean;
}

export interface MintControlSessionInput {
  threadId: string;
  projectId: string;
  turnId?: string | null;
  runId: string;
  /** Defaults to every tool; a read-only Thread passes its shorter list. */
  allowedTools?: readonly ControlToolName[];
}

/** Every control tool, used when a mint does not narrow the list. */
const ALL_CONTROL_TOOLS: readonly ControlToolName[] = [
  "read_context",
  "search_threads",
  "delegate",
  "ask_human",
];

/**
 * Mints, resolves, fences, and revokes scoped session tokens.
 *
 * Tokens are 256-bit random values held only in memory: a Daemon restart
 * invalidates every session, which is correct because the Runs they belonged to
 * did not survive either. Nothing is logged, persisted, or derived.
 */
export class ControlSessionAuth {
  private readonly sessions = new Map<string, ControlSession>();

  mint(input: MintControlSessionInput): ControlSession {
    const session: ControlSession = {
      token: randomBytes(32).toString("hex"),
      threadId: input.threadId,
      projectId: input.projectId,
      turnId: input.turnId ?? null,
      runId: input.runId,
      allowedTools:
        input.allowedTools === undefined
          ? ALL_CONTROL_TOOLS
          : [...input.allowedTools],
      fenced: false,
    };
    this.sessions.set(session.token, session);
    return session;
  }

  /**
   * Resolves a presented bearer token to its session.
   *
   * Unknown and revoked tokens answer `null` (the caller renders one 401). A
   * KNOWN but fenced session throws: reporting it as "unknown" would hide that
   * the run simply ended, which is the one case a client can recover from.
   */
  authorize(token: string | undefined | null): ControlSession | null {
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.fenced) throw new ControlSessionFencedError(session.threadId);
    return session;
  }

  /** Spends a session: every later use is fenced. Idempotent. */
  fence(token: string): void {
    const session = this.sessions.get(token);
    if (session) session.fenced = true;
  }

  isFenced(token: string): boolean {
    const session = this.sessions.get(token);
    return session === undefined || session.fenced;
  }

  /** Forgets a session entirely (a run that will never be asked about again). */
  revoke(token: string): void {
    this.sessions.delete(token);
  }

  /** Only for tests: how many sessions are currently remembered. */
  get size(): number {
    return this.sessions.size;
  }
}

/**
 * The one place that decides whether `session` may call `tool`.
 *
 * Both checks are deliberate and ordered: a fenced session is refused even for a
 * tool it was granted, because the Thread/Project it named may already have
 * moved on.
 */
export function assertControlTool(
  auth: ControlSessionAuth,
  session: ControlSession,
  tool: ControlToolName,
): void {
  if (auth.isFenced(session.token)) {
    throw new ControlSessionFencedError(session.threadId);
  }
  if (!session.allowedTools.includes(tool)) {
    throw new ControlToolForbiddenError(tool);
  }
}
