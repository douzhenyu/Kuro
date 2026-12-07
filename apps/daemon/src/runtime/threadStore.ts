import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  DomainError,
  type AgentPermissionMode,
  type ContextTurn,
  type HarnessId,
  type SubtaskOutcome,
  type SubtaskRecord,
  type SubtaskState,
  type ThreadRecord,
  type ThreadSearchHit,
  type ThreadState,
  type TimelineItemKind,
  type TimelineItemPayload,
  type TimelineItemRecord,
  type TurnRecord,
  type TurnState,
  type WaitingReason,
  type WorkspaceMode,
} from "@kuro/core";

/**
 * Thread / Turn / TimelineItem / Subtask persistence (`control-plane.md` §5).
 *
 * This is the runtime domain's own store: it owns the four tables that describe
 * a conversation and what happened in it, and nothing about transport, HTTP, or
 * Harness processes. Every read returns a core record, so the layers above never
 * see a column name.
 */

/** A Thread id that names no row. */
export class ThreadNotFoundError extends DomainError {
  readonly threadId: string;

  constructor(threadId: string) {
    super(404, "thread_not_found", `Thread not found: ${threadId}`);
    this.threadId = threadId;
  }
}

/** The Thread is not in a state that allows the requested transition. */
export class ThreadStateError extends DomainError {
  readonly threadId: string;

  constructor(threadId: string, message: string) {
    super(409, "invalid_thread_state", message);
    this.threadId = threadId;
  }
}

export interface ThreadStoreOptions {
  /** Injectable clock, so a deterministic test can pin timestamps. */
  now?: () => string;
  /** Injectable id generator; the default is a random UUID. */
  idFactory?: () => string;
}

export interface CreateThreadRecordInput {
  /** The id the caller already used for the checkout; generated when omitted. */
  id?: string;
  projectId: string;
  title: string;
  workspaceMode: WorkspaceMode;
  worktreePath?: string | null;
  branch?: string | null;
  baseCommit?: string | null;
  harnessId: HarnessId;
  model?: string | null;
  permissionMode: AgentPermissionMode;
}

/** Every mutable Thread column, each optional so a patch is a sparse update. */
export interface UpdateThreadPatch {
  title?: string;
  state?: ThreadState;
  waitingReason?: WaitingReason | null;
  waitingPrompt?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseCommit?: string | null;
  harnessId?: HarnessId;
  model?: string | null;
  permissionMode?: AgentPermissionMode;
  nativeSessionId?: string | null;
  lastError?: string | null;
}

export interface CreateTurnInput {
  threadId: string;
  harnessId: HarnessId;
  model?: string | null;
  userPrompt: string;
  baseCommit: string | null;
}

export interface FinishTurnPatch {
  state: TurnState;
  headCommit?: string | null;
}

export interface AppendTimelineItemInput {
  threadId: string;
  turnId?: string | null;
  kind: TimelineItemKind;
  payload: TimelineItemPayload;
}

export interface CreateSubtaskInput {
  batchId: string;
  threadId: string;
  idempotencyKey?: string | null;
  agentLabel: string;
  harnessId: HarnessId;
  objective: string;
  writeScope: readonly string[];
  runVerify: boolean;
}

export interface UpdateSubtaskPatch {
  state?: SubtaskState;
  outcome?: SubtaskOutcome | null;
  error?: string | null;
  finishedAt?: string | null;
}

const THREADS_DDL = `
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    waiting_reason TEXT,
    waiting_prompt TEXT,
    workspace_mode TEXT NOT NULL,
    worktree_path TEXT,
    branch TEXT,
    base_commit TEXT,
    harness_id TEXT NOT NULL,
    model TEXT,
    permission_mode TEXT NOT NULL,
    native_session_id TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS threads_project ON threads (project_id, updated_at);

  CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    harness_id TEXT NOT NULL,
    model TEXT,
    state TEXT NOT NULL,
    user_prompt TEXT NOT NULL,
    base_commit TEXT,
    head_commit TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS turns_thread ON turns (thread_id, seq);

  CREATE TABLE IF NOT EXISTS timeline_items (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    turn_id TEXT,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS timeline_items_thread ON timeline_items (thread_id, seq);

  CREATE TABLE IF NOT EXISTS subtasks (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    idempotency_key TEXT,
    agent_label TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    objective TEXT NOT NULL,
    write_scope_json TEXT NOT NULL,
    run_verify INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    outcome_json TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS subtasks_thread ON subtasks (thread_id, created_at);
  CREATE INDEX IF NOT EXISTS subtasks_batch ON subtasks (batch_id);
`;

