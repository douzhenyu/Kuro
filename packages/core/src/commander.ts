import { z } from "zod";
import type { HarnessId } from "./domain.ts";
import {
  AGENT_PERMISSION_MODES,
  harnessIdSchema,
  type AgentPermissionMode,
} from "./harness.ts";
import {
  humanInterventionRecordSchema,
  humanInterventionStrategySchema,
  type HumanInterventionRecord,
  type HumanInterventionStrategy,
} from "./permission.ts";
import {
  acceptanceActionSchema,
  changeSetRecordSchema,
  costTierSchema,
  crossMissionFileOverlapSchema,
  frictionRecordSchema,
  integrationStateSchema,
  missionAcceptanceRecordSchema,
  missionIntegrationConflictSchema,
  missionIntegrationRecordSchema,
  missionPlanRecordSchema,
  missionRecordSchema,
  missionReviewRecordSchema,
  missionStateSchema,
  taskStateSchema,
  workerRunStateSchema,
  type AcceptanceAction,
  type ChangeSetRecord,
  type MissionAcceptanceRecord,
  type CrossMissionFileOverlap,
  type FrictionRecord,
  type IntegrationState,
  type MissionIntegrationConflict,
  type MissionIntegrationRecord,
  type MissionPlanRecord,
  type MissionRecord,
  type MissionReviewRecord,
  type MissionState,
  type TaskState,
  type WorkerRunState,
} from "./mission.ts";

/**
 * Commander MCP contract (ADR-0007): the Zod-validated tool surface a Leader
 * Session may invoke. Every call is scoped to exactly one Mission by the Daemon,
 * never by a caller-supplied Mission id.
 */

/** The MCP server name a Leader Session sees for the Commander surface. */
export const COMMANDER_MCP_SERVER_NAME = "kuro-commander";

export const COMMANDER_TOOL_NAMES = [
  "squad_list",
  "plan_submit",
  "worker_dispatch",
  "worker_status",
  "worker_cancel",
  "worker_message",
  "artifact_inspect",
  "mission_verify",
  "mission_integrate",
  "mission_complete",
] as const;

export type CommanderToolName = (typeof COMMANDER_TOOL_NAMES)[number];

export const commanderSquadMemberSchema = z.object({
  agentId: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  harnessId: harnessIdSchema,
  permissionMode: z.enum(AGENT_PERMISSION_MODES),
  isLeader: z.boolean(),
});

export type CommanderSquadMember = z.infer<typeof commanderSquadMemberSchema>;

export const squadListResultSchema = z.object({
  missionId: z.string().min(1),
  missionObjective: z.string(),
  missionState: missionStateSchema,
  projectId: z.string().min(1),
  squadId: z.string().min(1),
  squadName: z.string().min(1),
  leaderAgentId: z.string().min(1),
  members: z.array(commanderSquadMemberSchema),
});

export type SquadListResult = z.infer<typeof squadListResultSchema>;

export const workerDispatchInputSchema = z.object({
  /**
   * Omit to create a new Task and its first Worker Run. Supply an existing Task
   * id to record a new attempt (retry, or a reroute to another Agent/Harness).
   */
  taskId: z.string().trim().min(1).optional(),
  objective: z.string().trim().min(1).max(4000),
  acceptanceCriteria: z
    .array(z.string().trim().min(1).max(500))
    .max(20)
    .default([]),
  writeScope: z.array(z.string().trim().min(1).max(500)).max(50).default([]),
  /** Tasks of this Mission that must already be `completed`. */
  dependsOn: z.array(z.string().trim().min(1)).max(50).default([]),
  /**
   * The subordinate Squad member that executes the attempt. It is always
   * explicit: the Commander never defaults a dispatch to the Leader.
   */
  agentId: z.string().trim().min(1),
  /** Harness reroute for this attempt; defaults to the Agent's binding. */
  harnessId: harnessIdSchema.optional(),
  /** Bounds the attempt; a timeout is recorded as structured Friction. */
  timeoutMs: z.number().int().min(100).max(1_800_000).optional(),
});

export type WorkerDispatchInput = z.infer<typeof workerDispatchInputSchema>;

export const workerStatusInputSchema = z.object({
  workerRunId: z.string().trim().min(1),
});

export type WorkerStatusInput = z.infer<typeof workerStatusInputSchema>;

export const workerCancelInputSchema = z.object({
  workerRunId: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(500).optional(),
});

export type WorkerCancelInput = z.infer<typeof workerCancelInputSchema>;

export const workerMessageInputSchema = z.object({
  workerRunId: z.string().trim().min(1),
  message: z.string().trim().min(1).max(4000),
});

