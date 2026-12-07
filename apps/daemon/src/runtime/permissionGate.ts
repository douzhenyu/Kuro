import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  DomainError,
  classifyHarnessAction,
  type AgentPermissionMode,
  type HarnessPermissionGate,
  type HarnessPermissionOutcome,
  type HarnessPermissionRequest,
  type PermissionRequestView,
} from "@kuro/core";
import type { EventLog } from "../kernel/eventLog.ts";

/**
 * The runtime permission gate (`control-plane.md` §3.2, §7).
 *
 * The Daemon owns authorization: an adapter may only ever *request* an action.
 * Routine in-worktree edits and allowlisted test commands are auto-approved, and
 * anything that escapes the worktree, mutates host state, or publishes outside
 * it pauses the run on a durable `permission_requests` row until a human answers.
 *
 * A pending request NEVER changes the Thread's state: the Thread stays `running`
 * and the Desktop shows an inline card driven by `permission.requested`.
 */

/** The request exists but is no longer awaiting a decision. */
export class PermissionRequestNotPendingError extends DomainError {
  readonly requestId: string;
  readonly state: string;

  constructor(requestId: string, state: string) {
    super(
      404,
      "permission_request_not_pending",
      `Permission request ${requestId} is ${state}`,
    );
    this.requestId = requestId;
    this.state = state;
  }
}

const PERMISSION_REQUESTS_DDL = `
  CREATE TABLE IF NOT EXISTS permission_requests (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    turn_id TEXT,
    kind TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT NOT NULL,
    state TEXT NOT NULL,
    decision_note TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT
  );
  CREATE INDEX IF NOT EXISTS permission_requests_thread
    ON permission_requests (thread_id, created_at);
`;

/**
 * Preserves a pre-ADR-0016 `permission_requests` table (keyed by `mission_id`
 * instead of `thread_id`) under a legacy name so upgrading an existing
 * `~/.kuro/state.db` never crashes on the new index or drops historical rows.
 */
function migrateLegacyPermissionRequestsTable(db: DatabaseSync): void {
  const columns = db
    .prepare("PRAGMA table_info(permission_requests)")
    .all() as { name?: string }[];
  if (columns.length === 0) return;
  if (columns.some((column) => column.name === "thread_id")) return;
  const legacyExists =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'permission_requests_legacy'",
      )
      .get() !== undefined;
  const target = legacyExists
    ? `permission_requests_legacy_${Date.now()}`
    : "permission_requests_legacy";
  db.exec(`ALTER TABLE permission_requests RENAME TO ${target}`);
}

/** How long a paused Run waits for a human before it expires. */
const DEFAULT_DECISION_TIMEOUT_MS = 10 * 60 * 1000;

export interface CreateGateInput {
  threadId: string;
  turnId: string | null;
  runId: string;
  permissionMode: AgentPermissionMode;
  worktreePath: string;
  signal?: AbortSignal;
}

export interface PermissionGateServiceOptions {
  db: DatabaseSync;
  eventLog: EventLog;
  /** Called when a request pauses the Run, before the promise settles. */
  onRequested?: (request: PermissionRequestView) => void;
  /** Called once a request reached a terminal state. */
  onDecided?: (request: PermissionRequestView) => void;
  idFactory?: () => string;
  now?: () => string;
  timeoutMs?: number;
}

interface PendingRequest {
  /** The Run that owns the request: a finished Run expires the rest of its own. */
  runId: string;
  resolve: (outcome: HarnessPermissionOutcome) => void;
  onAbort: () => void;
  timer: NodeJS.Timeout;
}

interface PermissionRow {
  id: string;
  thread_id: string;
  turn_id: string | null;
  kind: string;
  action: string;
  reason: string;
  state: string;
  decision_note: string | null;
  created_at: string;
  decided_at: string | null;
}

function deny(note: string): HarnessPermissionOutcome {
  return { decision: "deny", requestId: null, note, autoApproved: false };
}