interface ThreadRow {
  id: string;
  project_id: string;
  title: string;
  state: string;
  waiting_reason: string | null;
  waiting_prompt: string | null;
  workspace_mode: string;
  worktree_path: string | null;
  branch: string | null;
  base_commit: string | null;
  harness_id: string;
  model: string | null;
  permission_mode: string;
  native_session_id: string | null;
  input_tokens: number;
  output_tokens: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface TurnRow {
  id: string;
  thread_id: string;
  seq: number;
  harness_id: string;
  model: string | null;
  state: string;
  user_prompt: string;
  base_commit: string | null;
  head_commit: string | null;
  started_at: string;
  finished_at: string | null;
}

interface TimelineRow {
  id: string;
  thread_id: string;
  turn_id: string | null;
  seq: number;
  kind: string;
  payload_json: string;
  created_at: string;
  updated_at: string;
}

interface SubtaskRow {
  id: string;
  batch_id: string;
  thread_id: string;
  idempotency_key: string | null;
  agent_label: string;
  harness_id: string;
  objective: string;
  write_scope_json: string;
  run_verify: number;
  state: string;
  outcome_json: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

/** How deep a `searchThreads` snippet reaches around its match. */
const SEARCH_SNIPPET_RADIUS = 60;

export class ThreadStore {
  private readonly db: DatabaseSync;
  private readonly now: () => string;
  private readonly idFactory: () => string;

  constructor(db: DatabaseSync, options: ThreadStoreOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.db.exec(THREADS_DDL);
  }

  /* -------------------------------------------------------------- Threads */

  createThread(input: CreateThreadRecordInput): ThreadRecord {
    const id = input.id ?? this.idFactory();
    const timestamp = this.now();
    this.db
      .prepare(
        `INSERT INTO threads
           (id, project_id, title, state, waiting_reason, waiting_prompt, workspace_mode,
            worktree_path, branch, base_commit, harness_id, model, permission_mode,
            native_session_id, input_tokens, output_tokens, last_error, created_at, updated_at)
         VALUES (?, ?, ?, 'idle', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, NULL, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.title,
        input.workspaceMode,
        input.worktreePath ?? null,
        input.branch ?? null,
        input.baseCommit ?? null,
        input.harnessId,
        input.model ?? null,
        input.permissionMode,
        timestamp,
        timestamp,
      );
    return this.requireThread(id);
  }

  getThread(threadId: string): ThreadRecord | null {
    const row = this.db
      .prepare("SELECT * FROM threads WHERE id = ?")
      .get(threadId) as ThreadRow | undefined;
    return row === undefined ? null : toThread(row);
  }

  requireThread(threadId: string): ThreadRecord {
    const thread = this.getThread(threadId);
    if (thread === null) throw new ThreadNotFoundError(threadId);
    return thread;
  }

  listThreads(projectId?: string): ThreadRecord[] {
    const rows =
      projectId === undefined
        ? (this.db
            .prepare("SELECT * FROM threads ORDER BY updated_at DESC, rowid DESC")
            .all() as unknown as ThreadRow[])
        : (this.db
            .prepare(
              "SELECT * FROM threads WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC",
            )
            .all(projectId) as unknown as ThreadRow[]);
    return rows.map(toThread);
  }

  updateThread(threadId: string, patch: UpdateThreadPatch): ThreadRecord {
    const existing = this.requireThread(threadId);
    const next = {
      title: patch.title ?? existing.title,
      state: patch.state ?? existing.state,
      waitingReason:
        patch.waitingReason === undefined ? existing.waitingReason : patch.waitingReason,
      waitingPrompt:
        patch.waitingPrompt === undefined ? existing.waitingPrompt : patch.waitingPrompt,
      worktreePath:
        patch.worktreePath === undefined ? existing.worktreePath : patch.worktreePath,
      branch: patch.branch === undefined ? existing.branch : patch.branch,
      baseCommit: patch.baseCommit === undefined ? existing.baseCommit : patch.baseCommit,
      harnessId: patch.harnessId ?? existing.harnessId,
      model: patch.model === undefined ? existing.model : patch.model,
      permissionMode: patch.permissionMode ?? existing.permissionMode,
      nativeSessionId:
        patch.nativeSessionId === undefined
          ? existing.nativeSessionId
          : patch.nativeSessionId,
      lastError: patch.lastError === undefined ? existing.lastError : patch.lastError,
    };
    this.db
      .prepare(
        `UPDATE threads
            SET title = ?, state = ?, waiting_reason = ?, waiting_prompt = ?, worktree_path = ?,
                branch = ?, base_commit = ?, harness_id = ?, model = ?, permission_mode = ?,
                native_session_id = ?, last_error = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        next.title,
        next.state,
        next.waitingReason,
        next.waitingPrompt,
        next.worktreePath,
        next.branch,
        next.baseCommit,
        next.harnessId,
        next.model,
        next.permissionMode,
        next.nativeSessionId,
        next.lastError,
        this.now(),
        threadId,
      );
    return this.requireThread(threadId);
  }

