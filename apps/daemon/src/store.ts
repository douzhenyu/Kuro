import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assertMissionTransition,
  INFLIGHT_MISSION_STATES,
  INFLIGHT_TASK_STATES,
  INFLIGHT_WORKER_RUN_STATES,
} from "@kuro/core";
import { canonicalPath } from "./paths.ts";
import type {
  AgentPermissionMode,
  ChangeSetRecord,
  ContextSnapshotMetadata,
  ContextSnapshotRecord,
  ContextSnapshotScope,
  FrictionKind,
  FrictionRecord,
  HandoffPacketRecord,
  HandoffReason,
  HarnessId,
  HumanInterventionOutcome,
  HumanInterventionRecord,
  HumanInterventionStrategy,
  EvolutionAction,
  EvolutionOrigin,
  EvolutionRecord,
  EvolutionSignal,
  EvolutionStatus,
  EvolutionTargetKind,
  InterruptedRecoverySummary,
  PermissionRequestRecord,
  PermissionRequestState,
  AcceptanceStrategy,
  MissionAcceptanceRecord,
  MissionBriefRecord,
  MissionIntegrationRecord,
  MissionPlanDispatch,
  MissionPlanRecord,
  MissionReviewRecord,
  MissionPinRecord,
  MissionResumeMode,
  MissionTurnRecord,
  MissionTurnRole,
  ThreadBrief,
  MissionDetail,
  MissionEvent,
  MissionEventType,
  MissionRecord,
  MissionState,
  TaskRecord,
  TaskState,
  WorkerRunRecord,
  WorkerRunState,
} from "@kuro/core";

interface MissionRow {
  id: string;
  project_id: string;
  objective: string;
  state: string;
  mode: string;
  squad_id: string;
  leader_agent_id: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  failure_reason: string | null;
}

interface TaskRow {
  id: string;
  mission_id: string;
  objective: string;
  acceptance_criteria: string;
  write_scope: string;
  depends_on: string;
  state: string;
  created_at: string;
  updated_at: string;
}

interface WorkerRunRow {
  id: string;
  mission_id: string;
  task_id: string;
  attempt: number;
  agent_id: string;
  harness_id: string;
  state: string;
  context_snapshot_id: string | null;
  worktree_path: string | null;
  branch: string | null;
  permission_mode: string;
  summary: string | null;
  native_session_id: string | null;
  base_commit: string | null;
  preserved_worktree: number;
  started_at: string;
  finished_at: string | null;
  failure_reason: string | null;
}

interface ChangeSetRow {
  id: string;
  mission_id: string;
  task_id: string;
  worker_run_id: string;
  base_commit: string;
  head_commit: string;
  branch: string;
  changed_files: string;
  diff_stat: string;
  patch: string;
  created_at: string;
}

interface FrictionRow {
  id: string;
  mission_id: string;
  worker_run_id: string | null;
  kind: string;
  message: string;
  created_at: string;
}

interface MissionPlanRow {
  id: string;
  mission_id: string;
  revision: number;
  summary: string;
  dispatches: string;
  state: string;
  decision_note: string | null;
  created_at: string;
  decided_at: string | null;
}

interface MissionReviewRow {
  id: string;
  mission_id: string;
  change_set_id: string | null;
  integrated: number;
  verdict: string;
  summary: string;
  findings: string;
  reviewer_worker_run_id: string | null;
  rework_task_id: string | null;
  created_at: string;
}

interface MissionIntegrationRow {
  id: string;
  mission_id: string;
  branch: string;
  base_commit: string;
  head_commit: string;
  state: string;
  merged_change_set_ids: string;
  changed_files: string;
  conflicts: string;
  cross_mission_overlaps: string;
  worktree_path: string | null;
  created_at: string;
  updated_at: string;
}

interface MissionAcceptanceRow {
  id: string;
  mission_id: string;
  strategy: string;
  branch: string;
  primary_branch: string | null;
  merge_commit: string | null;
  note: string | null;
  pull_request_title: string | null;
  pull_request_body: string | null;
  created_at: string;
}

interface EvolutionRow {
  id: string;
  mission_id: string;
  project_id: string;
  target_kind: string;
  target_id: string;
  target_title: string;
  target_path: string;
  origin: string | null;
  action: string;
  archived: number | null;
  title: string;
  signal: string;
  rationale: string;
  delta: string;
  base_commit: string;
  commit_hash: string;
  status: string;
  revert_commit: string | null;
  rollback_reason: string | null;
  evidence: string;
  diff_lines: string;
  token_delta: number;
  created_at: string;
  applied_at: string;
  reverted_at: string | null;
}

interface MissionBriefRow {
  mission_id: string;
  goal: string;
  settled_decisions: string;
  workspace_state: string;
  updated_at: string;
}

interface MissionPinRow {
  id: string;
  mission_id: string;
  text: string;
  origin: string;
  locked: number;
  source_turn_id: string | null;
  created_at: string;
}

interface MissionTurnRow {
  id: string;
  mission_id: string;
  turn_index: number;
  role: string;
  harness_id: string | null;
  content: string;
  native_session_id: string | null;
  resume_mode: string | null;
  handoff_packet_id: string | null;
  context_snapshot_id: string | null;
  created_at: string;
}

interface HarnessSessionRow {
  mission_id: string;
  harness_id: string;
  session_id: string;
  updated_at: string;
}

interface HandoffPacketRow {
  id: string;
  mission_id: string;
  from_harness: string;
  to_harness: string;
  reason: string;
  brief: string;
  pins: string;
  included_habit_ids: string;
  included_skill_ids: string;
  recent_turn_ids: string;
  recent_turns_included: number;
  total_tokens: number;
  prompt: string;
  created_at: string;
}

interface ContextSnapshotRow {
  id: string;
  mission_id: string;
  scope: string;
  turn_id: string | null;
  worker_run_id: string | null;
  agent_id: string | null;
  home_commit: string | null;
  included_rule_ids: string;
  excluded_rule_ids: string;
  skill_versions: string;
  token_estimate: number;
  content_hash: string;
  static_prefix_hash: string;
  prompt: string;
  created_at: string;
}

interface HumanInterventionRow {
  id: string;
  mission_id: string;
  worker_run_id: string;
  task_id: string;
  message: string;
  strategy: string;
  outcome: string;
  resulting_worker_run_id: string | null;
  leader_notified: number;
  source: string;
  leader_sync_delivered: number;
  created_at: string;
}

interface PermissionRequestRow {
  id: string;
  mission_id: string;
  worker_run_id: string;
  task_id: string;
  agent_id: string;
  permission_mode: string;
  kind: string;
  action: string;
  reason: string;
  state: string;
  decision_note: string | null;
  created_at: string;
  decided_at: string | null;
}

interface EventRow {
  id: number;
  mission_id: string;
  sequence: number;
  type: string;
  payload: string;
  created_at: string;
}

export interface RuntimeStoreOptions {
  path: string;
  now?: () => Date;
}

/**
 * Thrown when a second Daemon tries to own a runtime store that another Daemon
 * (in this process or any other) already owns.
 */
export class DaemonAlreadyRunningError extends Error {
  readonly stateDbPath: string;

  constructor(stateDbPath: string) {
    super(`Another Kuro Daemon already owns the runtime store ${stateDbPath}`);
    this.name = "DaemonAlreadyRunningError";
    this.stateDbPath = stateDbPath;
  }
}

/**
 * An Evolution that is not applied (already reverted, or unknown) cannot be
 * reverted again: two clicks, or a manual revert racing the automatic
 * regression rollback, must never create a second revert commit.
 */
export class EvolutionNotRevertibleError extends Error {
  readonly evolutionId: string;
  readonly status: string;

  constructor(evolutionId: string, status: string) {
    super(`Evolution ${evolutionId} is not applied (status: ${status})`);
    this.name = "EvolutionNotRevertibleError";
    this.evolutionId = evolutionId;
    this.status = status;
  }
}

export interface CreateMissionInput {
  id: string;
  projectId: string;
  objective: string;
  mode: "solo" | "squad";
  squadId: string;
  leaderAgentId: string;
}

export interface CreateTaskInput {
  id: string;
  missionId: string;
  objective: string;
  acceptanceCriteria?: string[];
  writeScope?: string[];
  dependsOn?: string[];
}

export interface CreateWorkerRunInput {
  id: string;
  missionId: string;
  taskId: string;
  agentId: string;
  harnessId: HarnessId;
  attempt?: number;
  permissionMode?: AgentPermissionMode;
}

export interface WorkerRunWorkspaceInput {
  contextSnapshotId?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  /** The commit this attempt's ChangeSet diffs from. */
  baseCommit?: string | null;
}

export interface CreateChangeSetInput {
  id: string;
  missionId: string;
  taskId: string;
  workerRunId: string;
  baseCommit: string;
  headCommit: string;
  branch: string;
  changedFiles: string[];
  diffStat: ChangeSetRecord["diffStat"];
  patch: string;
}

export interface AddFrictionInput {
  id: string;
  missionId: string;
  workerRunId: string | null;
  kind: FrictionKind;
  message: string;
}

export interface CreateMissionPlanInput {
  id: string;
  missionId: string;
  revision: number;
  summary: string;
  dispatches: MissionPlanDispatch[];
}

export interface MissionPlanDecision {
  state: "pending" | "approved" | "rejected" | "superseded";
  note?: string | null;
}

export interface ReviseMissionPlanInput {
  summary: string;
  dispatches: MissionPlanDispatch[];
  note?: string | null;
}

export interface CreateMissionReviewInput {
  id: string;
  missionId: string;
  changeSetId: string | null;
  integrated: boolean;
  verdict: "approved" | "rejected";
  summary: string;
  findings: string[];
  reviewerWorkerRunId: string | null;
  reworkTaskId: string | null;
}

export interface RecordMissionIntegrationInput {
  id: string;
  missionId: string;
  branch: string;
  baseCommit: string;
  headCommit: string;
  state: MissionIntegrationRecord["state"];
  mergedChangeSetIds: string[];
  changedFiles: string[];
  conflicts: MissionIntegrationRecord["conflicts"];
  crossMissionOverlaps: MissionIntegrationRecord["crossMissionOverlaps"];
  worktreePath: string | null;
}

export interface RecordMissionAcceptanceInput {
  id: string;
  missionId: string;
  strategy: AcceptanceStrategy;
  branch: string;
  primaryBranch: string | null;
  commit: string | null;
  note: string | null;
  /** The PR handoff payload shown to the human, persisted for later reopens. */
  pullRequestTitle?: string | null;
  pullRequestBody?: string | null;
}

export interface CreateHumanInterventionInput {
  id: string;
  missionId: string;
  workerRunId: string;
  taskId: string;
  message: string;
  strategy: HumanInterventionStrategy;
  leaderNotified: boolean;
  /** `user` for HTTP interjections, `leader` for Commander `worker_message`. */
  source?: HumanInterventionRecord["source"];
}