export type WorkerMessageInput = z.infer<typeof workerMessageInputSchema>;

export interface WorkerMessageResult {
  missionId: string;
  workerRun: WorkerRunView;
  /** Which `HarnessCapabilities` degradation applied to this message. */
  strategy: HumanInterventionStrategy;
  /** True when the message reached the running Harness live. */
  deliveredLive: boolean;
  /** True when the Mission's Leader Session received a live notice. */
  leaderNotified: boolean;
  intervention: HumanInterventionRecord;
  /** The follow-up Worker Run the strategy started, when one exists. */
  followUpWorkerRunId: string | null;
}

export const artifactInspectInputSchema = z
  .object({
    changeSetId: z.string().trim().min(1).optional(),
    workerRunId: z.string().trim().min(1).optional(),
    taskId: z.string().trim().min(1).optional(),
  })
  .refine(
    (input) =>
      input.changeSetId !== undefined ||
      input.workerRunId !== undefined ||
      input.taskId !== undefined,
    {
      message:
        "artifact_inspect requires at least one of changeSetId, workerRunId, or taskId",
    },
  );

export type ArtifactInspectInput = z.infer<typeof artifactInspectInputSchema>;

/** Mission-scoped view of one Worker Run attempt returned by the tools. */
export interface WorkerRunView {
  workerRunId: string;
  missionId: string;
  taskId: string;
  attempt: number;
  agentId: string;
  harnessId: HarnessId;
  state: WorkerRunState;
  taskState: TaskState;
  permissionMode: AgentPermissionMode;
  startedAt: string;
  finishedAt: string | null;
  failureReason: string | null;
  contextSnapshotId: string | null;
  worktreePath: string | null;
  branch: string | null;
  changeSetId: string | null;
  summary: string | null;
}

export const workerRunViewSchema = z.object({
  workerRunId: z.string().min(1),
  missionId: z.string().min(1),
  taskId: z.string().min(1),
  attempt: z.number().int().positive(),
  agentId: z.string().min(1),
  harnessId: harnessIdSchema,
  state: workerRunStateSchema,
  taskState: taskStateSchema,
  permissionMode: z.enum(AGENT_PERMISSION_MODES),
  startedAt: z.string().min(1),
  finishedAt: z.string().min(1).nullable(),
  failureReason: z.string().nullable(),
  contextSnapshotId: z.string().min(1).nullable(),
  worktreePath: z.string().min(1).nullable(),
  branch: z.string().min(1).nullable(),
  changeSetId: z.string().min(1).nullable(),
  summary: z.string().nullable(),
});

export const workerMessageResultSchema = z.object({
  missionId: z.string().min(1),
  workerRun: workerRunViewSchema,
  strategy: humanInterventionStrategySchema,
  deliveredLive: z.boolean(),
  leaderNotified: z.boolean(),
  intervention: humanInterventionRecordSchema,
  followUpWorkerRunId: z.string().min(1).nullable(),
});

export interface ArtifactInspectResult {
  missionId: string;
  changeSet: ChangeSetRecord;
}

export const artifactInspectResultSchema = z.object({
  missionId: z.string().min(1),
  changeSet: changeSetRecordSchema,
});

export interface WorkerCancelResult {
  workerRun: WorkerRunView;
  /** True when the Worker Run was still in flight and this call stopped it. */
  cancelled: boolean;
}

export const workerCancelResultSchema = z.object({
  workerRun: workerRunViewSchema,
  cancelled: z.boolean(),
});

export interface WorkerStatusResult {
  workerRun: WorkerRunView;
  changeSet: ChangeSetRecord | null;
  friction: FrictionRecord[];
}

/**
 * Human control of one in-flight Worker Run. `pause` degrades to the Harness'
 * declared `gracefulCancel` (stop at a checkpoint that preserves the attempt's
 * work); `cancel` stops it outright. Both are Daemon decisions, never a
 * Harness tool call.
 */
export const WORKER_RUN_CONTROL_ACTIONS = ["pause", "cancel"] as const;

export type WorkerRunControlAction =
  (typeof WORKER_RUN_CONTROL_ACTIONS)[number];

export const workerRunControlActionSchema = z.enum(WORKER_RUN_CONTROL_ACTIONS);

export const workerRunControlInputSchema = z.object({
  action: workerRunControlActionSchema,
  reason: z.string().trim().min(1).max(500).optional(),
});

export type WorkerRunControlInput = z.infer<
  typeof workerRunControlInputSchema
>;

