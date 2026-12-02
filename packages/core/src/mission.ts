import { z } from "zod";
import {
  agentPermissionModeSchema,
  harnessIdSchema,
  type AgentPermissionMode,
} from "./harness.ts";
import {
  humanInterventionRecordSchema,
  permissionRequestRecordSchema,
} from "./permission.ts";
import type {
  HumanInterventionRecord,
  PermissionRequestRecord,
} from "./permission.ts";

/**
 * Authoritative control-plane state machine (ADR-0007). The Daemon owns every
 * transition; Harnesses only ever propose work.
 */

export const MISSION_STATES = [
  "created",
  "planning",
  "awaiting_approval",
  "executing",
  "verifying",
  "awaiting_acceptance",
  "completed",
  "failed",
  "interrupted",
] as const;

export type MissionState = (typeof MISSION_STATES)[number];

export const missionStateSchema = z.enum(MISSION_STATES);

export const TASK_STATES = [
  "pending",
  "running",
  "completed",
  "failed",
  "interrupted",
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const taskStateSchema = z.enum(TASK_STATES);

export const WORKER_RUN_STATES = [
  "pending",
  "running",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "timed_out",
] as const;

export type WorkerRunState = (typeof WORKER_RUN_STATES)[number];

export const workerRunStateSchema = z.enum(WORKER_RUN_STATES);

const MISSION_TRANSITIONS: Record<MissionState, readonly MissionState[]> = {
  created: ["planning", "failed", "interrupted"],
  planning: ["awaiting_approval", "executing", "failed", "interrupted"],
  // A proposed dispatch plan waits for the user. Approving starts execution;
  // rejecting or editing goes back to planning with a settled decision.
  awaiting_approval: ["planning", "executing", "failed", "interrupted"],
  // `verifying` is the read-only Reviewer audit and bounded rework loop.
  // A Mission with no integrated delivery still closes directly (Solo/legacy),
  // while an integrated one must pass through the human acceptance boundary.
  executing: [
    "awaiting_approval",
    "verifying",
    "awaiting_acceptance",
    "completed",
    "failed",
    "interrupted",
  ],
  // Matching a rejected review goes back to executing for a rework attempt.
  verifying: ["executing", "awaiting_acceptance", "failed", "interrupted"],
  // Only the human acceptance boundary may close an integrated delivery; a
  // follow-up polish request re-enters execution inside the same Mission.
  awaiting_acceptance: ["executing", "completed", "failed", "interrupted"],
  completed: [],
  failed: [],
  interrupted: [],
};

export function canTransitionMission(
  from: MissionState,
  to: MissionState,
): boolean {
  return MISSION_TRANSITIONS[from].includes(to);
}

export class InvalidMissionTransitionError extends Error {
  readonly from: MissionState;
  readonly to: MissionState;

  constructor(from: MissionState, to: MissionState) {
    super(`Illegal Mission transition: ${from} -> ${to}`);
    this.name = "InvalidMissionTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function assertMissionTransition(
  from: MissionState,
  to: MissionState,
): void {
  if (!canTransitionMission(from, to)) {
    throw new InvalidMissionTransitionError(from, to);
  }
}

export const TERMINAL_MISSION_STATES: readonly MissionState[] = [
  "completed",
  "failed",
  "interrupted",
];

export function isTerminalMissionState(state: MissionState): boolean {
  return TERMINAL_MISSION_STATES.includes(state);
}

/**
 * Terminal Mission events, derived from the terminal Mission states (ADR-0007):
 * the exhaustive `Record` keeps both lists in lockstep, so a new terminal state
 * cannot ship without its terminal event (and vice versa).
 */
const MISSION_EVENT_FOR_TERMINAL_STATE: Record<
  MissionState,
  MissionEventType | null
> = {
  created: null,
  planning: null,
  awaiting_approval: null,
  executing: null,
  verifying: null,
  awaiting_acceptance: null,
  completed: "mission.completed",
  failed: "mission.failed",
  interrupted: "mission.interrupted",
};

export const TERMINAL_MISSION_EVENT_TYPES: readonly MissionEventType[] =
  Object.values(MISSION_EVENT_FOR_TERMINAL_STATE).filter(
    (type): type is MissionEventType => type !== null,
  );

/** True for the events that close a Mission's SSE stream. */
export function isTerminalMissionEventType(type: MissionEventType): boolean {
  return TERMINAL_MISSION_EVENT_TYPES.includes(type);
}

export const INFLIGHT_MISSION_STATES: readonly MissionState[] = [
  "created",
  "planning",
  "executing",
];

/**
 * Mission states that still hold live work. Idle consolidation must treat every
 * one of these as "busy", including `verifying` where a Reviewer runs and
 * `awaiting_approval` where a Leader is waiting on a human decision.
 */
export const ACTIVE_MISSION_STATES: readonly MissionState[] = [
  "created",
  "planning",
  "awaiting_approval",
  "executing",
  "verifying",
];

export function isActiveMissionState(state: MissionState): boolean {
  return ACTIVE_MISSION_STATES.includes(state);
}

export function isInflightMissionState(state: MissionState): boolean {
  return INFLIGHT_MISSION_STATES.includes(state);
}

export const INFLIGHT_TASK_STATES: readonly TaskState[] = [
  "pending",
  "running",
];

export function isInflightTaskState(state: TaskState): boolean {
  return INFLIGHT_TASK_STATES.includes(state);
}

export const INFLIGHT_WORKER_RUN_STATES: readonly WorkerRunState[] = [
  "pending",
  "running",
];

export function isInflightWorkerRunState(state: WorkerRunState): boolean {
  return INFLIGHT_WORKER_RUN_STATES.includes(state);
}

export type MissionMode = "solo" | "squad";

export const missionModeSchema = z.enum(["solo", "squad"]);

export interface MissionRecord {
  id: string;
  projectId: string;
  objective: string;
  state: MissionState;
  mode: MissionMode;
  squadId: string;
  leaderAgentId: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  failureReason: string | null;
}

export const missionRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  objective: z.string().min(1),
  state: missionStateSchema,
  mode: missionModeSchema,
  squadId: z.string().min(1),
  leaderAgentId: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().min(1).nullable(),
  failureReason: z.string().min(1).nullable(),
});

