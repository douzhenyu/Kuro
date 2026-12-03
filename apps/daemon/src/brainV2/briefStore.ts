import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  applyBriefPatch,
  MissionBriefCasConflictError,
  type MissionArtifactV2,
  type MissionBriefPatchV2,
  type MissionBriefV2,
  type MissionSearchHit,
} from "@kuro/core";

/** A brief update addressed to a Mission that has no brief yet. */
export class MissionBriefNotFoundError extends Error {
  readonly missionId: string;
  constructor(missionId: string) {
    super(`Mission brief not found: ${missionId}`);
    this.name = "MissionBriefNotFoundError";
    this.missionId = missionId;
  }
}

/** A Mission brief with an already-used id. */
export class MissionBriefExistsError extends Error {
  readonly missionId: string;
  constructor(missionId: string) {
    super(`Mission brief already exists: ${missionId}`);
    this.name = "MissionBriefExistsError";
    this.missionId = missionId;
  }
}

export interface ContextProvenanceV2Record {
  id: string;
  missionId: string;
  runId: string;
  agentId: string;
  homeCommit: string | null;
  includedRuleIds: string[];
  demotedRuleIds: string[];
  catalogedPaths: string[];
  fetchedTargets: string[];
  staticPrefixHash: string;
  createdAt: string;
}

export interface MissionBriefArchiveV2Record {
  id: number;
  missionId: string;
  kind: "decision" | "rejected" | "artifact";
  payload: string | MissionArtifactV2;
  archivedAt: string;
}

export interface RecordProvenanceInput {
  missionId: string;
  runId: string;
  agentId: string;
  homeCommit: string | null;
  includedRuleIds: readonly string[];
  demotedRuleIds: readonly string[];
  catalogedPaths: readonly string[];
  staticPrefixHash: string;
  now?: string;
}

export interface SearchMissionsQuery {
  projectId: string;
  query: string;
  files?: readonly string[];
  limit?: number;
}