  /** Adds one Turn's token usage to the Thread's running totals. */
  addTokens(threadId: string, inputTokens: number, outputTokens: number): void {
    if (inputTokens <= 0 && outputTokens <= 0) return;
    this.requireThread(threadId);
    this.db
      .prepare(
        `UPDATE threads
            SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(Math.max(0, inputTokens), Math.max(0, outputTokens), this.now(), threadId);
  }

  /**
   * Removes a Thread and every row that describes it.
   *
   * All six tables are deleted in ONE SQLite transaction: a crash between the
   * statements could otherwise leave a Thread that still owns orphaned turns,
   * timeline cards, checkpoints, or permission rows — invisible in the UI but
   * still visible to a recovery sweep.
   */
  deleteThread(threadId: string): void {
    this.requireThread(threadId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of [
        "timeline_items",
        "turns",
        "subtasks",
        "checkpoints",
        "permission_requests",
      ]) {
        // `checkpoints` and `permission_requests` belong to sibling services; a
        // store constructed on its own (a unit test, a fresh DB) may not have
        // them yet, and deleting from a missing table would abort the whole
        // transaction.
        if (!tableExists(this.db, table)) continue;
        this.db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(threadId);
      }
      this.db.prepare("DELETE FROM threads WHERE id = ?").run(threadId);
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

  /* ---------------------------------------------------------------- Turns */

  createTurn(input: CreateTurnInput): TurnRecord {
    this.requireThread(input.threadId);
    const seq = this.nextTurnSeq(input.threadId);
    const id = this.idFactory();
    this.db
      .prepare(
        `INSERT INTO turns
           (id, thread_id, seq, harness_id, model, state, user_prompt, base_commit, head_commit,
            started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?, ?, NULL, ?, NULL)`,
      )
      .run(
        id,
        input.threadId,
        seq,
        input.harnessId,
        input.model ?? null,
        input.userPrompt,
        input.baseCommit,
        this.now(),
      );
    return this.requireTurn(id);
  }

  finishTurn(turnId: string, patch: FinishTurnPatch): TurnRecord {
    const existing = this.requireTurn(turnId);
    this.db
      .prepare("UPDATE turns SET state = ?, head_commit = ?, finished_at = ? WHERE id = ?")
      .run(
        patch.state,
        patch.headCommit === undefined ? existing.headCommit : patch.headCommit,
        this.now(),
        turnId,
      );
    return this.requireTurn(turnId);
  }

  getLatestTurn(threadId: string): TurnRecord | null {
    const row = this.db
      .prepare("SELECT * FROM turns WHERE thread_id = ? ORDER BY seq DESC LIMIT 1")
      .get(threadId) as TurnRow | undefined;
    return row === undefined ? null : toTurn(row);
  }

  listTurns(threadId: string): TurnRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM turns WHERE thread_id = ? ORDER BY seq ASC")
      .all(threadId) as unknown as TurnRow[];
    return rows.map(toTurn);
  }

  private requireTurn(turnId: string): TurnRecord {
    const row = this.db
      .prepare("SELECT * FROM turns WHERE id = ?")
      .get(turnId) as TurnRow | undefined;
    if (row === undefined) {
      throw new DomainError(404, "turn_not_found", `Turn not found: ${turnId}`);
    }
    return toTurn(row);
  }

  private nextTurnSeq(threadId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM turns WHERE thread_id = ?")
      .get(threadId) as { seq: number } | undefined;
    return Number(row?.seq ?? 0) + 1;
  }

  /* ------------------------------------------------------- Timeline items */

  /**
   * Appends one timeline item, auto-assigning `MAX(seq) + 1` for its Thread so
   * the timeline is totally ordered without the caller ever choosing a position.
   */
  appendItem(input: AppendTimelineItemInput): TimelineItemRecord {
    this.requireThread(input.threadId);
    const seq = this.nextItemSeq(input.threadId);
    const id = this.idFactory();
    const timestamp = this.now();
    this.db
      .prepare(
        `INSERT INTO timeline_items
           (id, thread_id, turn_id, seq, kind, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.threadId,
        input.turnId ?? null,
        seq,
        input.kind,
        JSON.stringify(input.payload),
        timestamp,
        timestamp,
      );
    return this.requireItem(id);
  }

  updateItem(id: string, payload: TimelineItemPayload): TimelineItemRecord {
    const existing = this.getItem(id);
    if (existing === null) {
      throw new DomainError(404, "timeline_item_not_found", `Timeline item not found: ${id}`);
    }
    this.db
      .prepare("UPDATE timeline_items SET payload_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(payload), this.now(), id);
    return this.requireItem(id);
  }

  getItem(id: string): TimelineItemRecord | null {
    const row = this.db
      .prepare("SELECT * FROM timeline_items WHERE id = ?")
      .get(id) as TimelineRow | undefined;
    return row === undefined ? null : toItem(row);
  }

  listItems(threadId: string): TimelineItemRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM timeline_items WHERE thread_id = ? ORDER BY seq ASC")
      .all(threadId) as unknown as TimelineRow[];
    return rows.map(toItem);
  }

  /**
   * The bounded turn tail a `fresh`/`handoff` prompt carries: the newest
   * `user_message` and `assistant_text` items, oldest first.
   *
   * `beforeSeq` lets the caller exclude the request it is about to send (and
   * anything after it), so the current message is never duplicated into the
   * context it appears in.
   */
  recentContextTurns(
    threadId: string,
    limit = 6,
    beforeSeq?: number,
  ): ContextTurn[] {
    const bounded = Math.max(0, Math.trunc(limit));
    if (bounded === 0) return [];
    const rows =
      beforeSeq === undefined
        ? (this.db
            .prepare(
              `SELECT * FROM timeline_items
                WHERE thread_id = ? AND kind IN ('user_message', 'assistant_text')
                ORDER BY seq DESC LIMIT ?`,
            )
            .all(threadId, bounded) as unknown as TimelineRow[])
        : (this.db
            .prepare(
              `SELECT * FROM timeline_items
                WHERE thread_id = ? AND kind IN ('user_message', 'assistant_text') AND seq < ?
                ORDER BY seq DESC LIMIT ?`,
            )
            .all(threadId, beforeSeq, bounded) as unknown as TimelineRow[]);
    return rows
      .map(toItem)
      .reverse()
      .map((item) => ({
        role: item.kind === "user_message" ? ("user" as const) : ("assistant" as const),
        content: textOf(item.payload),
      }))
      .filter((turn) => turn.content.trim().length > 0);
  }

  /**
   * The turns strictly OLDER than the `recentLimit` tail, oldest first.
   *
   * `recentContextTurns` carries the newest turns verbatim; everything before
   * that window is compacted into the handoff summary instead of being re-sent,
   * so the two reads must not overlap. The SQL window (`OFFSET recentLimit`)
   * makes that separation exact and cheap: no row outside the window is even
   * materialized beyond the `maxOlder` cap.
   */
  olderContextTurns(
    threadId: string,
    recentLimit: number,
    beforeSeq?: number,
    maxOlder = 12,
  ): ContextTurn[] {
    const offset = Math.max(0, Math.trunc(recentLimit));
    const bounded = Math.max(0, Math.trunc(maxOlder));
    if (bounded === 0) return [];
    const rows =
      beforeSeq === undefined
        ? (this.db
            .prepare(
              `SELECT * FROM timeline_items
                WHERE thread_id = ? AND kind IN ('user_message', 'assistant_text')
                ORDER BY seq DESC LIMIT ? OFFSET ?`,
            )
            .all(threadId, bounded, offset) as unknown as TimelineRow[])
        : (this.db
            .prepare(
              `SELECT * FROM timeline_items
                WHERE thread_id = ? AND kind IN ('user_message', 'assistant_text') AND seq < ?
                ORDER BY seq DESC LIMIT ? OFFSET ?`,
            )
            .all(threadId, beforeSeq, bounded, offset) as unknown as TimelineRow[]);
    return rows
      .map(toItem)
      .reverse()
      .map((item) => ({
        role: item.kind === "user_message" ? ("user" as const) : ("assistant" as const),
        content: textOf(item.payload),
      }))
      .filter((turn) => turn.content.trim().length > 0);
  }

  private requireItem(id: string): TimelineItemRecord {
    const item = this.getItem(id);
    if (item === null) {
      throw new DomainError(404, "timeline_item_not_found", `Timeline item not found: ${id}`);
    }
    return item;
  }

  private nextItemSeq(threadId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM timeline_items WHERE thread_id = ?")
      .get(threadId) as { seq: number } | undefined;
    return Number(row?.seq ?? 0) + 1;
  }

  /* ------------------------------------------------------------- Subtasks */

  /**
   * One atomic batch insert: a crash half-way through `delegate` must never
   * leave a partially persisted idempotency batch that a replay would treat as
   * complete while some sub-tasks are missing.
   */
  createSubtasks(inputs: readonly CreateSubtaskInput[]): SubtaskRecord[] {
    if (inputs.length === 0) return [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const created = inputs.map((input) => this.createSubtask(input));
      this.db.exec("COMMIT");
      return created;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled the transaction back.
      }
      throw error;
    }
  }