export interface TaskRecord {
  id: string;
  missionId: string;
  objective: string;
  /** Explicit acceptance criteria the dispatched Agent must satisfy. */
  acceptanceCriteria: string[];
  /** Files or directories the Agent is expected to write, for scoping. */
  writeScope: string[];
  /** Tasks of the same Mission that must complete before this one may run. */
  dependsOn: string[];
  state: TaskState;
  createdAt: string;
  updatedAt: string;
}

export const taskRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  objective: z.string().min(1),
  acceptanceCriteria: z.array(z.string()).default([]),
  writeScope: z.array(z.string()).default([]),
  dependsOn: z.array(z.string()).default([]),
  state: taskStateSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export interface WorkerRunRecord {
  id: string;
  missionId: string;
  taskId: string;
  /** 1-based attempt ordinal under the Task, across Harness reroutes. */
  attempt: number;
  agentId: string;
  harnessId: z.infer<typeof harnessIdSchema>;
  state: WorkerRunState;
  /** The immutable Context Snapshot this attempt executed against. */
  contextSnapshotId: string | null;
  /** Daemon-managed worktree checkout for writable Runs; `null` otherwise. */
  worktreePath: string | null;
  branch: string | null;
  /** The Agent's permission boundary captured when the attempt was admitted. */
  permissionMode: AgentPermissionMode;
  /** The attempt's own closing summary, persisted so status stays historical. */
  summary: string | null;
  /** Native Harness session handle this attempt produced, for a later resume. */
  nativeSessionId: string | null;
  /**
   * The commit this attempt's ChangeSet diffs from. A follow-up attempt keeps
   * the original base so its delivery includes BOTH attempts' work.
   */
  baseCommit: string | null;
  /**
   * True when this attempt's checkout was deliberately PRESERVED on disk: either
   * a checkpoint that could not be committed (uncommitted work for a human to
   * recover) or a committed checkpoint from an explicit human pause. Boot
   * recovery must never sweep such a checkout (or its branch) away.
   */
  preservedWorktree: boolean;
  startedAt: string;
  finishedAt: string | null;
  failureReason: string | null;
}