export interface UpdateHumanInterventionInput {
  outcome: HumanInterventionOutcome;
  resultingWorkerRunId?: string | null;
  leaderNotified?: boolean;
  /** Corrected after a `direct` delivery degrades to a queued continuation. */
  strategy?: HumanInterventionStrategy;
  leaderSyncDelivered?: boolean;
}

export interface CreatePermissionRequestInput {
  id: string;
  missionId: string;
  workerRunId: string;
  taskId: string;
  agentId: string;
  permissionMode: AgentPermissionMode;
  kind: PermissionRequestRecord["kind"];
  action: string;
  reason: string;
}

export interface AppendEventInput {
  missionId: string;
  type: MissionEventType;
  payload?: Record<string, unknown>;
}

export interface AppendMissionTurnInput {
  id: string;
  missionId: string;
  role: MissionTurnRole;
  content: string;
  harnessId?: HarnessId | null;
  nativeSessionId?: string | null;
  resumeMode?: MissionResumeMode | null;
  handoffPacketId?: string | null;
  contextSnapshotId?: string | null;
}

export interface UpsertMissionBriefInput {
  missionId: string;
  goal: string;
  settledDecisions: string[];
  workspaceState: ThreadBrief["workspaceState"];
}

export interface AddMissionPinInput {
  id: string;
  missionId: string;
  text: string;
  origin: "auto" | "manual";
  locked?: boolean;
  sourceTurnId?: string | null;
}

export interface CreateHandoffPacketInput {
  id: string;
  missionId: string;
  fromHarness: HarnessId;
  toHarness: HarnessId;
  reason: HandoffReason;
  brief: ThreadBrief;
  pins: MissionPinRecord[];
  includedHabitIds: string[];
  includedSkillIds: string[];
  recentTurnIds: string[];
  totalTokens: number;
  prompt: string;
}

export interface CreateContextSnapshotInput {
  id: string;
  missionId: string;
  scope: ContextSnapshotScope;
  turnId: string | null;
  workerRunId: string | null;
  /** The Agent whose instructions headed this compile (nullable for legacy rows). */
  agentId?: string | null;
  homeCommit: string | null;
  includedRuleIds: string[];
  excludedRuleIds: string[];
  skillVersions: Record<string, string>;
  tokenEstimate: number;
  contentHash: string;
  staticPrefixHash: string;
  prompt: string;
}

/** One applied Evolution; every field is proof of the commit it names. */
export interface CreateEvolutionInput {
  id: string;
  missionId: string;
  projectId: string;
  targetKind: EvolutionTargetKind;
  targetId: string;
  targetTitle: string;
  targetPath: string;
  /** The cadence that produced the Evolution (default: post-Mission reflection). */
  origin?: EvolutionOrigin;
  action?: EvolutionAction;
  archived?: boolean;
  title: string;
  signal: EvolutionSignal;
  rationale: string;
  delta: EvolutionRecord["delta"];
  baseCommit: string;
  commitHash: string;
  status?: EvolutionStatus;
  evidence: EvolutionRecord["evidence"];
  diffLines: EvolutionRecord["diffLines"];
  tokenDelta: number;
  /**
   * When the Evolution was actually applied. Hydration passes the commit's
   * `Kuro-Evolution-Applied-At` trailer so a rebuilt row keeps its real place in
   * history (a regression check compares it against later Mission timestamps).
   */
  appliedAt?: string;
}