export interface BriefStoreV2Options {
  now?: () => string;
}

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS mission_briefs_v2 (mission_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
  version INTEGER NOT NULL, goal TEXT NOT NULL, acceptance_criteria TEXT NOT NULL, constraints TEXT NOT NULL,
  decisions TEXT NOT NULL, rejected TEXT NOT NULL, verification TEXT, artifacts TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mission_briefs_v2_project ON mission_briefs_v2 (project_id);
CREATE TABLE IF NOT EXISTS mission_brief_archive_v2 (id INTEGER PRIMARY KEY AUTOINCREMENT, mission_id TEXT NOT NULL,
  kind TEXT NOT NULL, payload TEXT NOT NULL, archived_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mission_brief_archive_v2_mission ON mission_brief_archive_v2 (mission_id, id);
CREATE VIRTUAL TABLE IF NOT EXISTS mission_briefs_fts USING fts5(mission_id UNINDEXED, project_id UNINDEXED,
  goal, decisions, rejected, artifact_paths, summary_text);
CREATE TABLE IF NOT EXISTS context_provenance_v2 (id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL, home_commit TEXT, included_rule_ids_json TEXT NOT NULL, demoted_rule_ids_json TEXT NOT NULL,
  cataloged_paths_json TEXT NOT NULL, fetched_targets_json TEXT NOT NULL, static_prefix_hash TEXT NOT NULL,
  created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS context_provenance_v2_mission ON context_provenance_v2 (mission_id, created_at);
`;

interface BriefRow {
  mission_id: string; project_id: string; version: number; goal: string; acceptance_criteria: string;
  constraints: string; decisions: string; rejected: string; verification: string | null;
  artifacts: string; updated_at: string;
}

interface FtsRow extends BriefRow { artifact_paths: string; summary_text: string; rank: number }

interface ProvenanceRow {
  id: string; mission_id: string; run_id: string; agent_id: string; home_commit: string | null;
  included_rule_ids_json: string; demoted_rule_ids_json: string; cataloged_paths_json: string;
  fetched_targets_json: string; static_prefix_hash: string; created_at: string;
}

/**
 * SQLite-backed Brain v2 memory (`brain-v2.md` §3.2, §5.1): the CAS-versioned
 * Mission Brief, its rolling archive, the FTS5 mission index, and context
 * provenance. It reuses the runtime store's connection, so one file has one
 * owner, and every table is created idempotently.
 */
export class BriefStoreV2 {
  private readonly db: DatabaseSync;
  private readonly now: () => string;

  constructor(db: DatabaseSync, options: BriefStoreV2Options = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date().toISOString());
    this.db.exec(SCHEMA_V2);
  }

  getBrief(missionId: string): MissionBriefV2 | null {
    const row = this.db.prepare("SELECT * FROM mission_briefs_v2 WHERE mission_id = ?").get(missionId) as
      | BriefRow
      | undefined;
    return row === undefined ? null : toBrief(row);
  }

  /** Creates the v1 brief of a Mission and indexes it for retrieval. */
  createBrief(input: {
    missionId: string; projectId: string; goal: string; acceptanceCriteria?: readonly string[];
    constraints?: readonly string[]; verification?: string | null;
  }): MissionBriefV2 {
    if (this.getBrief(input.missionId) !== null) throw new MissionBriefExistsError(input.missionId);
    const brief: MissionBriefV2 = {
      missionId: input.missionId, projectId: input.projectId, version: 1, goal: input.goal,
      acceptanceCriteria: dedupe(input.acceptanceCriteria ?? []), constraints: dedupe(input.constraints ?? []),
      decisions: [], rejected: [], verification: input.verification ?? null, artifacts: [], updatedAt: this.now(),
    };
    this.writeBrief(brief);
    this.refreshFts(brief);
    return brief;
  }

  /**
   * Applies one append-only patch under a version check. Overflow entries land
   * in the archive table and the FTS row is rebuilt in the same savepoint, so a
   * reader never sees a brief whose index disagrees with it.
   */
  updateBriefCas(missionId: string, expectedVersion: number, patch: MissionBriefPatchV2): MissionBriefV2 {
    const savepoint = "mission_brief_cas_v2";
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const current = this.getBrief(missionId);
      if (current === null) throw new MissionBriefNotFoundError(missionId);
      if (current.version !== expectedVersion) {
        throw new MissionBriefCasConflictError(missionId, expectedVersion, current.version);
      }
      const { next, overflow } = applyBriefPatch(current, patch, this.now());
      this.writeBrief(next);
      const archive = this.db.prepare(
        "INSERT INTO mission_brief_archive_v2 (mission_id, kind, payload, archived_at) VALUES (?, ?, ?, ?)",
      );
      for (const item of overflow) {
        archive.run(missionId, item.kind, JSON.stringify(item.payload), next.updatedAt);
      }
      this.refreshFts(next);
      this.db.exec(`RELEASE ${savepoint}`);
      return next;
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO ${savepoint}`);
        this.db.exec(`RELEASE ${savepoint}`);
      } catch {
        // SQLite may already have released the savepoint on a hard error.
      }
      throw error;
    }
  }

  /**
   * Full-text search over THIS Project's briefs only. The query is quoted into
   * literal FTS5 terms, so `src/auth.ts` or `foo-bar` can never be read as an
   * operator; CJK (which FTS5 indexes as one long token) falls back to an
   * escaped `LIKE` substring scan.
   */
  searchMissions(query: SearchMissionsQuery): MissionSearchHit[] {
    const limit = Math.min(Math.max(query.limit ?? 10, 1), 20);
    const files = (query.files ?? []).map(normalizePath).filter(Boolean);
    const terms = ftsTerms(query.query);
    const rows = terms.length === 0 ? [] : (this.db.prepare(
      `SELECT b.*, f.artifact_paths AS artifact_paths, f.summary_text AS summary_text, bm25(mission_briefs_fts) AS rank
         FROM mission_briefs_fts f JOIN mission_briefs_v2 b ON b.mission_id = f.mission_id
        WHERE mission_briefs_fts MATCH ? AND b.project_id = ? ORDER BY rank LIMIT ?`,
    ).all(terms.join(" OR "), query.projectId, limit) as unknown as FtsRow[]);
    if (rows.length > 0) {
      return rows
        .map((row) => toSearchHit(toBrief(row), row.artifact_paths, files, 1 - row.rank))
        .sort((a, b) => b.score - a.score);
    }
    const like = `%${escapeLike(query.query.trim())}%`;
    const fallback = this.db.prepare(
      `SELECT b.*, f.artifact_paths AS artifact_paths, f.summary_text AS summary_text
         FROM mission_briefs_v2 b JOIN mission_briefs_fts f ON f.mission_id = b.mission_id
        WHERE b.project_id = ?
          AND (b.goal LIKE ? ESCAPE '\\' OR b.decisions LIKE ? ESCAPE '\\' OR b.rejected LIKE ? ESCAPE '\\'
            OR f.artifact_paths LIKE ? ESCAPE '\\' OR f.summary_text LIKE ? ESCAPE '\\')
        ORDER BY b.updated_at DESC LIMIT ?`,
    ).all(query.projectId, like, like, like, like, like, limit) as unknown as FtsRow[];
    return fallback
      .map((row) => toSearchHit(toBrief(row), row.artifact_paths, files, 0.5))
      .sort((a, b) => b.score - a.score);
  }

  /** Records one compiled context so a regression can be attributed later. */
  recordProvenance(input: RecordProvenanceInput): ContextProvenanceV2Record {
    const record: ContextProvenanceV2Record = {
      id: randomUUID(), missionId: input.missionId, runId: input.runId, agentId: input.agentId,
      homeCommit: input.homeCommit, includedRuleIds: [...input.includedRuleIds],
      demotedRuleIds: [...input.demotedRuleIds], catalogedPaths: [...input.catalogedPaths],
      fetchedTargets: [], staticPrefixHash: input.staticPrefixHash, createdAt: input.now ?? this.now(),
    };
    this.db.prepare(
      `INSERT INTO context_provenance_v2 (id, mission_id, run_id, agent_id, home_commit, included_rule_ids_json,
         demoted_rule_ids_json, cataloged_paths_json, fetched_targets_json, static_prefix_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id, record.missionId, record.runId, record.agentId, record.homeCommit,
      JSON.stringify(record.includedRuleIds), JSON.stringify(record.demotedRuleIds),
      JSON.stringify(record.catalogedPaths), JSON.stringify(record.fetchedTargets),
      record.staticPrefixHash, record.createdAt,
    );
    return record;
  }

  /** Appends one audited on-demand fetch (`read_context`). */
  recordFetchedTarget(provenanceId: string, target: string): ContextProvenanceV2Record | null {
    const record = this.getProvenance(provenanceId);
    if (record === null) return null;
    if (!record.fetchedTargets.includes(target)) {
      record.fetchedTargets.push(target);
      this.db
        .prepare("UPDATE context_provenance_v2 SET fetched_targets_json = ? WHERE id = ?")
        .run(JSON.stringify(record.fetchedTargets), provenanceId);
    }
    return record;
  }

  /** Every compiled context of one Mission, oldest first. */
  listProvenance(missionId: string): ContextProvenanceV2Record[] {
    const rows = this.db.prepare(
      "SELECT * FROM context_provenance_v2 WHERE mission_id = ? ORDER BY created_at",
    ).all(missionId) as unknown as ProvenanceRow[];
    return rows.map(toProvenance);
  }

  getProvenance(provenanceId: string): ContextProvenanceV2Record | null {
    const row = this.db.prepare("SELECT * FROM context_provenance_v2 WHERE id = ?").get(provenanceId) as
      | ProvenanceRow
      | undefined;
    return row === undefined ? null : toProvenance(row);
  }

  /** Every rolling-cap overflow entry of a Mission, oldest first. */
  listArchive(missionId: string): MissionBriefArchiveV2Record[] {
    const rows = this.db.prepare(
      "SELECT id, mission_id, kind, payload, archived_at FROM mission_brief_archive_v2 WHERE mission_id = ? ORDER BY id ASC",
    ).all(missionId) as unknown as Array<{ id: number; mission_id: string; kind: string; payload: string; archived_at: string }>;
    return rows.map((row) => ({
      id: row.id, missionId: row.mission_id, kind: row.kind as MissionBriefArchiveV2Record["kind"],
      payload: JSON.parse(row.payload) as string | MissionArtifactV2, archivedAt: row.archived_at,
    }));
  }

  private writeBrief(brief: MissionBriefV2): void {
    this.db.prepare(
      `INSERT INTO mission_briefs_v2 (mission_id, project_id, version, goal, acceptance_criteria, constraints,
         decisions, rejected, verification, artifacts, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(mission_id) DO UPDATE SET version = excluded.version, goal = excluded.goal,
         acceptance_criteria = excluded.acceptance_criteria, constraints = excluded.constraints,
         decisions = excluded.decisions, rejected = excluded.rejected, verification = excluded.verification,
         artifacts = excluded.artifacts, updated_at = excluded.updated_at`,
    ).run(
      brief.missionId, brief.projectId, brief.version, brief.goal, JSON.stringify(brief.acceptanceCriteria),
      JSON.stringify(brief.constraints), JSON.stringify(brief.decisions), JSON.stringify(brief.rejected),
      brief.verification, JSON.stringify(brief.artifacts), brief.updatedAt,
    );
  }

  /** Replaces the Mission's FTS row so the index always matches the brief. */
  private refreshFts(brief: MissionBriefV2): void {
    this.db.prepare("DELETE FROM mission_briefs_fts WHERE mission_id = ?").run(brief.missionId);
    this.db.prepare(
      `INSERT INTO mission_briefs_fts (mission_id, project_id, goal, decisions, rejected, artifact_paths, summary_text)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      brief.missionId,
      brief.projectId,
      brief.goal,
      brief.decisions.join("\n"),
      brief.rejected.join("\n"),
      unique(brief.artifacts.flatMap((artifact) => artifact.paths)).join("\n"),
      [brief.goal, brief.verification ?? "", ...brief.decisions, ...brief.rejected,
        ...brief.artifacts.map((artifact) => `${artifact.role}: ${artifact.summary}`),
      ].map((entry) => entry.trim()).filter((entry) => entry.length > 0).join("\n"),
    );
  }
}