  private createSubtask(input: CreateSubtaskInput): SubtaskRecord {
    this.requireThread(input.threadId);
    const id = this.idFactory();
    this.db
      .prepare(
        `INSERT INTO subtasks
           (id, batch_id, thread_id, idempotency_key, agent_label, harness_id, objective,
            write_scope_json, run_verify, state, outcome_json, error, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, ?, NULL)`,
      )
      .run(
        id,
        input.batchId,
        input.threadId,
        input.idempotencyKey ?? null,
        input.agentLabel,
        input.harnessId,
        input.objective,
        JSON.stringify([...input.writeScope]),
        input.runVerify ? 1 : 0,
        this.now(),
      );
    return this.requireSubtask(id);
  }

  getSubtask(subtaskId: string): SubtaskRecord | null {
    const row = this.db
      .prepare("SELECT * FROM subtasks WHERE id = ?")
      .get(subtaskId) as SubtaskRow | undefined;
    return row === undefined ? null : toSubtask(row);
  }

  listSubtasks(threadId: string): SubtaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM subtasks WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(threadId) as unknown as SubtaskRow[];
    return rows.map(toSubtask);
  }

  listSubtasksByBatch(batchId: string): SubtaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM subtasks WHERE batch_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(batchId) as unknown as SubtaskRow[];
    return rows.map(toSubtask);
  }