export interface WorkerRunControlResult {
  action: WorkerRunControlAction;
  workerRun: WorkerRunView;
  /** True when this call — not a timeout or an earlier abort — stopped the run. */
  applied: boolean;
  /** The checkpoint commit a graceful pause preserved, when one was produced. */
  checkpointCommit: string | null;
  /** Whether the target Harness declares a graceful stop at all. */
  graceful: boolean;
}

export const workerRunControlResultSchema = z.object({
  action: workerRunControlActionSchema,
  workerRun: workerRunViewSchema,
  applied: z.boolean(),
  checkpointCommit: z.string().min(1).nullable(),
  graceful: z.boolean(),
});

export const workerStatusResultSchema = z.object({
  workerRun: workerRunViewSchema,
  changeSet: changeSetRecordSchema.nullable(),
  friction: z.array(frictionRecordSchema),
});

/**
 * One dispatch the Leader proposes for user approval. The Daemon validates the
 * named Agent against the Squad and the Project binding before the plan can be
 * stored, so a plan can never name an Agent that dispatch would later refuse.
 */
export const missionPlanDispatchInputSchema = z.object({
  agentId: z.string().trim().min(1),
  objective: z.string().trim().min(1).max(4000),
  writeScope: z.array(z.string().trim().min(1).max(500)).max(50).default([]),
  estimatedCostTier: costTierSchema.default("medium"),
});

export type MissionPlanDispatchInput = z.infer<
  typeof missionPlanDispatchInputSchema
>;

export const planSubmitInputSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  /** A multi-Agent plan proposes at least one dispatch. */
  dispatches: z.array(missionPlanDispatchInputSchema).min(1).max(20),
});

export type PlanSubmitInput = z.infer<typeof planSubmitInputSchema>;

/** How a submitted plan was settled before `plan_submit` returned. */
export const PLAN_DECISIONS = [
  "approved",
  "rejected",
  "edited",
  "pending",
] as const;

export type PlanDecision = (typeof PLAN_DECISIONS)[number];

export const planDecisionSchema = z.enum(PLAN_DECISIONS);

export interface PlanSubmitResult {
  missionId: string;
  missionState: MissionState;
  decision: PlanDecision;
  /** The plan as stored; an edited decision carries the user's revision. */
  plan: MissionPlanRecord;
  note: string | null;
}

export const planSubmitResultSchema = z.object({
  missionId: z.string().min(1),
  missionState: missionStateSchema,
  decision: planDecisionSchema,
  plan: missionPlanRecordSchema,
  note: z.string().nullable(),
});

export const missionIntegrateInputSchema = z.object({
  /** Optional human-readable note stored on the integration attempt. */
  note: z.string().trim().min(1).max(2000).optional(),
});

export type MissionIntegrateInput = z.infer<
  typeof missionIntegrateInputSchema
>;

export interface MissionIntegrateResult {
  missionId: string;
  missionState: MissionState;
  /** False when the Daemon refused or aborted the merge. */
  merged: boolean;
  integration: MissionIntegrationRecord;
  /** Non-fatal cross-Mission file overlap advisories. */
  warnings: string[];
}

export const missionIntegrateResultSchema = z.object({
  missionId: z.string().min(1),
  missionState: missionStateSchema,
  merged: z.boolean(),
  integration: missionIntegrationRecordSchema,
  warnings: z.array(z.string()),
});

export const missionVerifyInputSchema = z
  .object({
    verdict: z.enum(["approved", "rejected"]),
    summary: z.string().trim().min(1).max(4000),
    findings: z.array(z.string().trim().min(1).max(1000)).max(50).default([]),
    /** Audit one ChangeSet; omit for the integrated delivery. */
    changeSetId: z.string().trim().min(1).optional(),
    /** Explicitly name the integrated delivery as the audit target. */
    integrated: z.boolean().default(false),
    /** The Task a rejection must rework (defaults to the audited Task). */
    reworkTaskId: z.string().trim().min(1).optional(),
    /** The read-only Worker Run that produced the audit evidence. */
    reviewerWorkerRunId: z.string().trim().min(1).optional(),
  })
  .refine((input) => !(input.changeSetId !== undefined && input.integrated), {
    message:
      "mission_verify audits either one ChangeSet or the integrated delivery, not both",
    path: ["integrated"],
  });

export type MissionVerifyInput = z.infer<typeof missionVerifyInputSchema>;

export interface MissionVerifyResult {
  missionId: string;
  missionState: MissionState;
  review: MissionReviewRecord;
  /** True when the Daemon admitted an automatic rework attempt. */
  reworkAllowed: boolean;
  reworkWorkerRunId: string | null;
  /** Rejections recorded so far, including this one. */
  reworkAttempts: number;
  maxReworkAttempts: number;
  budgetExhausted: boolean;
}