/** The human-readable rendering of a Mission Brief for `read_context`. */
export function renderMissionBriefV2(brief: MissionBriefV2): string {
  return [
    `# Mission Brief ${brief.missionId}`,
    "",
    `Project: ${brief.projectId}`,
    `Version: ${brief.version}`,
    `Updated: ${brief.updatedAt}`,
    "",
    "## Goal",
    "",
    brief.goal.trim() || "(none)",
    "",
    "## Acceptance criteria",
    "",
    ...renderList(brief.acceptanceCriteria),
    "",
    "## Constraints",
    "",
    ...renderList(brief.constraints),
    "",
    "## Decisions",
    "",
    ...renderList(brief.decisions),
    "",
    "## Rejected",
    "",
    ...renderList(brief.rejected),
    "",
    "## Verification",
    "",
    brief.verification?.trim() || "(none)",
    "",
    "## Artifacts",
    "",
    ...(brief.artifacts.length === 0
      ? ["- none"]
      : brief.artifacts.map(
          (artifact) =>
            `- [${artifact.taskId}] ${artifact.role}: ${artifact.summary.trim()} (paths: ${
              artifact.paths.length > 0 ? artifact.paths.join(", ") : "none"
            })${artifact.commit === null ? "" : ` @${artifact.commit}`}`,
        )),
  ].join("\n");
}