export interface RevertEvolutionInput {
  status: Exclude<EvolutionStatus, "applied">;
  revertCommit: string;
  rollbackReason: string;
  revertedAt?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  state TEXT NOT NULL,
  mode TEXT NOT NULL,
  squad_id TEXT NOT NULL,
  leader_agent_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  failure_reason TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  objective TEXT NOT NULL,
  acceptance_criteria TEXT NOT NULL DEFAULT '[]',
  write_scope TEXT NOT NULL DEFAULT '[]',
  depends_on TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_runs (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  attempt INTEGER NOT NULL DEFAULT 1,
  agent_id TEXT NOT NULL,
  harness_id TEXT NOT NULL,
  state TEXT NOT NULL,
  context_snapshot_id TEXT,
  worktree_path TEXT,
  branch TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'read-only',
  summary TEXT,
  native_session_id TEXT,
  base_commit TEXT,
  preserved_worktree INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  failure_reason TEXT
);

CREATE TABLE IF NOT EXISTS changesets (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  worker_run_id TEXT NOT NULL REFERENCES worker_runs(id),
  base_commit TEXT NOT NULL,
  head_commit TEXT NOT NULL,
  branch TEXT NOT NULL,
  changed_files TEXT NOT NULL,
  diff_stat TEXT NOT NULL,
  patch TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (worker_run_id)
);

CREATE TABLE IF NOT EXISTS friction_events (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  worker_run_id TEXT REFERENCES worker_runs(id),
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mission_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  sequence INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (mission_id, sequence)
);

CREATE TABLE IF NOT EXISTS mission_briefs (
  mission_id TEXT PRIMARY KEY REFERENCES missions(id),
  goal TEXT NOT NULL,
  settled_decisions TEXT NOT NULL,
  workspace_state TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mission_pins (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  text TEXT NOT NULL,
  origin TEXT NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0,
  source_turn_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mission_turns (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  turn_index INTEGER NOT NULL,
  role TEXT NOT NULL,
  harness_id TEXT,
  content TEXT NOT NULL,
  native_session_id TEXT,
  resume_mode TEXT,
  handoff_packet_id TEXT,
  context_snapshot_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (mission_id, turn_index)
);

CREATE TABLE IF NOT EXISTS harness_sessions (
  mission_id TEXT NOT NULL REFERENCES missions(id),
  harness_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mission_id, harness_id)
);

CREATE TABLE IF NOT EXISTS handoff_packets (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  from_harness TEXT NOT NULL,
  to_harness TEXT NOT NULL,
  reason TEXT NOT NULL,
  brief TEXT NOT NULL,
  pins TEXT NOT NULL,
  included_habit_ids TEXT NOT NULL,
  included_skill_ids TEXT NOT NULL,
  recent_turn_ids TEXT NOT NULL,
  recent_turns_included INTEGER NOT NULL,
  total_tokens INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_snapshots (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  scope TEXT NOT NULL,
  turn_id TEXT,
  worker_run_id TEXT,
  agent_id TEXT,
  home_commit TEXT,
  included_rule_ids TEXT NOT NULL,
  excluded_rule_ids TEXT NOT NULL,
  skill_versions TEXT NOT NULL,
  token_estimate INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  static_prefix_hash TEXT NOT NULL,
  prompt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Context Snapshots are provenance: an audit trail must never be rewritten.
CREATE TRIGGER IF NOT EXISTS context_snapshots_immutable_update
BEFORE UPDATE ON context_snapshots
BEGIN
  SELECT RAISE(ABORT, 'Context Snapshots are immutable');
END;

CREATE TRIGGER IF NOT EXISTS context_snapshots_immutable_delete
BEFORE DELETE ON context_snapshots
BEGIN
  SELECT RAISE(ABORT, 'Context Snapshots are immutable');
END;

CREATE TABLE IF NOT EXISTS mission_plans (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  revision INTEGER NOT NULL,
  summary TEXT NOT NULL,
  dispatches TEXT NOT NULL,
  state TEXT NOT NULL,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  UNIQUE (mission_id, revision)
);

CREATE TABLE IF NOT EXISTS mission_reviews (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  change_set_id TEXT,
  integrated INTEGER NOT NULL DEFAULT 0,
  verdict TEXT NOT NULL,
  summary TEXT NOT NULL,
  findings TEXT NOT NULL,
  reviewer_worker_run_id TEXT,
  rework_task_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mission_integrations (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL UNIQUE REFERENCES missions(id),
  branch TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  head_commit TEXT NOT NULL,
  state TEXT NOT NULL,
  merged_change_set_ids TEXT NOT NULL,
  changed_files TEXT NOT NULL,
  conflicts TEXT NOT NULL,
  cross_mission_overlaps TEXT NOT NULL,
  worktree_path TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS human_interventions (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  worker_run_id TEXT NOT NULL REFERENCES worker_runs(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  message TEXT NOT NULL,
  strategy TEXT NOT NULL,
  outcome TEXT NOT NULL,
  resulting_worker_run_id TEXT REFERENCES worker_runs(id),
  leader_notified INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'user',
  leader_sync_delivered INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS permission_requests (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  worker_run_id TEXT NOT NULL REFERENCES worker_runs(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  agent_id TEXT NOT NULL,
  permission_mode TEXT NOT NULL,
  kind TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

-- An Evolution is a durable Home Repo artifact that OUTLIVES this runtime store
-- (ADR-0009): a boot against a fresh state.db hydrates its row from the Git
-- commit's trailers, so mission_id carries the Mission id as evidence rather
-- than a foreign key that could reject perfectly portable history.
CREATE TABLE IF NOT EXISTS evolutions (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_title TEXT NOT NULL,
  target_path TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'reflection',
  action TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  signal TEXT NOT NULL,
  rationale TEXT NOT NULL,
  delta TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  commit_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  revert_commit TEXT,
  rollback_reason TEXT,
  evidence TEXT NOT NULL,
  diff_lines TEXT NOT NULL,
  token_delta INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  reverted_at TEXT
);

-- The Evolution Timeline's provenance is append-only: a reverted Evolution keeps
-- its row (and its commit link) so the audit trail never forgets what happened.
CREATE TRIGGER IF NOT EXISTS evolutions_no_delete
BEFORE DELETE ON evolutions
BEGIN
  SELECT RAISE(ABORT, 'Evolutions are never deleted');
END;

CREATE TABLE IF NOT EXISTS mission_acceptances (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL UNIQUE REFERENCES missions(id),
  strategy TEXT NOT NULL,
  branch TEXT NOT NULL,
  primary_branch TEXT,
  merge_commit TEXT,
  note TEXT,
  pull_request_title TEXT,
  pull_request_body TEXT,
  created_at TEXT NOT NULL
);

`;

/**
 * DDL that may only run after `migrateColumns()`: it indexes (or guards) columns
 * an older runtime store gains during the upgrade, so executing it first would
 * fail with "no such column" on every pre-existing database.
 */
const POST_MIGRATION_SCHEMA = `
CREATE INDEX IF NOT EXISTS idx_missions_project ON missions(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_mission ON tasks(mission_id);
CREATE INDEX IF NOT EXISTS idx_worker_runs_mission ON worker_runs(mission_id);
CREATE INDEX IF NOT EXISTS idx_worker_runs_task ON worker_runs(task_id, attempt);
CREATE INDEX IF NOT EXISTS idx_changesets_mission ON changesets(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_friction_mission ON friction_events(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mission_events_mission ON mission_events(mission_id, sequence);
CREATE INDEX IF NOT EXISTS idx_mission_pins_mission ON mission_pins(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mission_turns_mission ON mission_turns(mission_id, turn_index);
CREATE INDEX IF NOT EXISTS idx_handoff_packets_mission ON handoff_packets(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_context_snapshots_mission ON context_snapshots(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mission_plans_mission ON mission_plans(mission_id, revision);
CREATE INDEX IF NOT EXISTS idx_mission_reviews_mission ON mission_reviews(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mission_acceptances_mission ON mission_acceptances(mission_id);
CREATE INDEX IF NOT EXISTS idx_evolutions_mission ON evolutions(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_evolutions_status ON evolutions(status, applied_at);
CREATE INDEX IF NOT EXISTS idx_human_interventions_mission ON human_interventions(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_human_interventions_task ON human_interventions(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_permission_requests_mission ON permission_requests(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_permission_requests_worker ON permission_requests(worker_run_id, created_at);

-- A Worker Run's Context Snapshot is provenance: it is written once, at
-- admission, and may never be replaced by a later attempt's compilation.
CREATE TRIGGER IF NOT EXISTS worker_runs_context_snapshot_write_once
BEFORE UPDATE OF context_snapshot_id ON worker_runs
WHEN OLD.context_snapshot_id IS NOT NULL
 AND NEW.context_snapshot_id IS NOT OLD.context_snapshot_id
BEGIN
  SELECT RAISE(ABORT, 'worker_runs.context_snapshot_id is write-once');
END;

-- A Worker Run may only ever cite a Context Snapshot of its own Mission.
CREATE TRIGGER IF NOT EXISTS worker_runs_context_snapshot_mission
BEFORE UPDATE OF context_snapshot_id ON worker_runs
WHEN NEW.context_snapshot_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM context_snapshots
    WHERE id = NEW.context_snapshot_id AND mission_id = NEW.mission_id
 )
BEGIN
  SELECT RAISE(ABORT, 'Context Snapshot does not belong to this Mission');
END;

CREATE TRIGGER IF NOT EXISTS worker_runs_context_snapshot_mission_insert
BEFORE INSERT ON worker_runs
WHEN NEW.context_snapshot_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM context_snapshots
    WHERE id = NEW.context_snapshot_id AND mission_id = NEW.mission_id
 )
BEGIN
  SELECT RAISE(ABORT, 'Context Snapshot does not belong to this Mission');
END;
`;

const SQLITE_BUSY_ERRCODE = 5;
const SQLITE_LOCKED_ERRCODE = 6;

/**
 * Columns added after the first schema shipped. `CREATE TABLE IF NOT EXISTS`
 * never alters an existing table, so a runtime store left behind by an earlier
 * Daemon is upgraded in place before any row is read or written.
 */
const COLUMN_MIGRATIONS: readonly {
  table: string;
  column: string;
  definition: string;
}[] = [
  { table: "tasks", column: "acceptance_criteria", definition: "TEXT NOT NULL DEFAULT '[]'" },
  { table: "tasks", column: "write_scope", definition: "TEXT NOT NULL DEFAULT '[]'" },
  { table: "tasks", column: "depends_on", definition: "TEXT NOT NULL DEFAULT '[]'" },
  { table: "worker_runs", column: "attempt", definition: "INTEGER NOT NULL DEFAULT 1" },
  { table: "worker_runs", column: "context_snapshot_id", definition: "TEXT" },
  { table: "worker_runs", column: "worktree_path", definition: "TEXT" },
  { table: "worker_runs", column: "branch", definition: "TEXT" },
  { table: "worker_runs", column: "permission_mode", definition: "TEXT NOT NULL DEFAULT 'read-only'" },
  { table: "worker_runs", column: "summary", definition: "TEXT" },
  { table: "worker_runs", column: "native_session_id", definition: "TEXT" },
  { table: "worker_runs", column: "base_commit", definition: "TEXT" },
  { table: "worker_runs", column: "preserved_worktree", definition: "INTEGER NOT NULL DEFAULT 0" },
  { table: "human_interventions", column: "source", definition: "TEXT NOT NULL DEFAULT 'user'" },
  { table: "human_interventions", column: "leader_sync_delivered", definition: "INTEGER NOT NULL DEFAULT 0" },
  { table: "context_snapshots", column: "agent_id", definition: "TEXT" },
  { table: "evolutions", column: "origin", definition: "TEXT NOT NULL DEFAULT 'reflection'" },
  { table: "evolutions", column: "action", definition: "TEXT NOT NULL DEFAULT 'update'" },
  { table: "evolutions", column: "archived", definition: "INTEGER NOT NULL DEFAULT 0" },
  { table: "mission_acceptances", column: "pull_request_title", definition: "TEXT" },
  { table: "mission_acceptances", column: "pull_request_body", definition: "TEXT" },
];

function migrateColumns(db: DatabaseSync): void {
  for (const migration of COLUMN_MIGRATIONS) {
    const columns = db
      .prepare(`PRAGMA table_info(${migration.table})`)
      .all() as unknown as { name: string }[];
    if (columns.some((column) => column.name === migration.column)) continue;
    db.exec(
      `ALTER TABLE ${migration.table} ADD COLUMN ${migration.column} ${migration.definition}`,
    );
  }
}

/** `?, ?, ?` for a bound `IN (...)` list, so state lists are never retyped. */
function placeholders(values: readonly string[]): string {
  return values.map(() => "?").join(", ");
}

function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { errcode, message } = error as { errcode?: unknown; message?: unknown };
  if (errcode === SQLITE_BUSY_ERRCODE || errcode === SQLITE_LOCKED_ERRCODE) {
    return true;
  }
  return typeof message === "string" && message.includes("database is locked");
}

/**
 * Takes process-level ownership of the runtime store (ADR-0009) with a
 * kernel-enforced SQLite transaction, not a hand-rolled PID file.
 *
 * A PID file has no atomic write-then-claim step: a contender can read it empty
 * before the owner writes its JSON, and two contenders that both judge it stale
 * can unlink each other's freshly created lock. Instead, ownership is a second,
 * tiny SQLite database whose only job is to hold one `BEGIN EXCLUSIVE`
 * transaction for the whole life of the Daemon. The OS releases that lock when
 * the process dies, so an abruptly killed Daemon leaves nothing to reap.
 *
 * `PRAGMA locking_mode = EXCLUSIVE` on the state database itself is deliberately
 * not used: under Node 26 + WAL, SQLite checkpoints and deletes the WAL after an
 * idle transaction, which drops the cross-process lock even though the handle
 * stays open — the second Daemon then wins and corrupts recovery. An open write
 * transaction on a dedicated file cannot be released that way.
 *
 * The sidecar path never ends in `.db`, so it can never collide with another
 * profile's database file (`state.db.lock.db` was exactly such a collision), and
 * the file is **never unlinked**. Removing a lock file after closing it splits
 * the inode: a contender that opened the old inode keeps "owning" a file no
 * longer reachable at that path, while a third process creates a fresh inode at
 * the same path and believes it owns the store too. Leaving the inode in place
 * forever means every process always contends for the same kernel object.
 */
const OWNERSHIP_LOCK_SUFFIX = ".kuro-lock";
class StoreOwnershipLock {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  static acquire(dbPath: string): StoreOwnershipLock {
    const lockPath = `${dbPath}${OWNERSHIP_LOCK_SUFFIX}`;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(lockPath);
      // Fail fast instead of waiting for another owner to release the store.
      db.exec("PRAGMA busy_timeout = 0;");
      db.exec("PRAGMA locking_mode = EXCLUSIVE;");
      db.exec("BEGIN EXCLUSIVE;");
      db.exec(
        "CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY, pid INTEGER);",
      );
      db.prepare("INSERT INTO owner (pid) VALUES (?)").run(process.pid);
      return new StoreOwnershipLock(db);
    } catch (error) {
      db?.close();
      if (isSqliteBusy(error)) throw new DaemonAlreadyRunningError(dbPath);
      throw error;
    }
  }

  /**
   * Rolls back and closes the lock connection, releasing the OS lock. The lock
   * file itself is deliberately kept: unlinking it would split the inode and
   * let two processes believe they own the runtime store at the same time.
   */
  release(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // SQLite may already have rolled the transaction back.
    }
    try {
      this.db.close();
    } catch {
      // Closing an already-closed handle is not an ownership failure.
    }
  }
}

/** Opens and upgrades the state database itself; ownership is already held. */
function openRuntimeStore(dbPath: string): DatabaseSync {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath);
    // Fail fast instead of waiting for another owner to release the store.
    db.exec("PRAGMA busy_timeout = 0;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.exec(SCHEMA);
      migrateColumns(db);
      db.exec(POST_MIGRATION_SCHEMA);
      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // SQLite may have rolled the transaction back on its own.
      }
      throw error;
    }
    return db;
  } catch (error) {
    db?.close();
    if (isSqliteBusy(error)) throw new DaemonAlreadyRunningError(dbPath);
    throw error;
  }
}

/**
 * The local runtime store (ADR-0009): SQLite is authoritative for Missions,
 * Tasks, Worker Runs, and execution events. It is never the Home Repo.
 */
export class RuntimeStore {
  readonly path: string;
  private readonly db: DatabaseSync;
  /** Kernel-enforced ownership proof released when the store closes. */
  private readonly ownership: StoreOwnershipLock | null;
  private readonly now: () => Date;
  private transactionDepth = 0;

  constructor(options: RuntimeStoreOptions) {
    this.now = options.now ?? (() => new Date());
    if (options.path === ":memory:") {
      this.path = options.path;
      this.db = new DatabaseSync(this.path);
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec(SCHEMA);
      migrateColumns(this.db);
      this.db.exec(POST_MIGRATION_SCHEMA);
      this.ownership = null;
      return;
    }

    const resolvedPath = path.resolve(options.path);
    mkdirSync(path.dirname(resolvedPath), { recursive: true });
    // Every alias of the same database must report the same identity.
    const canonicalDbPath = canonicalPath(resolvedPath);
    this.path = canonicalDbPath;
    this.ownership = StoreOwnershipLock.acquire(canonicalDbPath);
    try {
      this.db = openRuntimeStore(canonicalDbPath);
    } catch (error) {
      this.ownership.release();
      throw error;
    }
  }

  /**
   * Runs the synchronous `fn` inside one immediate SQLite transaction (ADR-0009).
   * Multi-row transitions and the events describing them must commit or roll
   * back together, so a crash can never persist one without the other. Nested
   * calls join the enclosing transaction instead of failing.
   */
  withTransaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth += 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may have rolled the transaction back on its own.
      }
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  createMission(input: CreateMissionInput): MissionRecord {
    const timestamp = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO missions
          (id, project_id, objective, state, mode, squad_id, leader_agent_id,
           created_at, updated_at, completed_at, failure_reason)
         VALUES (?, ?, ?, 'created', ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        input.id,
        input.projectId,
        input.objective,
        input.mode,
        input.squadId,
        input.leaderAgentId,
        timestamp,
        timestamp,
      );
    return this.getMission(input.id) as MissionRecord;
  }

  getMission(missionId: string): MissionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM missions WHERE id = ?")
      .get(missionId) as MissionRow | undefined;
    return row ? toMission(row) : null;
  }

  listMissions(projectId?: string): MissionRecord[] {
    const rows = projectId
      ? (this.db
          .prepare("SELECT * FROM missions WHERE project_id = ? ORDER BY created_at")
          .all(projectId) as unknown as MissionRow[])
      : (this.db
          .prepare("SELECT * FROM missions ORDER BY created_at")
          .all() as unknown as MissionRow[]);
    return rows.map(toMission);
  }

  updateMissionState(
    missionId: string,
    to: MissionState,
    options: { failureReason?: string | null; completedAt?: string | null } = {},
  ): MissionRecord {
    const current = this.getMission(missionId);
    if (!current) throw new Error(`Mission not found: ${missionId}`);
    assertMissionTransition(current.state, to);
    this.db
      .prepare(
        `UPDATE missions
            SET state = ?, updated_at = ?, completed_at = ?, failure_reason = ?
          WHERE id = ?`,
      )
      .run(
        to,
        this.timestamp(),
        options.completedAt ?? current.completedAt,
        options.failureReason ?? current.failureReason,
        missionId,
      );
    return this.getMission(missionId) as MissionRecord;
  }

  createTask(input: CreateTaskInput): TaskRecord {
    const timestamp = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO tasks
          (id, mission_id, objective, acceptance_criteria, write_scope,
           depends_on, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        input.id,
        input.missionId,
        input.objective,
        JSON.stringify(input.acceptanceCriteria ?? []),
        JSON.stringify(input.writeScope ?? []),
        JSON.stringify(input.dependsOn ?? []),
        timestamp,
        timestamp,
      );
    return this.getTask(input.id) as TaskRecord;
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(taskId) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  listTasks(missionId: string): TaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks WHERE mission_id = ? ORDER BY created_at")
      .all(missionId) as unknown as TaskRow[];
    return rows.map(toTask);
  }

  updateTaskState(taskId: string, state: TaskState): TaskRecord {
    this.db
      .prepare("UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?")
      .run(state, this.timestamp(), taskId);
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return task;
  }

  createWorkerRun(input: CreateWorkerRunInput): WorkerRunRecord {
    const startedAt = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO worker_runs
          (id, mission_id, task_id, attempt, agent_id, harness_id, state,
           context_snapshot_id, worktree_path, branch, permission_mode, summary,
           started_at, finished_at, failure_reason)
         VALUES (?, ?, ?, ?, ?, ?, 'running', NULL, NULL, NULL, ?, NULL, ?,
                 NULL, NULL)`,
      )
      .run(
        input.id,
        input.missionId,
        input.taskId,
        input.attempt ?? 1,
        input.agentId,
        input.harnessId,
        input.permissionMode ?? "read-only",
        startedAt,
      );
    return this.getWorkerRun(input.id) as WorkerRunRecord;
  }

  getWorkerRun(workerRunId: string): WorkerRunRecord | null {
    const row = this.db
      .prepare("SELECT * FROM worker_runs WHERE id = ?")
      .get(workerRunId) as WorkerRunRow | undefined;
    return row ? toWorkerRun(row) : null;
  }

  listWorkerRuns(missionId: string): WorkerRunRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM worker_runs WHERE mission_id = ? ORDER BY started_at, rowid",
      )
      .all(missionId) as unknown as WorkerRunRow[];
    return rows.map(toWorkerRun);
  }

  /** Every Worker Run attempt, oldest first: boot recovery's reclaim list. */
  listAllWorkerRuns(): WorkerRunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM worker_runs ORDER BY started_at, rowid")
      .all() as unknown as WorkerRunRow[];
    return rows.map(toWorkerRun);
  }

  listWorkerRunsForTask(taskId: string): WorkerRunRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM worker_runs WHERE task_id = ? ORDER BY attempt, rowid",
      )
      .all(taskId) as unknown as WorkerRunRow[];
    return rows.map(toWorkerRun);
  }

  /**
   * Records the immutable Context Snapshot, worktree, and branch a Worker Run
   * executed with. The snapshot link is write-once: replacing it would rewrite
   * the provenance of work that already happened.
   */
  setWorkerRunWorkspace(
    workerRunId: string,
    input: WorkerRunWorkspaceInput,
  ): WorkerRunRecord {
    const current = this.getWorkerRun(workerRunId);
    if (!current) throw new Error(`Worker Run not found: ${workerRunId}`);
    if (
      input.contextSnapshotId !== undefined &&
      input.contextSnapshotId !== null
    ) {
      if (
        current.contextSnapshotId !== null &&
        current.contextSnapshotId !== input.contextSnapshotId
      ) {
        throw new Error(
          `Worker Run ${workerRunId} already cites Context Snapshot ${current.contextSnapshotId}`,
        );
      }
      if (!this.getContextSnapshot(current.missionId, input.contextSnapshotId)) {
        throw new Error(
          `Context Snapshot ${input.contextSnapshotId} does not belong to Mission ${current.missionId}`,
        );
      }
    }
    this.db
      .prepare(
        `UPDATE worker_runs
            SET context_snapshot_id = COALESCE(?, context_snapshot_id),
                worktree_path = COALESCE(?, worktree_path),
                branch = COALESCE(?, branch),
                base_commit = COALESCE(?, base_commit)
          WHERE id = ?`,
      )
      .run(
        input.contextSnapshotId ?? null,
        input.worktreePath ?? null,
        input.branch ?? null,
        input.baseCommit ?? null,
        workerRunId,
      );
    const workerRun = this.getWorkerRun(workerRunId);
    if (!workerRun) throw new Error(`Worker Run not found: ${workerRunId}`);
    return workerRun;
  }

  /** Records the native Harness session this attempt produced, for a resume. */
  setWorkerRunNativeSession(
    workerRunId: string,
    nativeSessionId: string | null,
  ): WorkerRunRecord {
    this.db
      .prepare("UPDATE worker_runs SET native_session_id = ? WHERE id = ?")
      .run(nativeSessionId, workerRunId);
    const workerRun = this.getWorkerRun(workerRunId);
    if (!workerRun) throw new Error(`Worker Run not found: ${workerRunId}`);
    return workerRun;
  }

  updateWorkerRunState(
    workerRunId: string,
    state: WorkerRunState,
    options: {
      failureReason?: string | null;
      summary?: string | null;
      /**
       * Marks a checkout that was deliberately PRESERVED on disk because its
       * checkpoint could not be committed. Terminal + durably flagged in the SAME
       * transaction, so boot recovery can never sweep a human's uncommitted work.
       */
      preservedWorktree?: boolean;
    } = {},
  ): WorkerRunRecord {
    this.db
      .prepare(
        `UPDATE worker_runs
            SET state = ?, finished_at = ?, failure_reason = ?,
                summary = COALESCE(?, summary),
                preserved_worktree = COALESCE(?, preserved_worktree)
          WHERE id = ?`,
      )
      .run(
        state,
        state === "running" || state === "pending" ? null : this.timestamp(),
        options.failureReason ?? null,
        options.summary ?? null,
        options.preservedWorktree === undefined
          ? null
          : options.preservedWorktree
            ? 1
            : 0,
        workerRunId,
      );
    const workerRun = this.getWorkerRun(workerRunId);
    if (!workerRun) throw new Error(`Worker Run not found: ${workerRunId}`);
    return workerRun;
  }

  appendEvent(input: AppendEventInput): MissionEvent {
    const createdAt = this.timestamp();
    const sequence = this.nextSequence(input.missionId);
    const result = this.db
      .prepare(
        `INSERT INTO mission_events
          (mission_id, sequence, type, payload, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.missionId,
        sequence,
        input.type,
        JSON.stringify(input.payload ?? {}),
        createdAt,
      );
    return {
      id: Number(result.lastInsertRowid),
      missionId: input.missionId,
      sequence,
      type: input.type,
      payload: input.payload ?? {},
      createdAt,
    };
  }

  listEvents(missionId: string, afterSequence = 0): MissionEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mission_events
          WHERE mission_id = ? AND sequence > ?
          ORDER BY sequence`,
      )
      .all(missionId, afterSequence) as unknown as EventRow[];
    return rows.map(toEvent);
  }

  createMissionPlan(input: CreateMissionPlanInput): MissionPlanRecord {
    this.db
      .prepare(
        `INSERT INTO mission_plans
          (id, mission_id, revision, summary, dispatches, state, decision_note,
           created_at, decided_at)
         VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
      )
      .run(
        input.id,
        input.missionId,
        input.revision,
        input.summary,
        JSON.stringify(input.dispatches),
        this.timestamp(),
      );
    return this.getMissionPlan(input.missionId, input.id) as MissionPlanRecord;
  }

  getMissionPlan(missionId: string, planId: string): MissionPlanRecord | null {
    const row = this.db
      .prepare("SELECT * FROM mission_plans WHERE mission_id = ? AND id = ?")
      .get(missionId, planId) as MissionPlanRow | undefined;
    return row ? toPlan(row) : null;
  }

  listMissionPlans(missionId: string): MissionPlanRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM mission_plans WHERE mission_id = ? ORDER BY revision, rowid",
      )
      .all(missionId) as unknown as MissionPlanRow[];
    return rows.map(toPlan);
  }

  /** The plan the approval boundary is currently acting on, if any. */
  latestMissionPlan(missionId: string): MissionPlanRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM mission_plans WHERE mission_id = ? ORDER BY revision DESC, rowid DESC LIMIT 1",
      )
      .get(missionId) as MissionPlanRow | undefined;
    return row ? toPlan(row) : null;
  }

  decideMissionPlan(
    missionId: string,
    planId: string,
    decision: MissionPlanDecision,
  ): MissionPlanRecord {
    const current = this.getMissionPlan(missionId, planId);
    if (!current) throw new Error(`Mission plan not found: ${planId}`);
    this.db
      .prepare(
        `UPDATE mission_plans
            SET state = ?, decision_note = ?, decided_at = ?
          WHERE mission_id = ? AND id = ?`,
      )
      .run(
        decision.state,
        decision.note ?? current.decisionNote,
        this.timestamp(),
        missionId,
        planId,
      );
    return this.getMissionPlan(missionId, planId) as MissionPlanRecord;
  }

  /** Replaces a pending plan's content with the user's revision. */
  reviseMissionPlan(
    missionId: string,
    planId: string,
    revision: ReviseMissionPlanInput,
  ): MissionPlanRecord {
    return this.withTransaction(() => {
      const current = this.getMissionPlan(missionId, planId);
      if (!current) throw new Error(`Mission plan not found: ${planId}`);
      this.db
        .prepare(
          `UPDATE mission_plans
              SET summary = ?, dispatches = ?, state = 'superseded',
                  decision_note = ?, decided_at = ?
            WHERE mission_id = ? AND id = ?`,
        )
        .run(
          revision.summary,
          JSON.stringify(revision.dispatches),
          revision.note ?? "edited by the user",
          this.timestamp(),
          missionId,
          planId,
        );
      return this.getMissionPlan(missionId, planId) as MissionPlanRecord;
    });
  }

  createMissionReview(input: CreateMissionReviewInput): MissionReviewRecord {
    this.db
      .prepare(
        `INSERT INTO mission_reviews
          (id, mission_id, change_set_id, integrated, verdict, summary,
           findings, reviewer_worker_run_id, rework_task_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.missionId,
        input.changeSetId,
        input.integrated ? 1 : 0,
        input.verdict,
        input.summary,
        JSON.stringify(input.findings),
        input.reviewerWorkerRunId,
        input.reworkTaskId,
        this.timestamp(),
      );
    return this.getMissionReview(input.missionId, input.id) as MissionReviewRecord;
  }

  getMissionReview(
    missionId: string,
    reviewId: string,
  ): MissionReviewRecord | null {
    const row = this.db
      .prepare("SELECT * FROM mission_reviews WHERE mission_id = ? AND id = ?")
      .get(missionId, reviewId) as MissionReviewRow | undefined;
    return row ? toReview(row) : null;
  }

  listMissionReviews(missionId: string): MissionReviewRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM mission_reviews WHERE mission_id = ? ORDER BY created_at, rowid",
      )
      .all(missionId) as unknown as MissionReviewRow[];
    return rows.map(toReview);
  }

  /**
   * Rejections recorded so far. The Daemon owns the rework budget: it never
   * trusts a Harness to stop asking for another attempt on its own.
   */
  countMissionRejections(missionId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS total FROM mission_reviews WHERE mission_id = ? AND verdict = 'rejected'",
      )
      .get(missionId) as { total: number };
    return row.total;
  }

  /** Upserts the Mission's single integration attempt; a retry replaces it. */
  recordMissionIntegration(
    input: RecordMissionIntegrationInput,
  ): MissionIntegrationRecord {
    const timestamp = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO mission_integrations
          (id, mission_id, branch, base_commit, head_commit, state,
           merged_change_set_ids, changed_files, conflicts,
           cross_mission_overlaps, worktree_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (mission_id) DO UPDATE SET
           id = excluded.id,
           branch = excluded.branch,
           base_commit = excluded.base_commit,
           head_commit = excluded.head_commit,
           state = excluded.state,
           merged_change_set_ids = excluded.merged_change_set_ids,
           changed_files = excluded.changed_files,
           conflicts = excluded.conflicts,
           cross_mission_overlaps = excluded.cross_mission_overlaps,
           worktree_path = excluded.worktree_path,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        input.missionId,
        input.branch,
        input.baseCommit,
        input.headCommit,
        input.state,
        JSON.stringify(input.mergedChangeSetIds),
        JSON.stringify(input.changedFiles),
        JSON.stringify(input.conflicts),
        JSON.stringify(input.crossMissionOverlaps),
        input.worktreePath,
        timestamp,
        timestamp,
      );
    return this.getMissionIntegration(input.missionId) as MissionIntegrationRecord;
  }

  /** Drops the checkout pointer once acceptance removed the integration tree. */
  clearMissionIntegrationWorktree(missionId: string): void {
    this.db
      .prepare(
        "UPDATE mission_integrations SET worktree_path = NULL, updated_at = ? WHERE mission_id = ?",
      )
      .run(this.timestamp(), missionId);
  }

  getMissionIntegration(missionId: string): MissionIntegrationRecord | null {
    const row = this.db
      .prepare("SELECT * FROM mission_integrations WHERE mission_id = ?")
      .get(missionId) as MissionIntegrationRow | undefined;
    return row ? toIntegration(row) : null;
  }

  recordMissionAcceptance(
    input: RecordMissionAcceptanceInput,
  ): MissionAcceptanceRecord {
    this.db
      .prepare(
        `INSERT INTO mission_acceptances
          (id, mission_id, strategy, branch, primary_branch, merge_commit, note,
           pull_request_title, pull_request_body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (mission_id) DO UPDATE SET
           id = excluded.id,
           strategy = excluded.strategy,
           branch = excluded.branch,
           primary_branch = excluded.primary_branch,
           merge_commit = excluded.merge_commit,
           note = excluded.note,
           pull_request_title = excluded.pull_request_title,
           pull_request_body = excluded.pull_request_body,
           created_at = excluded.created_at`,
      )
      .run(
        input.id,
        input.missionId,
        input.strategy,
        input.branch,
        input.primaryBranch,
        input.commit,
        input.note,
        input.pullRequestTitle ?? null,
        input.pullRequestBody ?? null,
        this.timestamp(),
      );
    return this.getMissionAcceptance(input.missionId) as MissionAcceptanceRecord;
  }

  getMissionAcceptance(missionId: string): MissionAcceptanceRecord | null {
    const row = this.db
      .prepare("SELECT * FROM mission_acceptances WHERE mission_id = ?")
      .get(missionId) as MissionAcceptanceRow | undefined;
    return row ? toAcceptance(row) : null;
  }

  /**
   * Persists one applied Evolution. The row is the Timeline's index into the
   * real Home Repo commit it names; the commit itself stays authoritative for
   * the content, and `markEvolutionReverted` is the only mutation it ever takes.
   */
  createEvolution(input: CreateEvolutionInput): EvolutionRecord {
    const timestamp = input.appliedAt ?? this.timestamp();
    this.db
      .prepare(
        `INSERT INTO evolutions
          (id, mission_id, project_id, target_kind, target_id, target_title,
           target_path, origin, action, archived, title, signal, rationale,
           delta, base_commit, commit_hash, status, revert_commit,
           rollback_reason, evidence, diff_lines, token_delta, created_at,
           applied_at, reverted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.missionId,
        input.projectId,
        input.targetKind,
        input.targetId,
        input.targetTitle,
        input.targetPath,
        input.origin ?? "reflection",
        input.action ?? "update",
        input.archived === true ? 1 : 0,
        input.title,
        input.signal,
        input.rationale,
        JSON.stringify(input.delta),
        input.baseCommit,
        input.commitHash,
        input.status ?? "applied",
        null,
        null,
        JSON.stringify(input.evidence),
        JSON.stringify(input.diffLines),
        input.tokenDelta,
        timestamp,
        timestamp,
        null,
      );
    return this.getEvolution(input.id) as EvolutionRecord;
  }

  getEvolution(evolutionId: string): EvolutionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM evolutions WHERE id = ?")
      .get(evolutionId) as EvolutionRow | undefined;
    return row ? toEvolution(row) : null;
  }

  /** Newest first, so the Timeline renders the most recent evolution on top. */
  listEvolutions(missionId?: string): EvolutionRecord[] {
    const rows = (
      missionId === undefined
        ? this.db
            .prepare("SELECT * FROM evolutions ORDER BY applied_at DESC, rowid DESC")
            .all()
        : this.db
            .prepare(
              "SELECT * FROM evolutions WHERE mission_id = ? ORDER BY applied_at DESC, rowid DESC",
            )
            .all(missionId)
    ) as unknown as EvolutionRow[];
    return rows.map(toEvolution);
  }

  /** Every Evolution still in force: the candidates for regression rollback. */
  listAppliedEvolutions(): EvolutionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM evolutions WHERE status = 'applied' ORDER BY applied_at, rowid",
      )
      .all() as unknown as EvolutionRow[];
    return rows.map(toEvolution);
  }

  /**
   * Marks one Evolution withdrawn. Only an APPLIED Evolution may be reverted, so
   * a second concurrent revert (two clicks, or a manual one racing the automatic
   * regression rollback) can never create a second revert commit.
   */
  markEvolutionReverted(
    evolutionId: string,
    input: RevertEvolutionInput,
  ): EvolutionRecord {
    const result = this.db
      .prepare(
        `UPDATE evolutions
            SET status = ?, revert_commit = ?, rollback_reason = ?, reverted_at = ?
          WHERE id = ? AND status = 'applied'`,
      )
      .run(
        input.status,
        input.revertCommit,
        input.rollbackReason,
        input.revertedAt ?? this.timestamp(),
        evolutionId,
      );
    if (Number(result.changes) === 0) {
      const current = this.getEvolution(evolutionId);
      throw new EvolutionNotRevertibleError(
        evolutionId,
        current?.status ?? "missing",
      );
    }
    return this.getEvolution(evolutionId) as EvolutionRecord;
  }

  /**
   * Restores a row to active after a plain `git revert` of a revert proved the
   * Evolution is net-active again. Used only by Git-history reconciliation.
   */
  markEvolutionReapplied(evolutionId: string): EvolutionRecord | null {
    this.db
      .prepare(
        `UPDATE evolutions
            SET status = 'applied', revert_commit = NULL,
                rollback_reason = NULL, reverted_at = NULL
          WHERE id = ?`,
      )
      .run(evolutionId);
    return this.getEvolution(evolutionId);
  }

  /**
   * Backfills portable metadata on an already-hydrated row from its Git commit
   * trailers. Upgraded databases get accurate `origin`/`action`/`archived`
   * without rewriting history.
   */
  backfillEvolutionMetadata(
    evolutionId: string,
    input: {
      origin?: EvolutionOrigin;
      action?: EvolutionAction;
      archived?: boolean;
    },
  ): EvolutionRecord | null {
    const current = this.getEvolution(evolutionId);
    if (current === null) return null;
    this.db
      .prepare(
        `UPDATE evolutions
            SET origin = ?, action = ?, archived = ?
          WHERE id = ?`,
      )
      .run(
        input.origin ?? current.origin,
        input.action ?? current.action,
        input.archived === undefined
          ? current.archived
            ? 1
            : 0
          : input.archived
            ? 1
            : 0,
        evolutionId,
      );
    return this.getEvolution(evolutionId);
  }

  /** Appends review findings so a rework attempt actually sees them. */
  setTaskAcceptanceCriteria(
    taskId: string,
    acceptanceCriteria: string[],
  ): TaskRecord {
    this.db
      .prepare(
        "UPDATE tasks SET acceptance_criteria = ?, updated_at = ? WHERE id = ?",
      )
      .run(JSON.stringify(acceptanceCriteria), this.timestamp(), taskId);
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return task;
  }

  getMissionDetail(missionId: string): MissionDetail | null {
    const mission = this.getMission(missionId);
    if (!mission) return null;
    return {
      mission,
      tasks: this.listTasks(missionId),
      workerRuns: this.listWorkerRuns(missionId),
      changeSets: this.listChangeSets(missionId),
      friction: this.listFriction(missionId),
      events: this.listEvents(missionId),
      plans: this.listMissionPlans(missionId),
      reviews: this.listMissionReviews(missionId),
      integration: this.getMissionIntegration(missionId),
      acceptance: this.getMissionAcceptance(missionId),
      humanInterventions: this.listHumanInterventions(missionId),
      permissionRequests: this.listPermissionRequests(missionId),
    };
  }

  createChangeSet(input: CreateChangeSetInput): ChangeSetRecord {
    this.db
      .prepare(
        `INSERT INTO changesets
          (id, mission_id, task_id, worker_run_id, base_commit, head_commit,
           branch, changed_files, diff_stat, patch, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.missionId,
        input.taskId,
        input.workerRunId,
        input.baseCommit,
        input.headCommit,
        input.branch,
        JSON.stringify(input.changedFiles),
        JSON.stringify(input.diffStat),
        input.patch,
        this.timestamp(),
      );
    return this.getChangeSet(input.missionId, input.id) as ChangeSetRecord;
  }

  getChangeSet(missionId: string, changeSetId: string): ChangeSetRecord | null {
    const row = this.db
      .prepare("SELECT * FROM changesets WHERE mission_id = ? AND id = ?")
      .get(missionId, changeSetId) as ChangeSetRow | undefined;
    return row ? toChangeSet(row) : null;
  }

  getChangeSetByWorkerRun(workerRunId: string): ChangeSetRecord | null {
    const row = this.db
      .prepare("SELECT * FROM changesets WHERE worker_run_id = ?")
      .get(workerRunId) as ChangeSetRow | undefined;
    return row ? toChangeSet(row) : null;
  }

  listChangeSets(missionId: string): ChangeSetRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM changesets WHERE mission_id = ? ORDER BY created_at, rowid",
      )
      .all(missionId) as unknown as ChangeSetRow[];
    return rows.map(toChangeSet);
  }

  addFriction(input: AddFrictionInput): FrictionRecord {
    this.db
      .prepare(
        `INSERT INTO friction_events
          (id, mission_id, worker_run_id, kind, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.missionId,
        input.workerRunId,
        input.kind,
        input.message,
        this.timestamp(),
      );
    return this.getFriction(input.missionId, input.id) as FrictionRecord;
  }

  getFriction(missionId: string, frictionId: string): FrictionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM friction_events WHERE mission_id = ? AND id = ?")
      .get(missionId, frictionId) as FrictionRow | undefined;
    return row ? toFriction(row) : null;
  }

  listFriction(missionId: string): FrictionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM friction_events WHERE mission_id = ? ORDER BY created_at, rowid",
      )
      .all(missionId) as unknown as FrictionRow[];
    return rows.map(toFriction);
  }

  /** Every recorded Friction, oldest first: Dream's slow-cadence outcome input. */
  listAllFriction(limit = 5_000): FrictionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM friction_events ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(Math.max(1, limit)) as unknown as FrictionRow[];
    return rows.map(toFriction);
  }

  listFrictionForWorkerRun(workerRunId: string): FrictionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM friction_events WHERE worker_run_id = ? ORDER BY created_at, rowid",
      )
      .all(workerRunId) as unknown as FrictionRow[];
    return rows.map(toFriction);
  }

  /**
   * Crash recovery (ADR-0009): any Mission, Task, or Worker Run left in-flight
   * by an unexpected Daemon termination becomes `interrupted` with evidence.
   */
  markInflightAsInterrupted(reason: string): InterruptedRecoverySummary {
    const timestamp = this.timestamp();
    const affected = new Set<string>();
    let missions = 0;
    let tasks = 0;
    let workerRuns = 0;

    this.withTransaction(() => {
      // Eligibility is defined once, in @kuro/core: the SQL placeholders below
      // are derived from the same in-flight state lists the control plane uses.
      const missionRows = this.db
        .prepare(
          `SELECT * FROM missions WHERE state IN (${placeholders(INFLIGHT_MISSION_STATES)})`,
        )
        .all(...INFLIGHT_MISSION_STATES) as unknown as MissionRow[];
      for (const row of missionRows) {
        this.db
          .prepare(
            `UPDATE missions
                SET state = 'interrupted', updated_at = ?, failure_reason = ?
              WHERE id = ?`,
          )
          .run(timestamp, reason, row.id);
        affected.add(row.id);
        missions += 1;
      }

      const taskRows = this.db
        .prepare(
          `SELECT * FROM tasks WHERE state IN (${placeholders(INFLIGHT_TASK_STATES)})`,
        )
        .all(...INFLIGHT_TASK_STATES) as unknown as TaskRow[];
      for (const row of taskRows) {
        this.db
          .prepare("UPDATE tasks SET state = 'interrupted', updated_at = ? WHERE id = ?")
          .run(timestamp, row.id);
        affected.add(row.mission_id);
        tasks += 1;
      }

      const runRows = this.db
        .prepare(
          `SELECT * FROM worker_runs WHERE state IN (${placeholders(INFLIGHT_WORKER_RUN_STATES)})`,
        )
        .all(...INFLIGHT_WORKER_RUN_STATES) as unknown as WorkerRunRow[];
      for (const row of runRows) {
        this.db
          .prepare(
            `UPDATE worker_runs
                SET state = 'interrupted', finished_at = ?, failure_reason = ?
              WHERE id = ?`,
          )
          .run(timestamp, reason, row.id);
        affected.add(row.mission_id);
        workerRuns += 1;
      }

      // A pending authorization request has no live adapter waiting for it
      // after a restart, so it must not look answerable forever. The same is
      // true of a queued intervention whose continuation died with the Daemon.
      this.expirePendingPermissionRequests("daemon_restart");
      this.expirePendingHumanInterventions("daemon_restart");

      for (const missionId of affected) {
        this.appendEvent({
          missionId,
          type: "mission.interrupted",
          payload: { reason, recovery: true },
        });
      }
    });

    return { missions, tasks, workerRuns };
  }

  appendMissionTurn(input: AppendMissionTurnInput): MissionTurnRecord {
    const createdAt = this.timestamp();
    const next = this.db
      .prepare(
        "SELECT COALESCE(MAX(turn_index), 0) + 1 AS turn_index FROM mission_turns WHERE mission_id = ?",
      )
      .get(input.missionId) as { turn_index: number };
    this.db
      .prepare(
        `INSERT INTO mission_turns
          (id, mission_id, turn_index, role, harness_id, content,
           native_session_id, resume_mode, handoff_packet_id,
           context_snapshot_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.missionId,
        next.turn_index,
        input.role,
        input.harnessId ?? null,
        input.content,
        input.nativeSessionId ?? null,
        input.resumeMode ?? null,
        input.handoffPacketId ?? null,
        input.contextSnapshotId ?? null,
        createdAt,
      );
    return this.getMissionTurn(input.id) as MissionTurnRecord;
  }

  getMissionTurn(turnId: string): MissionTurnRecord | null {
    const row = this.db
      .prepare("SELECT * FROM mission_turns WHERE id = ?")
      .get(turnId) as MissionTurnRow | undefined;
    return row ? toTurn(row) : null;
  }

  /**
   * Updates a user turn's continuity provenance after compilation or after a
   * failed native resume falls back to a Handoff Packet.
   */
  updateMissionTurnContinuity(
    turnId: string,
    update: {
      resumeMode: MissionResumeMode;
      nativeSessionId: string | null;
      handoffPacketId: string | null;
      contextSnapshotId: string | null;
    },
  ): MissionTurnRecord {
    this.db
      .prepare(
        `UPDATE mission_turns
            SET resume_mode = ?,
                native_session_id = ?,
                handoff_packet_id = ?,
                context_snapshot_id = ?
          WHERE id = ?`,
      )
      .run(
        update.resumeMode,
        update.nativeSessionId,
        update.handoffPacketId,
        update.contextSnapshotId,
        turnId,
      );
    const updated = this.getMissionTurn(turnId);
    if (!updated) throw new Error(`Mission turn not found: ${turnId}`);
    return updated;
  }

  listMissionTurns(missionId: string): MissionTurnRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM mission_turns WHERE mission_id = ? ORDER BY turn_index",
      )
      .all(missionId) as unknown as MissionTurnRow[];
    return rows.map(toTurn);
  }

  upsertMissionBrief(input: UpsertMissionBriefInput): MissionBriefRecord {
    const updatedAt = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO mission_briefs
          (mission_id, goal, settled_decisions, workspace_state, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(mission_id) DO UPDATE SET
           goal = excluded.goal,
           settled_decisions = excluded.settled_decisions,
           workspace_state = excluded.workspace_state,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.missionId,
        input.goal,
        JSON.stringify(input.settledDecisions),
        JSON.stringify(input.workspaceState),
        updatedAt,
      );
    return this.getMissionBrief(input.missionId) as MissionBriefRecord;
  }

  getMissionBrief(missionId: string): MissionBriefRecord | null {
    const row = this.db
      .prepare("SELECT * FROM mission_briefs WHERE mission_id = ?")
      .get(missionId) as MissionBriefRow | undefined;
    return row ? toBrief(row) : null;
  }

  addMissionPin(input: AddMissionPinInput): MissionPinRecord {
    this.db
      .prepare(
        `INSERT INTO mission_pins
          (id, mission_id, text, origin, locked, source_turn_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.missionId,
        input.text,
        input.origin,
        input.locked ? 1 : 0,
        input.sourceTurnId ?? null,
        this.timestamp(),
      );
    return this.getMissionPin(input.missionId, input.id) as MissionPinRecord;
  }

  getMissionPin(missionId: string, pinId: string): MissionPinRecord | null {
    const row = this.db
      .prepare("SELECT * FROM mission_pins WHERE mission_id = ? AND id = ?")
      .get(missionId, pinId) as MissionPinRow | undefined;
    return row ? toPin(row) : null;
  }

  listMissionPins(missionId: string): MissionPinRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM mission_pins WHERE mission_id = ? ORDER BY created_at, rowid",
      )
      .all(missionId) as unknown as MissionPinRow[];
    return rows.map(toPin);
  }

  setMissionPinLocked(
    missionId: string,
    pinId: string,
    locked: boolean,
  ): MissionPinRecord | null {
    const result = this.db
      .prepare(
        "UPDATE mission_pins SET locked = ? WHERE mission_id = ? AND id = ?",
      )
      .run(locked ? 1 : 0, missionId, pinId);
    return result.changes > 0 ? this.getMissionPin(missionId, pinId) : null;
  }

  removeMissionPin(missionId: string, pinId: string): boolean {
    const result = this.db
      .prepare("DELETE FROM mission_pins WHERE mission_id = ? AND id = ?")
      .run(missionId, pinId);
    return result.changes > 0;
  }

  upsertHarnessSession(input: {
    missionId: string;
    harnessId: HarnessId;
    sessionId: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO harness_sessions (mission_id, harness_id, session_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(mission_id, harness_id) DO UPDATE SET
           session_id = excluded.session_id,
           updated_at = excluded.updated_at`,
      )
      .run(input.missionId, input.harnessId, input.sessionId, this.timestamp());
  }

  getHarnessSession(missionId: string, harnessId: HarnessId): string | null {
    const row = this.db
      .prepare(
        "SELECT * FROM harness_sessions WHERE mission_id = ? AND harness_id = ?",
      )
      .get(missionId, harnessId) as HarnessSessionRow | undefined;
    return row?.session_id ?? null;
  }

  deleteHarnessSession(missionId: string, harnessId: HarnessId): void {
    this.db
      .prepare(
        "DELETE FROM harness_sessions WHERE mission_id = ? AND harness_id = ?",
      )
      .run(missionId, harnessId);
  }

  createHandoffPacket(input: CreateHandoffPacketInput): HandoffPacketRecord {
    this.db
      .prepare(
        `INSERT INTO handoff_packets
          (id, mission_id, from_harness, to_harness, reason, brief, pins,
           included_habit_ids, included_skill_ids, recent_turn_ids,
           recent_turns_included, total_tokens, prompt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.missionId,
        input.fromHarness,
        input.toHarness,
        input.reason,
        JSON.stringify(input.brief),
        JSON.stringify(input.pins),
        JSON.stringify(input.includedHabitIds),
        JSON.stringify(input.includedSkillIds),
        JSON.stringify(input.recentTurnIds),
        input.recentTurnIds.length,
        input.totalTokens,
        input.prompt,
        this.timestamp(),
      );
    return this.getHandoffPacket(input.missionId, input.id) as HandoffPacketRecord;
  }

  getHandoffPacket(
    missionId: string,
    packetId: string,
  ): HandoffPacketRecord | null {
    const row = this.db
      .prepare("SELECT * FROM handoff_packets WHERE mission_id = ? AND id = ?")
      .get(missionId, packetId) as HandoffPacketRow | undefined;
    return row ? toHandoff(row) : null;
  }

  listHandoffPackets(missionId: string): HandoffPacketRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM handoff_packets WHERE mission_id = ? ORDER BY created_at, rowid",
      )
      .all(missionId) as unknown as HandoffPacketRow[];
    return rows.map(toHandoff);
  }

  createContextSnapshot(
    input: CreateContextSnapshotInput,
  ): ContextSnapshotRecord {
    this.db
      .prepare(
        `INSERT INTO context_snapshots
          (id, mission_id, scope, turn_id, worker_run_id, agent_id, home_commit,
           included_rule_ids, excluded_rule_ids, skill_versions,
           token_estimate, content_hash, static_prefix_hash, prompt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.missionId,
        input.scope,
        input.turnId,
        input.workerRunId,
        input.agentId ?? null,
        input.homeCommit,
        JSON.stringify(input.includedRuleIds),
        JSON.stringify(input.excludedRuleIds),
        JSON.stringify(input.skillVersions),
        input.tokenEstimate,
        input.contentHash,
        input.staticPrefixHash,
        input.prompt,
        this.timestamp(),
      );
    return this.getContextSnapshot(input.missionId, input.id) as ContextSnapshotRecord;
  }

  getContextSnapshot(
    missionId: string,
    snapshotId: string,
  ): ContextSnapshotRecord | null {
    const row = this.db
      .prepare("SELECT * FROM context_snapshots WHERE mission_id = ? AND id = ?")
      .get(missionId, snapshotId) as ContextSnapshotRow | undefined;
    return row ? toSnapshot(row) : null;
  }

  listContextSnapshots(missionId: string): ContextSnapshotRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM context_snapshots WHERE mission_id = ? ORDER BY created_at, rowid",
      )
      .all(missionId) as unknown as ContextSnapshotRow[];
    return rows.map(toSnapshot);
  }

  /**
   * Every persisted Context Snapshot's METADATA, oldest first (no `prompt`).
   * Idle `Dream` must not load megabytes of compiled prompt text on the main
   * thread; it only needs attribution ids, budget flags, and timestamps.
   */
  listAllContextSnapshotMetadata(limit = 5_000): ContextSnapshotMetadata[] {
    const rows = this.db
      .prepare(
        `SELECT id, mission_id, scope, turn_id, worker_run_id, agent_id,
                home_commit, included_rule_ids, excluded_rule_ids,
                skill_versions, token_estimate, content_hash,
                static_prefix_hash, created_at
           FROM context_snapshots
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?`,
      )
      .all(Math.max(1, limit)) as unknown as ContextSnapshotRow[];
    return rows.map((row) => {
      const { prompt: _prompt, ...metadata } = toSnapshot(row);
      return metadata;
    });
  }

  /** Resolves one Friction id without knowing its Mission (Dream attribution). */
  findFriction(frictionId: string): FrictionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM friction_events WHERE id = ?")
      .get(frictionId) as FrictionRow | undefined;
    return row ? toFriction(row) : null;
  }

  /** Resolves one Context Snapshot id across Missions (Dream attribution). */
  findContextSnapshot(snapshotId: string): ContextSnapshotRecord | null {
    const row = this.db
      .prepare("SELECT * FROM context_snapshots WHERE id = ?")
      .get(snapshotId) as ContextSnapshotRow | undefined;
    return row ? toSnapshot(row) : null;
  }

  createHumanIntervention(
    input: CreateHumanInterventionInput,
  ): HumanInterventionRecord {
    this.db
      .prepare(
        `INSERT INTO human_interventions
          (id, mission_id, worker_run_id, task_id, message, strategy, outcome,
           resulting_worker_run_id, leader_notified, source,
           leader_sync_delivered, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, 0, ?)`,
      )
      .run(
        input.id,
        input.missionId,
        input.workerRunId,
        input.taskId,
        input.message,
        input.strategy,
        input.leaderNotified ? 1 : 0,
        input.source ?? "user",
        this.timestamp(),
      );
    return this.getHumanIntervention(
      input.missionId,
      input.id,
    ) as HumanInterventionRecord;
  }

  getHumanIntervention(
    missionId: string,
    interventionId: string,
  ): HumanInterventionRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM human_interventions WHERE mission_id = ? AND id = ?",
      )
      .get(missionId, interventionId) as HumanInterventionRow | undefined;
    return row ? toHumanIntervention(row) : null;
  }

  listHumanInterventions(missionId: string): HumanInterventionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM human_interventions WHERE mission_id = ? ORDER BY created_at, rowid",
      )
      .all(missionId) as unknown as HumanInterventionRow[];
    return rows.map(toHumanIntervention);
  }

  /**
   * Every interjection recorded against a Task, oldest first. A follow-up
   * Worker Run attempt recompiles its objective from these rows, so a queued
   * message is never lost between attempts.
   */
  listHumanInterventionsForTask(taskId: string): HumanInterventionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM human_interventions WHERE task_id = ? ORDER BY created_at, rowid",
      )
      .all(taskId) as unknown as HumanInterventionRow[];
    return rows.map(toHumanIntervention);
  }

  updateHumanIntervention(
    missionId: string,
    interventionId: string,
    input: UpdateHumanInterventionInput,
  ): HumanInterventionRecord {
    this.db
      .prepare(
        `UPDATE human_interventions
            SET outcome = ?,
                resulting_worker_run_id = COALESCE(?, resulting_worker_run_id),
                leader_notified = COALESCE(?, leader_notified),
                strategy = COALESCE(?, strategy),
                leader_sync_delivered = COALESCE(?, leader_sync_delivered)
          WHERE mission_id = ? AND id = ?`,
      )
      .run(
        input.outcome,
        input.resultingWorkerRunId ?? null,
        input.leaderNotified === undefined ? null : input.leaderNotified ? 1 : 0,
        input.strategy ?? null,
        input.leaderSyncDelivered === undefined
          ? null
          : input.leaderSyncDelivered
            ? 1
            : 0,
        missionId,
        interventionId,
      );
    const updated = this.getHumanIntervention(missionId, interventionId);
    if (!updated) {
      throw new Error(`Human intervention not found: ${interventionId}`);
    }
    return updated;
  }

  /**
   * Synchronization notices the Leader has not consumed yet, oldest first. A
   * notice is delivered only once: the next Leader turn injects it into the
   * volatile context suffix and then marks it delivered.
   */
  listUndeliveredHumanInterventions(
    missionId: string,
  ): HumanInterventionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM human_interventions
          WHERE mission_id = ? AND leader_sync_delivered = 0
          ORDER BY created_at, rowid`,
      )
      .all(missionId) as unknown as HumanInterventionRow[];
    return rows.map(toHumanIntervention);
  }

  /**
   * Marks synchronization notices as consumed by a Leader turn. Called only
   * after the turn actually ran, so a crash during preparation replays them.
   */
  markHumanInterventionsLeaderSyncDelivered(
    missionId: string,
    interventionIds: readonly string[],
  ): void {
    if (interventionIds.length === 0) return;
    const statement = this.db.prepare(
      `UPDATE human_interventions
          SET leader_sync_delivered = 1
        WHERE mission_id = ? AND id = ?`,
    );
    this.withTransaction(() => {
      for (const interventionId of interventionIds) {
        statement.run(missionId, interventionId);
      }
    });
  }

  /**
   * Crash recovery: an intervention that was still `pending` has no live
   * continuation to settle it, so it must not look answerable forever.
   */
  expirePendingHumanInterventions(reason: string): number {
    const result = this.db
      .prepare(
        `UPDATE human_interventions
            SET outcome = 'expired'
          WHERE outcome = 'pending'`,
      )
      .run();
    void reason;
    return Number(result.changes);
  }

  createPermissionRequest(
    input: CreatePermissionRequestInput,
  ): PermissionRequestRecord {
    this.db
      .prepare(
        `INSERT INTO permission_requests
          (id, mission_id, worker_run_id, task_id, agent_id, permission_mode,
           kind, action, reason, state, decision_note, created_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
      )
      .run(
        input.id,
        input.missionId,
        input.workerRunId,
        input.taskId,
        input.agentId,
        input.permissionMode,
        input.kind,
        input.action,
        input.reason,
        this.timestamp(),
      );
    return this.getPermissionRequest(
      input.missionId,
      input.id,
    ) as PermissionRequestRecord;
  }

  getPermissionRequest(
    missionId: string,
    requestId: string,
  ): PermissionRequestRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM permission_requests WHERE mission_id = ? AND id = ?",
      )
      .get(missionId, requestId) as PermissionRequestRow | undefined;
    return row ? toPermissionRequest(row) : null;
  }

  listPermissionRequests(
    missionId: string,
    workerRunId?: string,
  ): PermissionRequestRecord[] {
    const rows = workerRunId
      ? (this.db
          .prepare(
            "SELECT * FROM permission_requests WHERE mission_id = ? AND worker_run_id = ? ORDER BY created_at, rowid",
          )
          .all(missionId, workerRunId) as unknown as PermissionRequestRow[])
      : (this.db
          .prepare(
            "SELECT * FROM permission_requests WHERE mission_id = ? ORDER BY created_at, rowid",
          )
          .all(missionId) as unknown as PermissionRequestRow[]);
    return rows.map(toPermissionRequest);
  }

  listPendingPermissionRequests(
    missionId?: string,
  ): PermissionRequestRecord[] {
    const rows = missionId
      ? (this.db
          .prepare(
            "SELECT * FROM permission_requests WHERE mission_id = ? AND state = 'pending' ORDER BY created_at, rowid",
          )
          .all(missionId) as unknown as PermissionRequestRow[])
      : (this.db
          .prepare(
            "SELECT * FROM permission_requests WHERE state = 'pending' ORDER BY created_at, rowid",
          )
          .all() as unknown as PermissionRequestRow[]);
    return rows.map(toPermissionRequest);
  }

  decidePermissionRequest(
    missionId: string,
    requestId: string,
    state: Exclude<PermissionRequestState, "pending">,
    note: string | null,
  ): PermissionRequestRecord {
    const result = this.db
      .prepare(
        `UPDATE permission_requests
            SET state = ?, decision_note = ?, decided_at = ?
          WHERE mission_id = ? AND id = ? AND state = 'pending'`,
      )
      .run(state, note, this.timestamp(), missionId, requestId);
    const updated = this.getPermissionRequest(missionId, requestId);
    if (!updated) {
      throw new Error(`Permission request not found: ${requestId}`);
    }
    if (result.changes === 0 && updated.state === "pending") {
      throw new Error(`Permission request ${requestId} could not be settled`);
    }
    return updated;
  }

  /**
   * Crash recovery: a request no live run is waiting on can never be answered,
   * so it settles as `expired` instead of blocking a future Client forever.
   */
  expirePendingPermissionRequests(reason: string): number {
    const result = this.db
      .prepare(
        `UPDATE permission_requests
            SET state = 'expired', decision_note = ?, decided_at = ?
          WHERE state = 'pending'`,
      )
      .run(reason, this.timestamp());
    return Number(result.changes);
  }

  close(): void {
    this.db.close();
    this.ownership?.release();
  }

  private nextSequence(missionId: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM mission_events WHERE mission_id = ?",
      )
      .get(missionId) as { sequence: number };
    return row.sequence + 1;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function toMission(row: MissionRow): MissionRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    objective: row.objective,
    state: row.state as MissionState,
    mode: row.mode as "solo" | "squad",
    squadId: row.squad_id,
    leaderAgentId: row.leader_agent_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    failureReason: row.failure_reason,
  };
}