export class PermissionGateService {
  private readonly db: DatabaseSync;
  private readonly eventLog: EventLog;
  private readonly onRequested: ((request: PermissionRequestView) => void) | null;
  private readonly onDecided: ((request: PermissionRequestView) => void) | null;
  private readonly idFactory: () => string;
  private readonly now: () => string;
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(options: PermissionGateServiceOptions) {
    this.db = options.db;
    this.eventLog = options.eventLog;
    this.onRequested = options.onRequested ?? null;
    this.onDecided = options.onDecided ?? null;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date().toISOString());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
    this.initializeSchema();
  }

  /**
   * The legacy rename and the current DDL commit together: a crash between
   * them would otherwise leave the store with a renamed table and no usable
   * `permission_requests`, losing every request on the next boot.
   */
  private initializeSchema(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      migrateLegacyPermissionRequestsTable(this.db);
      this.db.exec(PERMISSION_REQUESTS_DDL);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled the transaction back.
      }
      throw error;
    }
  }

  /**
   * The per-Run gate an adapter asks before a non-routine action.
   *
   * The release state is scoped to THIS gate instance, never to a process-wide
   * set keyed by `runId`: a native-resume retry of one Turn runs a SECOND time
   * with its own `runId`, and an unbounded `releasedRuns` set would (a) deny the
   * retry's fresh gate and (b) grow for the whole Daemon lifetime.
   */
  createGate(input: CreateGateInput): HarnessPermissionGate {
    let released = false;
    return {
      authorize: (request: HarnessPermissionRequest): Promise<HarnessPermissionOutcome> => {
        if (released) return Promise.resolve(deny("The Run has already finished"));
        return this.request(input, request);
      },
      release: (): void => {
        released = true;
        this.expireRun(input.runId, "The Run finished before the user answered");
      },
    };
  }

  /** Every request of one Thread, or every request when `threadId` is omitted. */
  list(threadId?: string): PermissionRequestView[] {
    const rows =
      threadId === undefined
        ? (this.db
            .prepare("SELECT * FROM permission_requests ORDER BY created_at ASC, rowid ASC")
            .all() as unknown as PermissionRow[])
        : (this.db
            .prepare(
              "SELECT * FROM permission_requests WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC",
            )
            .all(threadId) as unknown as PermissionRow[]);
    return rows.map(toView);
  }

  listPending(threadId?: string): PermissionRequestView[] {
    return this.list(threadId).filter((request) => request.state === "pending");
  }

  /** Answers one pending request. A second decision is refused, never replayed. */
  decide(
    requestId: string,
    decision: { decision: "allow" | "deny"; note?: string },
  ): PermissionRequestView {
    const current = this.get(requestId);
    if (current === null) {
      throw new PermissionRequestNotPendingError(requestId, "missing");
    }
    if (current.state !== "pending") {
      throw new PermissionRequestNotPendingError(requestId, current.state);
    }
    const state = decision.decision === "allow" ? "allowed" : "denied";
    // `settle` deletes the pending entry, so the resolver is captured first.
    const entry = this.pending.get(requestId);
    const settled = this.settle(requestId, state, decision.note ?? null);
    const record = settled ?? current;
    entry?.resolve({
      decision: decision.decision,
      requestId: record.id,
      note: record.decisionNote,
      autoApproved: false,
    });
    return record;
  }

  /**
   * Expires every request a previous Daemon lifetime left pending. Run at boot,
   * before any new Run can mint a request: nobody can answer for a Run that no
   * longer exists.
   */
  recoverPending(): number {
    const rows = this.db
      .prepare("SELECT id FROM permission_requests WHERE state = 'pending'")
      .all() as unknown as { id: string }[];
    for (const row of rows) {
      this.settle(row.id, "expired", "The Daemon restarted before the user answered");
    }
    return rows.length;
  }

  /** Denies everything still waiting (Daemon shutdown). */
  shutdown(): void {
    for (const [requestId, entry] of [...this.pending]) {
      this.settle(requestId, "expired", "The Daemon stopped before the user answered");
      entry.resolve(deny("The Daemon stopped before the user answered"));
    }
  }

  private get(requestId: string): PermissionRequestView | null {
    const row = this.db
      .prepare("SELECT * FROM permission_requests WHERE id = ?")
      .get(requestId) as PermissionRow | undefined;
    return row === undefined ? null : toView(row);
  }

  private async request(
    input: CreateGateInput,
    request: HarnessPermissionRequest,
  ): Promise<HarnessPermissionOutcome> {
    const classification = classifyHarnessAction({
      permissionMode: input.permissionMode,
      worktreePath: input.worktreePath,
      kind: request.kind,
      action: request.action,
      ...(request.operation !== undefined ? { operation: request.operation } : {}),
    });
    if (classification.risk === "routine") {
      return {
        decision: "allow",
        requestId: null,
        note: classification.reason,
        autoApproved: true,
      };
    }
    if (input.signal?.aborted === true) {
      return deny("The Run was cancelled before authorization");
    }

    const record = this.insert(input, request, classification.reason);
    this.eventLog.append(record.threadId, "permission.requested", {
      requestId: record.id,
      threadId: record.threadId,
      turnId: record.turnId,
      runId: input.runId,
      kind: record.kind,
      action: record.action,
      reason: record.reason,
      classification: classification.reason,
    });
    this.notifyRequested(record);

    return new Promise<HarnessPermissionOutcome>((resolve) => {
      const onAbort = (): void => {
        this.settle(record.id, "expired", "The Run was cancelled before the user answered");
        resolve(deny("The Run was cancelled before the user answered"));
      };
      const timer = setTimeout(() => {
        this.settle(
          record.id,
          "expired",
          "No human answered before the authorization window closed",
        );
        resolve(deny("The authorization window closed"));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(record.id, { runId: input.runId, resolve, onAbort, timer });
      input.signal?.addEventListener("abort", onAbort, { once: true });
      if (input.signal?.aborted === true) onAbort();
    });
  }

  private insert(
    input: CreateGateInput,
    request: HarnessPermissionRequest,
    classificationReason: string,
  ): PermissionRequestView {
    const id = this.idFactory();
    this.db
      .prepare(
        `INSERT INTO permission_requests
           (id, thread_id, turn_id, kind, action, reason, state, decision_note, created_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
      )
      .run(
        id,
        input.threadId,
        input.turnId,
        request.kind,
        request.action,
        request.reason.trim().length > 0 ? request.reason : classificationReason,
        this.now(),
      );
    const record = this.get(id);
    if (record === null) {
      throw new DomainError(
        500,
        "permission_request_not_persisted",
        `Permission request ${id} was not persisted`,
      );
    }
    return record;
  }

  /**
   * Settles one request durably BEFORE the waiting Promise resolves.
   *
   * The SQLite row and the `permission.decided` event are written first, so a
   * caller that observes the resolved decision (or a client that reconnects) can
   * never see a decision the store does not know about. Only then is the pending
   * entry dropped and the caller's resolver released by `decide`/`shutdown`.
   */
  private settle(
    requestId: string,
    state: "allowed" | "denied" | "expired",
    note: string | null,
  ): PermissionRequestView | null {
    const current = this.get(requestId);
    if (current === null || current.state !== "pending") {
      this.releasePendingEntry(requestId);
      return current;
    }

    const decidedAt = this.now();
    this.db
      .prepare(
        "UPDATE permission_requests SET state = ?, decision_note = ?, decided_at = ? WHERE id = ?",
      )
      .run(state, note, decidedAt, requestId);
    const record = this.get(requestId);
    if (record === null) return null;

    const decision =
      state === "allowed" ? "allow" : state === "denied" ? "deny" : "expired";
    this.eventLog.append(record.threadId, "permission.decided", {
      requestId: record.id,
      threadId: record.threadId,
      turnId: record.turnId,
      kind: record.kind,
      decision,
      state: record.state,
      note: record.decisionNote,
    });
    this.notifyDecided(record);
    // Durable state is committed: the in-memory waiter is now released.
    this.releasePendingEntry(requestId);
    return record;
  }

  /** Drops one in-memory waiter (idempotent), leaving the durable row alone. */
  private releasePendingEntry(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
  }

  /**
   * Expires every request still waiting for one Run. The Run id is deliberately
   * not persisted (a request belongs to a Thread and a Turn), so only requests
   * this process is holding a promise for can be settled here.
   */
  private expireRun(runId: string, note: string): void {
    for (const [requestId, entry] of [...this.pending]) {
      if (entry.runId !== runId) continue;
      this.settle(requestId, "expired", note);
      entry.resolve(deny(note));
    }
  }

  private notifyRequested(request: PermissionRequestView): void {
    try {
      this.onRequested?.(request);
    } catch {
      // A broken timeline writer must never fail the authorization itself.
    }
  }

  private notifyDecided(request: PermissionRequestView): void {
    try {
      this.onDecided?.(request);
    } catch {
      // The decision is already durable; the projection is best-effort.
    }
  }
}

function toView(row: PermissionRow): PermissionRequestView {
  return {
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    kind: row.kind,
    action: row.action,
    reason: row.reason,
    state: row.state as PermissionRequestView["state"],
    decisionNote: row.decision_note,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}