function renderList(items: readonly string[]): string[] {
  const rendered = items.map((item) => item.trim()).filter((item) => item.length > 0);
  return rendered.length > 0 ? rendered.map((item) => `- ${item}`) : ["- none"];
}

function toBrief(row: BriefRow): MissionBriefV2 {
  return {
    missionId: row.mission_id, projectId: row.project_id, version: row.version, goal: row.goal,
    acceptanceCriteria: parseStrings(row.acceptance_criteria), constraints: parseStrings(row.constraints),
    decisions: parseStrings(row.decisions), rejected: parseStrings(row.rejected),
    verification: row.verification, artifacts: parseArtifacts(row.artifacts), updatedAt: row.updated_at,
  };
}

function toProvenance(row: ProvenanceRow): ContextProvenanceV2Record {
  return {
    id: row.id, missionId: row.mission_id, runId: row.run_id, agentId: row.agent_id,
    homeCommit: row.home_commit, includedRuleIds: parseStrings(row.included_rule_ids_json),
    demotedRuleIds: parseStrings(row.demoted_rule_ids_json), catalogedPaths: parseStrings(row.cataloged_paths_json),
    fetchedTargets: parseStrings(row.fetched_targets_json), staticPrefixHash: row.static_prefix_hash,
    createdAt: row.created_at,
  };
}

function toSearchHit(brief: MissionBriefV2, artifactPathsColumn: string, files: string[], score: number): MissionSearchHit {
  const paths = artifactPathsColumn.split("\n").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  const matchedPaths =
    files.length === 0
      ? unique(paths).slice(0, 10)
      : unique(paths.filter((candidate) => files.some((file) => pathsOverlap(candidate, file))));
  return {
    missionId: brief.missionId, projectId: brief.projectId, goal: brief.goal, verification: brief.verification,
    matchedPaths, decisionsPreview: brief.decisions.slice(-3), updatedAt: brief.updatedAt,
    score: Number((score + (matchedPaths.length > 0 ? 1 : 0)).toFixed(6)),
  };
}

function pathsOverlap(candidate: string, file: string): boolean {
  const [left, right] = [normalizePath(candidate), normalizePath(file)];
  if (left.length === 0 || right.length === 0) return false;
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

function normalizePath(value: string): string {
  return value.trim().replace(/^\.\/+/, "").replace(/\\/g, "/");
}

/**
 * Splits a user query into quoted FTS5 terms so `-`, `/`, `.`, `:`, `*`, and `"`
 * are literals, never operators (`src/auth.ts` becomes `"src" OR "auth" OR "ts"`).
 */
export function ftsTerms(query: string): string[] {
  const terms = query.split(/[^\p{L}\p{N}]+/u).map((term) => term.trim()).filter((term) => term.length > 0);
  return unique(terms.map((term) => `"${term.replace(/"/g, '""')}"`));
}

/** Escapes the `LIKE` wildcards in a user-supplied substring. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function parseJson<T>(value: string, keep: (entry: unknown) => entry is T): T[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(keep) : [];
  } catch { return []; }
}

const isString = (entry: unknown): entry is string => typeof entry === "string";
const parseStrings = (value: string): string[] => parseJson(value, isString);
const parseArtifacts = (value: string): MissionArtifactV2[] => parseJson(value, (entry): entry is MissionArtifactV2 => typeof entry === "object" && entry !== null);

function dedupe(values: readonly string[]): string[] {
  return unique(values.map((value) => value.trim()).filter((value) => value.length > 0));
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}