  /**
   * The batch a replay of `idempotencyKey` in this Thread already produced, or
   * `null`. A replayed `delegate` call returns this instead of dispatching again.
   */
  findBatchByIdempotencyKey(
    threadId: string,
    idempotencyKey: string,
  ): { batchId: string; subtaskIds: string[] } | null {
    const rows = this.db
      .prepare(
        `SELECT * FROM subtasks
          WHERE thread_id = ? AND idempotency_key = ?
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all(threadId, idempotencyKey) as unknown as SubtaskRow[];
    const first = rows[0];
    if (first === undefined) return null;
    return {
      batchId: first.batch_id,
      subtaskIds: rows.filter((row) => row.batch_id === first.batch_id).map((row) => row.id),
    };
  }

  updateSubtask(subtaskId: string, patch: UpdateSubtaskPatch): SubtaskRecord {
    const existing = this.getSubtask(subtaskId);
    if (existing === null) {
      throw new DomainError(404, "subtask_not_found", `Subtask not found: ${subtaskId}`);
    }
    this.db
      .prepare(
        `UPDATE subtasks
            SET state = ?, outcome_json = ?, error = ?, finished_at = ?
          WHERE id = ?`,
      )
      .run(
        patch.state ?? existing.state,
        patch.outcome === undefined
          ? existing.outcome === null
            ? null
            : JSON.stringify(existing.outcome)
          : patch.outcome === null
            ? null
            : JSON.stringify(patch.outcome),
        patch.error === undefined ? existing.error : patch.error,
        patch.finishedAt === undefined ? existing.finishedAt : patch.finishedAt,
        subtaskId,
      );
    const updated = this.getSubtask(subtaskId);
    if (updated === null) {
      throw new DomainError(404, "subtask_not_found", `Subtask not found: ${subtaskId}`);
    }
    return updated;
  }

  /** How many subtasks of this Thread are still queued or running. */
  activeSubtaskCount(threadId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM subtasks WHERE thread_id = ? AND state IN ('queued', 'running')",
      )
      .get(threadId) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  private requireSubtask(subtaskId: string): SubtaskRecord {
    const subtask = this.getSubtask(subtaskId);
    if (subtask === null) {
      throw new DomainError(404, "subtask_not_found", `Subtask not found: ${subtaskId}`);
    }
    return subtask;
  }

  /* --------------------------------------------------------------- Search */

  /**
   * Searches one Project's Threads by title and timeline text.
   *
   * Both predicates are scoped by `project_id`, so a control session can never
   * learn about another Project's conversations through a search hit.
   */
  searchThreads(projectId: string, query: string, limit = 10): ThreadSearchHit[] {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return [];
    const bounded = Math.max(1, Math.min(20, Math.trunc(limit)));
    const pattern = `%${escapeLike(needle)}%`;

    const titleRows = this.db
      .prepare(
        `SELECT id, project_id, title, updated_at FROM threads
          WHERE project_id = ? AND lower(title) LIKE ? ESCAPE '\\'`,
      )
      .all(projectId, pattern) as unknown as {
      id: string;
      project_id: string;
      title: string;
      updated_at: string;
    }[];

    const itemRows = this.db
      .prepare(
        `SELECT t.id AS thread_id, t.project_id AS project_id, t.title AS title,
                t.updated_at AS updated_at, ti.payload_json AS payload_json
           FROM threads t
           JOIN timeline_items ti ON ti.thread_id = t.id
          WHERE t.project_id = ? AND lower(ti.payload_json) LIKE ? ESCAPE '\\'
          ORDER BY ti.seq DESC`,
      )
      .all(projectId, pattern) as unknown as {
      thread_id: string;
      project_id: string;
      title: string;
      updated_at: string;
      payload_json: string;
    }[];

    const hits = new Map<string, ThreadSearchHit>();
    for (const row of titleRows) {
      hits.set(row.id, {
        threadId: row.id,
        projectId: row.project_id,
        title: row.title,
        snippet: row.title,
        updatedAt: row.updated_at,
      });
    }
    for (const row of itemRows) {
      const existing = hits.get(row.thread_id);
      const snippet = snippetAround(textOfJson(row.payload_json), needle);
      if (existing === undefined) {
        hits.set(row.thread_id, {
          threadId: row.thread_id,
          projectId: row.project_id,
          title: row.title,
          snippet,
          updatedAt: row.updated_at,
        });
      } else if (existing.snippet === existing.title) {
        // A timeline hit is more informative than the bare title.
        hits.set(row.thread_id, { ...existing, snippet });
      }
    }

    return [...hits.values()]
      .sort(
        (left, right) =>
          right.updatedAt.localeCompare(left.updatedAt) ||
          left.threadId.localeCompare(right.threadId),
      )
      .slice(0, bounded);
  }

  /* ------------------------------------------------------------- Recovery */

  /**
   * Clears every state a previous Daemon lifetime left behind (`control-plane.md`
   * §5): no Thread may stay `running`, no Turn may stay unfinished, and no
   * Subtask may stay queued once the process that would run it is gone.
   */
  recoverInterrupted(): { threads: number; turns: number; subtasks: number } {
    const runningThreads = this.db
      .prepare("SELECT id FROM threads WHERE state = 'running'")
      .all() as unknown as { id: string }[];
    for (const thread of runningThreads) {
      this.appendItem({
        threadId: thread.id,
        turnId: null,
        kind: "system_note",
        payload: {
          level: "info",
          message: "Daemon restarted; previous run interrupted",
        },
      });
      this.db
        .prepare("UPDATE threads SET state = 'idle', updated_at = ? WHERE id = ?")
        .run(this.now(), thread.id);
    }

    // The Timeline is a projection of the same sub-task rows: marking the rows
    // cancelled without the cards would leave the UI showing a `running`
    // sub-task card for a worker that no longer exists after the restart.
    const staleSubtasks = this.db
      .prepare("SELECT id FROM subtasks WHERE state IN ('queued', 'running')")
      .all() as unknown as { id: string }[];
    if (staleSubtasks.length > 0) {
      const stale = new Set(staleSubtasks.map((row) => row.id));
      const items = this.db
        .prepare("SELECT id, payload_json FROM timeline_items WHERE kind = 'subtask'")
        .all() as unknown as { id: string; payload_json: string }[];
      for (const item of items) {
        let payload: unknown;
        try {
          payload = JSON.parse(item.payload_json);
        } catch {
          continue;
        }
        if (typeof payload !== "object" || payload === null) continue;
        const record = payload as Record<string, unknown>;
        const subtaskId = record["subtaskId"];
        if (typeof subtaskId !== "string" || !stale.has(subtaskId)) continue;
        this.db
          .prepare(
            "UPDATE timeline_items SET payload_json = ?, updated_at = ? WHERE id = ?",
          )
          .run(
            JSON.stringify({
              ...record,
              state: "cancelled",
              error:
                record["error"] ??
                "The Daemon restarted before this sub-task finished",
            }),
            this.now(),
            item.id,
          );
      }
    }

    const turns = this.db
      .prepare("UPDATE turns SET state = 'interrupted', finished_at = ? WHERE state = 'running'")
      .run(this.now());
    const subtasks = this.db
      .prepare("UPDATE subtasks SET state = 'cancelled', finished_at = ? WHERE state IN ('queued', 'running')")
      .run(this.now());

    return {
      threads: runningThreads.length,
      turns: Number(turns.changes),
      subtasks: Number(subtasks.changes),
    };
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/** Whether a store opened a sibling service's table yet. */
function tableExists(db: DatabaseSync, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

function textOf(payload: TimelineItemPayload): string {
  const record = payload as unknown as Record<string, unknown>;
  const text = record["text"];
  const message = record["message"];
  if (typeof text === "string") return text;
  if (typeof message === "string") return message;
  return "";
}

function textOfJson(json: string): string {
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed === "object" && parsed !== null) {
      return textOf(parsed as TimelineItemPayload);
    }
  } catch {
    // An unreadable payload has no text to quote.
  }
  return "";
}

function snippetAround(text: string, needle: string): string {
  const normalized = text.toLowerCase();
  const index = normalized.indexOf(needle);
  if (index < 0) return text.slice(0, SEARCH_SNIPPET_RADIUS * 2).trim();
  const start = Math.max(0, index - SEARCH_SNIPPET_RADIUS);
  const end = Math.min(text.length, index + needle.length + SEARCH_SNIPPET_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}

function toThread(row: ThreadRow): ThreadRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    state: row.state as ThreadState,
    waitingReason: (row.waiting_reason as WaitingReason | null) ?? null,
    waitingPrompt: row.waiting_prompt,
    workspaceMode: row.workspace_mode as WorkspaceMode,
    worktreePath: row.worktree_path,
    branch: row.branch,
    baseCommit: row.base_commit,
    harnessId: row.harness_id as HarnessId,
    model: row.model,
    permissionMode: row.permission_mode as AgentPermissionMode,
    nativeSessionId: row.native_session_id,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toTurn(row: TurnRow): TurnRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    seq: Number(row.seq),
    harnessId: row.harness_id as HarnessId,
    model: row.model,
    state: row.state as TurnState,
    userPrompt: row.user_prompt,
    baseCommit: row.base_commit,
    headCommit: row.head_commit,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function toItem(row: TimelineRow): TimelineItemRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    seq: Number(row.seq),
    kind: row.kind as TimelineItemKind,
    payload: JSON.parse(row.payload_json) as TimelineItemPayload,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toSubtask(row: SubtaskRow): SubtaskRecord {
  return {
    id: row.id,
    batchId: row.batch_id,
    threadId: row.thread_id,
    idempotencyKey: row.idempotency_key,
    agentLabel: row.agent_label,
    harnessId: row.harness_id as HarnessId,
    objective: row.objective,
    writeScope: parseStringArray(row.write_scope_json),
    runVerify: Number(row.run_verify) === 1,
    state: row.state as SubtaskState,
    outcome: parseOutcome(row.outcome_json),
    error: row.error,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

function parseStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) {
      return parsed.filter((entry): entry is string => typeof entry === "string");
    }
  } catch {
    // A row written by an older build stores no usable scope.
  }
  return [];
}

function parseOutcome(json: string | null): SubtaskOutcome | null {
  if (json === null) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as SubtaskOutcome;
    }
  } catch {
    // An unreadable outcome is reported as "no structured outcome".
  }
  return null;
}