export const workerRunRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  taskId: z.string().min(1),
  attempt: z.number().int().positive().default(1),
  agentId: z.string().min(1),
  harnessId: harnessIdSchema,
  state: workerRunStateSchema,
  contextSnapshotId: z.string().min(1).nullable().default(null),
  worktreePath: z.string().min(1).nullable().default(null),
  branch: z.string().min(1).nullable().default(null),
  permissionMode: agentPermissionModeSchema.default("read-only"),
  summary: z.string().nullable().default(null),
  nativeSessionId: z.string().min(1).nullable().default(null),
  baseCommit: z.string().min(1).nullable().default(null),
  preservedWorktree: z.boolean().default(false),
  startedAt: z.string().min(1),
  finishedAt: z.string().min(1).nullable(),
  failureReason: z.string().min(1).nullable(),
});

/** A commit-bounded delivery produced by one writable Worker Run. */
export interface ChangeSetRecord {
  id: string;
  missionId: string;
  taskId: string;
  workerRunId: string;
  baseCommit: string;
  headCommit: string;
  branch: string;
  changedFiles: string[];
  diffStat: { filesChanged: number; insertions: number; deletions: number };
  /** Full unified diff `baseCommit..headCommit`, inspectable over MCP/HTTP. */
  patch: string;
  createdAt: string;
}

export const changeSetRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  taskId: z.string().min(1),
  workerRunId: z.string().min(1),
  baseCommit: z.string().min(1),
  headCommit: z.string().min(1),
  branch: z.string().min(1),
  changedFiles: z.array(z.string()),
  diffStat: z.object({
    filesChanged: z.number().int().nonnegative(),
    insertions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  }),
  patch: z.string(),
  createdAt: z.string().min(1),
});

/**
 * The current (non-superseded) ChangeSet of every Task, in Task order. A Task
 * that produced several attempts delivers only its latest one, so an overlap,
 * integration, or review decision never reads work that was already replaced.
 */
export function latestChangeSetPerTask(
  changeSets: readonly ChangeSetRecord[],
): ChangeSetRecord[] {
  const latest = new Map<
    string,
    { changeSet: ChangeSetRecord; index: number }
  >();
  for (const [index, changeSet] of changeSets.entries()) {
    latest.set(changeSet.taskId, { changeSet, index });
  }
  return [...latest.values()]
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.changeSet);
}

export const FRICTION_KINDS = [
  "worker_failed",
  "worker_cancelled",
  "worker_timed_out",
  "worker_interrupted",
  "worktree_setup_failed",
  "write_scope_violation",
  "review_rejected",
  "rework_budget_exhausted",
  "integration_conflict",
  "acceptance_blocked",
  "human_intervention",
  "permission_denied",
] as const;

export type FrictionKind = (typeof FRICTION_KINDS)[number];

export const frictionKindSchema = z.enum(FRICTION_KINDS);

/** Structured evidence a failed, cancelled, or timed-out Run was observed. */
export interface FrictionRecord {
  id: string;
  missionId: string;
  workerRunId: string | null;
  kind: FrictionKind;
  message: string;
  createdAt: string;
}

export const frictionRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  workerRunId: z.string().min(1).nullable(),
  kind: frictionKindSchema,
  message: z.string(),
  createdAt: z.string().min(1),
});

/**
 * The estimated cost tier a Leader attaches to one planned dispatch. It is a
 * coarse, human-reviewable signal, never a budget the Daemon can be talked out
 * of by a Harness.
 */
export const COST_TIERS = ["low", "medium", "high"] as const;

export type CostTier = (typeof COST_TIERS)[number];

export const costTierSchema = z.enum(COST_TIERS);

/** One planned Worker dispatch inside a multi-Agent plan proposal. */
export interface MissionPlanDispatch {
  agentId: string;
  objective: string;
  writeScope: string[];
  estimatedCostTier: CostTier;
}

export const missionPlanDispatchSchema = z.object({
  agentId: z.string().min(1),
  objective: z.string().min(1),
  writeScope: z.array(z.string()).default([]),
  estimatedCostTier: costTierSchema,
});

export const PLAN_STATES = [
  "pending",
  "approved",
  "rejected",
  "superseded",
] as const;

export type PlanState = (typeof PLAN_STATES)[number];

export const planStateSchema = z.enum(PLAN_STATES);