function toTask(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    objective: row.objective,
    acceptanceCriteria: JSON.parse(row.acceptance_criteria) as string[],
    writeScope: JSON.parse(row.write_scope) as string[],
    dependsOn: JSON.parse(row.depends_on) as string[],
    state: row.state as TaskState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toWorkerRun(row: WorkerRunRow): WorkerRunRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    taskId: row.task_id,
    attempt: row.attempt,
    agentId: row.agent_id,
    harnessId: row.harness_id as HarnessId,
    state: row.state as WorkerRunState,
    contextSnapshotId: row.context_snapshot_id,
    worktreePath: row.worktree_path,
    branch: row.branch,
    permissionMode: row.permission_mode as AgentPermissionMode,
    summary: row.summary,
    nativeSessionId: row.native_session_id,
    baseCommit: row.base_commit,
    preservedWorktree: row.preserved_worktree === 1,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    failureReason: row.failure_reason,
  };
}

function toChangeSet(row: ChangeSetRow): ChangeSetRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    taskId: row.task_id,
    workerRunId: row.worker_run_id,
    baseCommit: row.base_commit,
    headCommit: row.head_commit,
    branch: row.branch,
    changedFiles: JSON.parse(row.changed_files) as string[],
    diffStat: JSON.parse(row.diff_stat) as ChangeSetRecord["diffStat"],
    patch: row.patch,
    createdAt: row.created_at,
  };
}

