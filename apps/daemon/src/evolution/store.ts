import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { EvolutionDelta, EvolutionOrigin, EvolutionRecord, EvolutionSignal, EvolutionStatus } from "@kuro/core";

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS evolutions_v2 (id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, project_id TEXT NOT NULL,
  target_path TEXT NOT NULL, title TEXT NOT NULL, signal TEXT NOT NULL, delta_json TEXT NOT NULL,
  commit_hash TEXT NOT NULL, status TEXT NOT NULL, revert_commit TEXT, rollback_reason TEXT,
  applied_at TEXT NOT NULL, reverted_at TEXT);
CREATE INDEX IF NOT EXISTS evolutions_v2_project ON evolutions_v2 (project_id, applied_at);
CREATE INDEX IF NOT EXISTS evolutions_v2_status ON evolutions_v2 (status, applied_at);`;

interface EvolutionRow {
  id: string; mission_id: string; project_id: string; target_path: string; title: string;
  signal: string; delta_json: string; commit_hash: string; status: string;
  revert_commit: string | null; rollback_reason: string | null;
  applied_at: string; reverted_at: string | null;
}

export interface CreateEvolutionV2Input {
  id?: string;
  missionId: string;
  projectId: string;
  targetPath: string;
  title: string;
  signal: EvolutionSignal;
  delta: EvolutionDelta;
  commitHash: string;
  appliedAt: string;
}

/** An Evolution row the store cannot find. */
export class EvolutionNotFoundError extends Error {
  readonly evolutionId: string;
  constructor(evolutionId: string) {
    super(`Evolution not found: ${evolutionId}`);
    this.name = "EvolutionNotFoundError";
    this.evolutionId = evolutionId;
  }
}

/** An Evolution that is not (or no longer) revertible. */
export class EvolutionNotRevertibleError extends Error {
  readonly evolutionId: string;
  readonly status: EvolutionStatus;
  constructor(evolutionId: string, status: EvolutionStatus) {
    super(`Evolution ${evolutionId} is ${status} and cannot be reverted`);
    this.name = "EvolutionNotRevertibleError";
    this.evolutionId = evolutionId;
    this.status = status;
  }
}

/**
 * The durable Evolution ledger (`evolutions_v2`, ADR-0005). An Evolution names a
 * real Home Repo commit and outlives the Mission that produced it; the table has
 * no foreign key to runtime state, so a fresh `state.db` still lists history.
 */
export class EvolutionStoreV2 {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(SCHEMA_V2);
  }

  create(input: CreateEvolutionV2Input): EvolutionRecord {
    const id = input.id ?? randomUUID();
    this.db.prepare(
      `INSERT INTO evolutions_v2 (id, mission_id, project_id, target_path, title, signal, delta_json,
         commit_hash, status, applied_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?)`,
    ).run(
      id, input.missionId, input.projectId, input.targetPath, input.title, input.signal,
      JSON.stringify(input.delta), input.commitHash, input.appliedAt,
    );
    return this.require(id);
  }

  get(evolutionId: string): EvolutionRecord | null {
    const row = this.db.prepare("SELECT * FROM evolutions_v2 WHERE id = ?").get(evolutionId) as EvolutionRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  list(missionId?: string): EvolutionRecord[] {
    const rows = (missionId === undefined
      ? this.db.prepare("SELECT * FROM evolutions_v2 ORDER BY applied_at, rowid").all()
      : this.db.prepare("SELECT * FROM evolutions_v2 WHERE mission_id = ? ORDER BY applied_at, rowid").all(missionId)) as unknown as EvolutionRow[];
    return rows.map(toRecord);
  }

  listApplied(projectId?: string): EvolutionRecord[] {
    const rows = (projectId === undefined
      ? this.db.prepare("SELECT * FROM evolutions_v2 WHERE status = 'applied' ORDER BY applied_at DESC, rowid DESC").all()
      : this.db.prepare("SELECT * FROM evolutions_v2 WHERE status = 'applied' AND project_id = ? ORDER BY applied_at DESC, rowid DESC").all(projectId)) as unknown as EvolutionRow[];
    return rows.map(toRecord);
  }

  /** The number of Evolutions applied since an inclusive ISO timestamp. */
  countAppliedSince(sinceIso: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS total FROM evolutions_v2 WHERE applied_at >= ?").get(sinceIso) as { total: number };
    return Number(row.total);
  }

  markReverted(
    evolutionId: string,
    input: { status: "reverted" | "auto-reverted"; revertCommit: string; rollbackReason: string; revertedAt: string },
  ): EvolutionRecord {
    const current = this.require(evolutionId);
    if (current.status !== "applied") throw new EvolutionNotRevertibleError(evolutionId, current.status);
    this.db.prepare(
      "UPDATE evolutions_v2 SET status = ?, revert_commit = ?, rollback_reason = ?, reverted_at = ? WHERE id = ?",
    ).run(input.status, input.revertCommit, input.rollbackReason, input.revertedAt, evolutionId);
    return this.require(evolutionId);
  }

  require(evolutionId: string): EvolutionRecord {
    const record = this.get(evolutionId);
    if (record === null) throw new EvolutionNotFoundError(evolutionId);
    return record;
  }
}

function toRecord(row: EvolutionRow): EvolutionRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    projectId: row.project_id,
    targetPath: row.target_path,
    title: row.title,
    signal: row.signal as EvolutionSignal,
    delta: JSON.parse(row.delta_json) as EvolutionDelta,
    commitHash: row.commit_hash,
    status: row.status as EvolutionStatus,
    revertCommit: row.revert_commit,
    rollbackReason: row.rollback_reason,
    origin: originOf(row.mission_id),
    appliedAt: row.applied_at,
    revertedAt: row.reverted_at,
  };
}

/** An onboarding seed is never auto-rolled back by post-Mission friction. */
function originOf(missionId: string): EvolutionOrigin {
  return missionId === "onboarding" ? "onboarding" : "reflection";
}