export const missionVerifyResultSchema = z.object({
  missionId: z.string().min(1),
  missionState: missionStateSchema,
  review: missionReviewRecordSchema,
  reworkAllowed: z.boolean(),
  reworkWorkerRunId: z.string().min(1).nullable(),
  reworkAttempts: z.number().int().nonnegative(),
  maxReworkAttempts: z.number().int().nonnegative(),
  budgetExhausted: z.boolean(),
});

export const missionCompleteInputSchema = z.object({
  summary: z.string().trim().min(1).max(4000).optional(),
  note: z.string().trim().min(1).max(2000).optional(),
});

export type MissionCompleteInput = z.infer<typeof missionCompleteInputSchema>;

export const pullRequestHandoffSchema = z.object({
  headBranch: z.string().min(1),
  baseBranch: z.string().min(1),
  title: z.string().min(1),
  body: z.string(),
  manual: z.boolean(),
});

/**
 * The user-facing state of the final acceptance boundary: what the integrated
 * delivery contains, whether the primary checkout can accept a clean merge, and
 * which handoff actions are currently honest to offer.
 */
export interface MissionAcceptanceView {
  missionId: string;
  missionState: MissionState;
  integrationBranch: string | null;
  integrationWorktreePath: string | null;
  integrationState: IntegrationState | null;
  conflicts: MissionIntegrationConflict[];
  crossMissionOverlaps: CrossMissionFileOverlap[];
  changedFiles: string[];
  primaryBranch: string | null;
  primaryDirty: boolean;
  primaryModifiedFiles: string[];
  availableActions: AcceptanceAction[];
  blockedReasons: string[];
  /** The persisted acceptance, so a reloaded Mission still shows how it closed. */
  acceptance: MissionAcceptanceRecord | null;
  /** The persisted PR handoff payload, when the Mission closed that way. */
  pullRequest: PullRequestHandoff | null;
}

export const missionAcceptanceViewSchema = z.object({
  missionId: z.string().min(1),
  missionState: missionStateSchema,
  integrationBranch: z.string().min(1).nullable(),
  integrationWorktreePath: z.string().min(1).nullable(),
  integrationState: integrationStateSchema.nullable(),
  conflicts: z.array(missionIntegrationConflictSchema),
  crossMissionOverlaps: z.array(crossMissionFileOverlapSchema),
  changedFiles: z.array(z.string()),
  primaryBranch: z.string().min(1).nullable(),
  primaryDirty: z.boolean(),
  primaryModifiedFiles: z.array(z.string()),
  availableActions: z.array(acceptanceActionSchema),
  blockedReasons: z.array(z.string()),
  acceptance: missionAcceptanceRecordSchema.nullable().default(null),
  pullRequest: pullRequestHandoffSchema.nullable().default(null),
});

export interface MissionCompleteResult {
  missionId: string;
  missionState: MissionState;
  acceptance: MissionAcceptanceView;
}

export const missionCompleteResultSchema = z.object({
  missionId: z.string().min(1),
  missionState: missionStateSchema,
  acceptance: missionAcceptanceViewSchema,
});

/**
 * The integrated diff of one Mission's Integration Branch, rendered by the
 * Desktop acceptance surface. The Daemon produces it from Git so the UI never
 * re-implements a diff.
 */
export interface MissionIntegrationDiff {
  missionId: string;
  integrationBranch: string;
  baseCommit: string;
  headCommit: string;
  changedFiles: string[];
  patch: string;
}

export const missionIntegrationDiffSchema = z.object({
  missionId: z.string().min(1),
  integrationBranch: z.string().min(1),
  baseCommit: z.string().min(1),
  headCommit: z.string().min(1),
  changedFiles: z.array(z.string()),
  patch: z.string(),
});

/** What a pull-request handoff prepares when the primary checkout is dirty. */
export interface PullRequestHandoff {
  headBranch: string;
  baseBranch: string;
  title: string;
  body: string;
  /** True when no remote was pushed; the user opens the PR themselves. */
  manual: boolean;
}

export interface MissionAcceptanceResult {
  mission: MissionRecord;
  acceptance: MissionAcceptanceRecord;
  /** Set only for a PR handoff strategy. */
  pullRequest: PullRequestHandoff | null;
  cleanup: { worktreeRemoved: boolean; branchDeleted: boolean };
}

export const missionAcceptanceResultSchema = z.object({
  mission: missionRecordSchema,
  acceptance: missionAcceptanceRecordSchema,
  pullRequest: pullRequestHandoffSchema.nullable(),
  cleanup: z.object({
    worktreeRemoved: z.boolean(),
    branchDeleted: z.boolean(),
  }),
});