function toFriction(row: FrictionRow): FrictionRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    workerRunId: row.worker_run_id,
    kind: row.kind as FrictionKind,
    message: row.message,
    createdAt: row.created_at,
  };
}

function toPlan(row: MissionPlanRow): MissionPlanRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    revision: row.revision,
    summary: row.summary,
    dispatches: JSON.parse(row.dispatches) as MissionPlanDispatch[],
    state: row.state as MissionPlanRecord["state"],
    decisionNote: row.decision_note,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

function toReview(row: MissionReviewRow): MissionReviewRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    changeSetId: row.change_set_id,
    integrated: row.integrated === 1,
    verdict: row.verdict as MissionReviewRecord["verdict"],
    summary: row.summary,
    findings: JSON.parse(row.findings) as string[],
    reviewerWorkerRunId: row.reviewer_worker_run_id,
    reworkTaskId: row.rework_task_id,
    createdAt: row.created_at,
  };
}

function toIntegration(row: MissionIntegrationRow): MissionIntegrationRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    branch: row.branch,
    baseCommit: row.base_commit,
    headCommit: row.head_commit,
    state: row.state as MissionIntegrationRecord["state"],
    mergedChangeSetIds: JSON.parse(row.merged_change_set_ids) as string[],
    changedFiles: JSON.parse(row.changed_files) as string[],
    conflicts: JSON.parse(
      row.conflicts,
    ) as MissionIntegrationRecord["conflicts"],
    crossMissionOverlaps: JSON.parse(
      row.cross_mission_overlaps,
    ) as MissionIntegrationRecord["crossMissionOverlaps"],
    worktreePath: row.worktree_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toEvolution(row: EvolutionRow): EvolutionRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    projectId: row.project_id,
    targetKind: row.target_kind as EvolutionTargetKind,
    targetId: row.target_id,
    targetTitle: row.target_title,
    targetPath: row.target_path,
    origin: (row.origin ?? "reflection") as EvolutionOrigin,
    action: (row.action ?? "update") as EvolutionAction,
    archived: row.archived === 1,
    title: row.title,
    signal: row.signal as EvolutionSignal,
    rationale: row.rationale,
    delta: JSON.parse(row.delta) as EvolutionRecord["delta"],
    baseCommit: row.base_commit,
    commitHash: row.commit_hash,
    status: row.status as EvolutionStatus,
    revertCommit: row.revert_commit,
    rollbackReason: row.rollback_reason,
    evidence: JSON.parse(row.evidence) as EvolutionRecord["evidence"],
    diffLines: JSON.parse(row.diff_lines) as EvolutionRecord["diffLines"],
    tokenDelta: row.token_delta,
    createdAt: row.created_at,
    appliedAt: row.applied_at,
    revertedAt: row.reverted_at,
  };
}