/**
 * A Leader's concise dispatch plan for complex multi-Agent work. The Mission
 * waits in `awaiting_approval` until the user approves, rejects, or edits it.
 */
export interface MissionPlanRecord {
  id: string;
  missionId: string;
  /** 1-based revision; an approved/rejected plan is never rewritten in place. */
  revision: number;
  summary: string;
  dispatches: MissionPlanDispatch[];
  state: PlanState;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export const missionPlanRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  revision: z.number().int().positive(),
  summary: z.string(),
  dispatches: z.array(missionPlanDispatchSchema),
  state: planStateSchema,
  decisionNote: z.string().nullable(),
  createdAt: z.string().min(1),
  decidedAt: z.string().min(1).nullable(),
});

export const REVIEW_VERDICTS = ["approved", "rejected"] as const;

export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const reviewVerdictSchema = z.enum(REVIEW_VERDICTS);

/** Structured evidence of one read-only Reviewer audit. */
export interface MissionReviewRecord {
  id: string;
  missionId: string;
  /** The single ChangeSet audited, or `null` for the integrated delivery. */
  changeSetId: string | null;
  integrated: boolean;
  verdict: ReviewVerdict;
  summary: string;
  findings: string[];
  /** The read-only Worker Run that produced this audit, when recorded. */
  reviewerWorkerRunId: string | null;
  /** The Task a rejection asks to rework, when known. */
  reworkTaskId: string | null;
  createdAt: string;
}

export const missionReviewRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  changeSetId: z.string().min(1).nullable(),
  integrated: z.boolean(),
  verdict: reviewVerdictSchema,
  summary: z.string(),
  findings: z.array(z.string()),
  reviewerWorkerRunId: z.string().min(1).nullable(),
  reworkTaskId: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});

export const INTEGRATION_STATES = ["merged", "conflict"] as const;

export type IntegrationState = (typeof INTEGRATION_STATES)[number];

export const integrationStateSchema = z.enum(INTEGRATION_STATES);

export const INTEGRATION_CONFLICT_KINDS = [
  "file_overlap",
  "git_conflict",
] as const;

export type IntegrationConflictKind =
  (typeof INTEGRATION_CONFLICT_KINDS)[number];

export const integrationConflictKindSchema = z.enum(INTEGRATION_CONFLICT_KINDS);

/** One reason a multi-ChangeSet integration was refused or aborted. */
export interface MissionIntegrationConflict {
  kind: IntegrationConflictKind;
  /** The offending file, or `null` for a whole-merge failure. */
  path: string | null;
  /** The ChangeSets involved, in integration order. */
  changeSetIds: string[];
  detail: string;
}

export const missionIntegrationConflictSchema = z.object({
  kind: integrationConflictKindSchema,
  path: z.string().nullable(),
  changeSetIds: z.array(z.string()),
  detail: z.string(),
});

/** A warning that a concurrent Mission in the same Project touches a file. */
export interface CrossMissionFileOverlap {
  missionId: string;
  path: string;
}

export const crossMissionFileOverlapSchema = z.object({
  missionId: z.string().min(1),
  path: z.string().min(1),
});

/**
 * The authoritative record of one `mission_integrate` attempt. A conflict row
 * proves the Daemon aborted the merge and left no integration branch behind.
 */
export interface MissionIntegrationRecord {
  id: string;
  missionId: string;
  branch: string;
  baseCommit: string;
  headCommit: string;
  state: IntegrationState;
  mergedChangeSetIds: string[];
  changedFiles: string[];
  conflicts: MissionIntegrationConflict[];
  crossMissionOverlaps: CrossMissionFileOverlap[];
  /** Kept until acceptance so the user can open it externally. */
  worktreePath: string | null;
  createdAt: string;
  updatedAt: string;
}

export const missionIntegrationRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  branch: z.string().min(1),
  baseCommit: z.string().min(1),
  headCommit: z.string().min(1),
  state: integrationStateSchema,
  mergedChangeSetIds: z.array(z.string()),
  changedFiles: z.array(z.string()),
  conflicts: z.array(missionIntegrationConflictSchema),
  crossMissionOverlaps: z.array(crossMissionFileOverlapSchema),
  worktreePath: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const ACCEPTANCE_STRATEGIES = [
  "merge",
  "keep_branch",
  "pr_handoff",
] as const;

