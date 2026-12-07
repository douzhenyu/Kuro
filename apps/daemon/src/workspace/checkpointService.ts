import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { DomainError } from "@kuro/core";
import type { CheckpointRecord } from "@kuro/core";
import {
  DISABLED_HOOKS_PATH,
  git,
  gitHead,
} from "../kernel/git/index.ts";
import type { WorktreeManager } from "./worktreeManager.ts";

/**
 * Turn-level code snapshots (`control-plane.md` §3.1, §5).
 *
 * A checkpoint is deliberately NOT a stash, an index snapshot, or a full tree
 * copy: it is a pair of commits (`baseCommit..headCommit`) in the Thread's own
 * checkout. That makes "revert this turn" a plain `reset --hard`, keeps the user's
 * primary checkout untouched, and lets the Diff panel ask the same Git the same
 * question.
 *
 * Capturing commits the turn's pending edits first, so a checkpoint always
 * describes real, reproducible repository state rather than dirty files.
 */

export class CheckpointNotFoundError extends DomainError {
  constructor(checkpointId: string) {
    super(404, "checkpoint_not_found", `Checkpoint not found: ${checkpointId}`);
  }
}

const CHECKPOINTS_DDL = `
  CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    head_commit TEXT NOT NULL,
    files_changed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS checkpoints_thread ON checkpoints (thread_id, created_at);
`;

export interface CaptureCheckpointInput {
  threadId: string;
  turnId: string;
  /** The Thread's checkout (never the Project's primary checkout). */
  cwd: string;
  /** The commit the Turn started from. */
  baseCommit: string;
  worktrees: WorktreeManager;
}

export interface RestoreCheckpointInput {
  threadId: string;
  checkpointId: string;
  cwd: string;
}

export interface CheckpointServiceOptions {
  now?: () => string;
  idFactory?: () => string;
}

interface CheckpointRow {
  id: string;
  thread_id: string;
  turn_id: string;
  base_commit: string;
  head_commit: string;
  files_changed: number;
  created_at: string;
}

export class CheckpointService {
  private readonly db: DatabaseSync;
  private readonly now: () => string;
  private readonly idFactory: () => string;

  constructor(db: DatabaseSync, options: CheckpointServiceOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.db.exec(CHECKPOINTS_DDL);
  }

  /**
   * Snapshots one Turn's code.
   *
   * Returns `null` when the Turn produced no code change at all — a pure
   * conversation turn must not add a checkpoint item to the timeline, and the
   * Diff panel would have nothing to show for it.
   */
  async capture(input: CaptureCheckpointInput): Promise<CheckpointRecord | null> {
    await input.worktrees.checkpointCommit(
      input.cwd,
      `chore(kuro): checkpoint turn ${input.turnId}`,
    );
    const headCommit = await gitHead(input.cwd);
    if (headCommit === null || headCommit === input.baseCommit) return null;

    const changed = await git(
      input.cwd,
      ["diff", "--name-only", `${input.baseCommit}..${headCommit}`],
    ).catch(() => "");
    const filesChanged = changed
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0).length;

    const record: CheckpointRecord = {
      id: this.idFactory(),
      threadId: input.threadId,
      turnId: input.turnId,
      baseCommit: input.baseCommit,
      headCommit,
      filesChanged,
      createdAt: this.now(),
    };
    this.db
      .prepare(
        `INSERT INTO checkpoints
           (id, thread_id, turn_id, base_commit, head_commit, files_changed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.threadId,
        record.turnId,
        record.baseCommit,
        record.headCommit,
        record.filesChanged,
        record.createdAt,
      );
    return record;
  }

  /** Every checkpoint of one Thread, oldest first. */
  list(threadId: string): CheckpointRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC",
      )
      .all(threadId) as unknown as CheckpointRow[];
    return rows.map(toRecord);
  }

  get(checkpointId: string): CheckpointRecord | null {
    const row = this.db
      .prepare("SELECT * FROM checkpoints WHERE id = ?")
      .get(checkpointId) as CheckpointRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  /**
   * Puts the checkout back exactly at the checkpoint's `headCommit`.
   *
   * `reset --hard` alone would leave the turn's untracked files behind and the
   * next diff would still show them, so `clean -fd` follows it. Both run with
   * hooks disabled: a repository's `post-checkout` hook must never execute
   * because a user asked to revert.
   */
  async restore(input: RestoreCheckpointInput): Promise<CheckpointRecord> {
    const checkpoint = this.get(input.checkpointId);
    // A checkpoint from ANOTHER Thread is indistinguishable from a missing one:
    // reporting the difference would leak another Thread's ids.
    if (checkpoint === null || checkpoint.threadId !== input.threadId) {
      throw new CheckpointNotFoundError(input.checkpointId);
    }
    await git(input.cwd, [
      "-c",
      DISABLED_HOOKS_PATH,
      "reset",
      "--hard",
      checkpoint.headCommit,
    ]);
    await git(input.cwd, ["-c", DISABLED_HOOKS_PATH, "clean", "-fd"]);
    return checkpoint;
  }
}

function toRecord(row: CheckpointRow): CheckpointRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    baseCommit: row.base_commit,
    headCommit: row.head_commit,
    filesChanged: Number(row.files_changed),
    createdAt: row.created_at,
  };
}