function toAcceptance(row: MissionAcceptanceRow): MissionAcceptanceRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    strategy: row.strategy as MissionAcceptanceRecord["strategy"],
    branch: row.branch,
    primaryBranch: row.primary_branch,
    commit: row.merge_commit,
    note: row.note,
    pullRequestTitle: row.pull_request_title,
    pullRequestBody: row.pull_request_body,
    createdAt: row.created_at,
  };
}

function toBrief(row: MissionBriefRow): MissionBriefRecord {
  return {
    missionId: row.mission_id,
    goal: row.goal,
    settledDecisions: JSON.parse(row.settled_decisions) as string[],
    workspaceState: JSON.parse(row.workspace_state) as ThreadBrief["workspaceState"],
    updatedAt: row.updated_at,
  };
}

function toPin(row: MissionPinRow): MissionPinRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    text: row.text,
    origin: row.origin as "auto" | "manual",
    locked: row.locked === 1,
    sourceTurnId: row.source_turn_id,
    createdAt: row.created_at,
  };
}

function toTurn(row: MissionTurnRow): MissionTurnRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    turnIndex: row.turn_index,
    role: row.role as MissionTurnRole,
    harnessId: row.harness_id as HarnessId | null,
    content: row.content,
    nativeSessionId: row.native_session_id,
    resumeMode: row.resume_mode as MissionResumeMode | null,
    handoffPacketId: row.handoff_packet_id,
    contextSnapshotId: row.context_snapshot_id,
    createdAt: row.created_at,
  };
}