export type AcceptanceStrategy = (typeof ACCEPTANCE_STRATEGIES)[number];

export const acceptanceStrategySchema = z.enum(ACCEPTANCE_STRATEGIES);

/** How the human finally accepted an integrated delivery. */
export interface MissionAcceptanceRecord {
  id: string;
  missionId: string;
  strategy: AcceptanceStrategy;
  branch: string;
  primaryBranch: string | null;
  commit: string | null;
  note: string | null;
  /** The PR handoff title/body the human was shown, so a reopen still shows it. */
  pullRequestTitle: string | null;
  pullRequestBody: string | null;
  createdAt: string;
}

export const missionAcceptanceRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  strategy: acceptanceStrategySchema,
  branch: z.string().min(1),
  primaryBranch: z.string().min(1).nullable(),
  commit: z.string().min(1).nullable(),
  note: z.string().nullable(),
  pullRequestTitle: z.string().nullable().default(null),
  pullRequestBody: z.string().nullable().default(null),
  createdAt: z.string().min(1),
});

/** The user-facing actions the acceptance boundary currently offers. */
export const ACCEPTANCE_ACTIONS = [
  "merge",
  "keep_branch",
  "pr_handoff",
  "polish",
] as const;

export type AcceptanceAction = (typeof ACCEPTANCE_ACTIONS)[number];

export const acceptanceActionSchema = z.enum(ACCEPTANCE_ACTIONS);

export const MISSION_EVENT_TYPES = [
  "mission.created",
  "mission.state_changed",
  "mission.completed",
  "mission.failed",
  "mission.interrupted",
  "mission.plan_submitted",
  "mission.plan_approved",
  "mission.plan_rejected",
  "mission.plan_edited",
  "mission.review_recorded",
  "mission.integrated",
  "mission.accepted",
  "mission.follow_up_requested",
  "permission.requested",
  "permission.decided",
  "human.intervention",
  "human.intervention.applied",
  "leader.synchronized",
  "task.created",
  "task.state_changed",
  "worker_run.started",
  "worker_run.completed",
  "worker_run.failed",
  "worker_run.cancelled",
  "worker_run.timed_out",
  "changeset.created",
  "friction.recorded",
  "harness.output",
  "harness.tool",
  "harness.token_usage",
] as const;

export type MissionEventType = (typeof MISSION_EVENT_TYPES)[number];

export const missionEventTypeSchema = z.enum(MISSION_EVENT_TYPES);

/** A structured, ordered execution event; the SSE stream and SQLite share it. */
export interface MissionEvent {
  id: number;
  missionId: string;
  sequence: number;
  type: MissionEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export const missionEventSchema = z.object({
  id: z.number().int().nonnegative(),
  missionId: z.string().min(1),
  sequence: z.number().int().positive(),
  type: missionEventTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string().min(1),
});

export interface MissionDetail {
  mission: MissionRecord;
  tasks: TaskRecord[];
  workerRuns: WorkerRunRecord[];
  changeSets: ChangeSetRecord[];
  friction: FrictionRecord[];
  events: MissionEvent[];
  plans: MissionPlanRecord[];
  reviews: MissionReviewRecord[];
  integration: MissionIntegrationRecord | null;
  acceptance: MissionAcceptanceRecord | null;
  humanInterventions: HumanInterventionRecord[];
  permissionRequests: PermissionRequestRecord[];
}

export const missionDetailSchema = z.object({
  mission: missionRecordSchema,
  tasks: z.array(taskRecordSchema),
  workerRuns: z.array(workerRunRecordSchema),
  changeSets: z.array(changeSetRecordSchema).default([]),
  friction: z.array(frictionRecordSchema).default([]),
  events: z.array(missionEventSchema),
  plans: z.array(missionPlanRecordSchema).default([]),
  reviews: z.array(missionReviewRecordSchema).default([]),
  integration: missionIntegrationRecordSchema.nullable().default(null),
  acceptance: missionAcceptanceRecordSchema.nullable().default(null),
  humanInterventions: z.array(humanInterventionRecordSchema).default([]),
  permissionRequests: z.array(permissionRequestRecordSchema).default([]),
});

export interface InterruptedRecoverySummary {
  missions: number;
  tasks: number;
  workerRuns: number;
}
