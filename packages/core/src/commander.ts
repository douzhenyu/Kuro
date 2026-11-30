import { z } from "zod";
import type { HarnessId } from "./domain.ts";
import {
  AGENT_PERMISSION_MODES,
  harnessIdSchema,
  type AgentPermissionMode,
} from "./harness.ts";
import {
  changeSetRecordSchema,
  frictionRecordSchema,
  taskStateSchema,
  workerRunStateSchema,
  type ChangeSetRecord,
  type FrictionRecord,
  type MissionState,
  type TaskState,
  type WorkerRunState,
} from "./mission.ts";

/**
 * Commander MCP contract (ADR-0007): the Zod-validated tool surface a Leader
 * Session may invoke. Every call is scoped to exactly one Mission by the Daemon,
 * never by a caller-supplied Mission id.
 */

export const COMMANDER_TOOL_NAMES = [
  "squad_list",
  "worker_dispatch",
  "worker_status",
  "worker_cancel",
  "artifact_inspect",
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
  missionState: z.string().min(1),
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
  /** Defaults to the Mission's Leader Agent when omitted. */
  agentId: z.string().trim().min(1).optional(),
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

export const artifactInspectInputSchema = z.object({
  changeSetId: z.string().trim().min(1).optional(),
  workerRunId: z.string().trim().min(1).optional(),
});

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
  /** True when the Run was still in flight and this call stopped it. */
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

export const workerStatusResultSchema = z.object({
  workerRun: workerRunViewSchema,
  changeSet: changeSetRecordSchema.nullable(),
  friction: z.array(frictionRecordSchema),
});

/** The active Mission as the Commander surface sees it. */
export interface CommanderMissionScope {
  missionId: string;
  objective: string;
  state: MissionState;
  projectId: string;
}