function toHandoff(row: HandoffPacketRow): HandoffPacketRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    fromHarness: row.from_harness as HarnessId,
    toHarness: row.to_harness as HarnessId,
    reason: row.reason as HandoffReason,
    brief: JSON.parse(row.brief) as ThreadBrief,
    pins: JSON.parse(row.pins) as MissionPinRecord[],
    includedHabitIds: JSON.parse(row.included_habit_ids) as string[],
    includedSkillIds: JSON.parse(row.included_skill_ids) as string[],
    recentTurnIds: JSON.parse(row.recent_turn_ids) as string[],
    recentTurnsIncluded: row.recent_turns_included,
    totalTokens: row.total_tokens,
    prompt: row.prompt,
    createdAt: row.created_at,
  };
}

function toSnapshot(row: ContextSnapshotRow): ContextSnapshotRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    scope: row.scope as ContextSnapshotScope,
    turnId: row.turn_id,
    workerRunId: row.worker_run_id,
    agentId: row.agent_id,
    homeCommit: row.home_commit,
    includedRuleIds: JSON.parse(row.included_rule_ids) as string[],
    excludedRuleIds: JSON.parse(row.excluded_rule_ids) as string[],
    skillVersions: JSON.parse(row.skill_versions) as Record<string, string>,
    tokenEstimate: row.token_estimate,
    contentHash: row.content_hash,
    staticPrefixHash: row.static_prefix_hash,
    prompt: row.prompt,
    createdAt: row.created_at,
  };
}

function toHumanIntervention(row: HumanInterventionRow): HumanInterventionRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    workerRunId: row.worker_run_id,
    taskId: row.task_id,
    message: row.message,
    strategy: row.strategy as HumanInterventionStrategy,
    outcome: row.outcome as HumanInterventionOutcome,
    resultingWorkerRunId: row.resulting_worker_run_id,
    leaderNotified: row.leader_notified === 1,
    source: row.source === "leader" ? "leader" : "user",
    leaderSyncDelivered: row.leader_sync_delivered === 1,
    createdAt: row.created_at,
  };
}

function toPermissionRequest(row: PermissionRequestRow): PermissionRequestRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    workerRunId: row.worker_run_id,
    taskId: row.task_id,
    agentId: row.agent_id,
    permissionMode: row.permission_mode as AgentPermissionMode,
    kind: row.kind as PermissionRequestRecord["kind"],
    action: row.action,
    reason: row.reason,
    state: row.state as PermissionRequestState,
    decisionNote: row.decision_note,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

function toEvent(row: EventRow): MissionEvent {
  return {
    id: row.id,
    missionId: row.mission_id,
    sequence: row.sequence,
    type: row.type as MissionEventType,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}
