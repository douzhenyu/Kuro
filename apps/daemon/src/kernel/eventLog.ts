import type { DatabaseSync } from "node:sqlite";
import type { RealtimeEventRecord, RealtimeEventType } from "@kuro/core";

/**
 * The globally ordered, append-only event log (`control-plane.md` §5, §6.2).
 *
 * Every domain mutation is written here first and only then published, so the
 * Desktop's deterministic reducer can rebuild its whole state from one `seq`
 * cursor. Two concerns live in this one module because they must stay in
 * lockstep:
 *
 * 1. SQLite durability, so a WebView refresh or a Daemon restart replays every
 *    event a client missed;
 * 2. an in-process Pub/Sub fan-out, so a live `/ws` client sees an event the
 *    moment it is committed instead of polling.
 *
 * The bus never replaces the table: a subscriber that dies, a socket that
 * drops, or a listener that throws can only lose its own delivery. Nothing here
 * knows about HTTP, WebSocket frames, or any domain aggregate.
 */

/** How many rows `replay()` returns when the caller does not ask for a bound. */
export const DEFAULT_REPLAY_LIMIT = 500;

/**
 * The largest reconnect backlog the WebSocket gateway replays inline. A client
 * that missed more than this receives an explicit `replay_gap` and refreshes
 * over HTTP instead of silently losing the events beyond a 500-row page.
 */
export const MAX_REPLAY_BACKLOG = 2_000;

export interface EventLogOptions {
  /** Injectable clock, so a deterministic test can pin `createdAt`. */
  now?: () => string;
  /**
   * When set, every append keeps at most this many rows by pruning the oldest.
   * `0`/`undefined` keeps everything: bounding disk growth is an explicit
   * operational choice, never a silent default.
   */
  maxRetained?: number;
}

/** The answer to one reconnect attempt. */
export type EventReplayResult =
  | { kind: "events"; events: RealtimeEventRecord[] }
  | { kind: "gap"; oldestSeq: number; latestSeq: number };

type EventListener = (event: RealtimeEventRecord) => void;

interface EventRow {
  seq: number;
  thread_id: string | null;
  type: string;
  payload_json: string;
  created_at: string;
}

const EVENTS_DDL = `
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_thread_seq ON events (thread_id, seq);
`;

export class EventLog {
  private readonly db: DatabaseSync;
  private readonly now: () => string;
  private readonly maxRetained: number;
  private readonly listeners = new Set<EventListener>();

  constructor(db: DatabaseSync, options: EventLogOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date().toISOString());
    this.maxRetained = Math.max(0, options.maxRetained ?? 0);
    this.db.exec(EVENTS_DDL);
  }

  /**
   * Appends one event and publishes it to every live subscriber synchronously.
   *
   * Listeners are notified only AFTER the row is committed, so a subscriber can
   * never observe an event that a crash would lose. A throwing listener is
   * swallowed: one broken socket must never stop the other subscribers, and it
   * must never fail the domain mutation that produced the event.
   */
  append(
    threadId: string | null,
    type: RealtimeEventType,
    payload: Record<string, unknown>,
  ): RealtimeEventRecord {
    const createdAt = this.now();
    const result = this.db
      .prepare(
        "INSERT INTO events (thread_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(threadId, type, JSON.stringify(payload), createdAt);

    const record: RealtimeEventRecord = {
      seq: Number(result.lastInsertRowid),
      threadId,
      type,
      payload,
      createdAt,
    };

    if (this.maxRetained > 0) this.prune(this.maxRetained);

    for (const listener of [...this.listeners]) {
      try {
        listener(record);
      } catch {
        // A broken subscriber only loses its own delivery.
      }
    }
    return record;
  }

  /** The newest committed `seq`, or `0` when the log is empty. */
  latestSeq(): number {
    return this.readBoundary("MAX");
  }

  /** The oldest retained `seq`, or `0` when the log is empty. */
  oldestSeq(): number {
    return this.readBoundary("MIN");
  }

  /**
   * Everything after `afterSeq`, for a client that reconnects with the newest
   * cursor it had.
   *
   * A `gap` means the requested cursor is older than what pruning retained: the
   * client cannot patch its state incrementally and must refresh over HTTP.
   * `afterSeq: 0` is a first connection and never reports a gap.
   */
  replay(afterSeq: number, limit = DEFAULT_REPLAY_LIMIT): EventReplayResult {
    const oldestSeq = this.oldestSeq();
    const latestSeq = this.latestSeq();
    if (latestSeq === 0) return { kind: "events", events: [] };
    if (afterSeq > 0 && afterSeq + 1 < oldestSeq) {
      return { kind: "gap", oldestSeq, latestSeq };
    }
    const requested = Math.max(1, Math.trunc(limit));
    const rows = this.db
      .prepare(
        "SELECT seq, thread_id, type, payload_json, created_at FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
      )
      .all(afterSeq, requested) as unknown as EventRow[];
    return { kind: "events", events: rows.map(toRecord) };
  }

  /**
   * Keeps at most `keepLatest` rows, oldest first out. Returns how many rows
   * were deleted.
   *
   * Deletion is by `seq` boundary rather than by row offset so a `replay` that
   * runs concurrently can only ever see a smaller retained window, never a
   * hole in the middle of it.
   */
  prune(keepLatest: number): number {
    const keep = Math.max(0, Math.trunc(keepLatest));
    const boundary = this.db
      .prepare("SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?")
      .get(keep) as { seq: number } | undefined;
    if (boundary === undefined) return 0;
    const result = this.db
      .prepare("DELETE FROM events WHERE seq <= ?")
      .run(boundary.seq);
    return Number(result.changes);
  }

  /** Observes every future append; the disposer is idempotent. */
  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Drops every row and every subscriber (a fresh Daemon lifetime). */
  clear(): void {
    this.db.exec("DELETE FROM events");
    this.listeners.clear();
  }

  private readBoundary(which: "MIN" | "MAX"): number {
    const row = this.db
      .prepare(`SELECT ${which}(seq) AS seq FROM events`)
      .get() as { seq: number | null } | undefined;
    const seq = row?.seq ?? null;
    return typeof seq === "number" ? seq : 0;
  }
}

function toRecord(row: EventRow): RealtimeEventRecord {
  return {
    seq: Number(row.seq),
    threadId: row.thread_id ?? null,
    type: row.type as RealtimeEventType,
    payload: parsePayload(row.payload_json),
    createdAt: row.created_at,
  };
}

function parsePayload(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A row written by an older build is still readable as an empty payload.
  }
  return {};
}
