import { z } from "zod";
import {
  agentPermissionModeSchema,
  harnessIdSchema,
  type AgentPermissionMode,
} from "./harness.ts";

/**
 * Authoritative control-plane state machine (ADR-0007). The Daemon owns every
 * transition; Harnesses only ever propose work.
 */

export const MISSION_STATES = [
  "created",
  "planning",
  "executing",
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
  planning: ["executing", "failed", "interrupted"],
  executing: ["completed", "failed", "interrupted"],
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
  executing: null,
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

export const FRICTION_KINDS = [
  "worker_failed",
  "worker_cancelled",
  "worker_timed_out",
  "worker_interrupted",
  "worktree_setup_failed",
  "write_scope_violation",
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

export const MISSION_EVENT_TYPES = [
  "mission.created",
  "mission.state_changed",
  "mission.completed",
  "mission.failed",
  "mission.interrupted",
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
}

export const missionDetailSchema = z.object({
  mission: missionRecordSchema,
  tasks: z.array(taskRecordSchema),
  workerRuns: z.array(workerRunRecordSchema),
  changeSets: z.array(changeSetRecordSchema).default([]),
  friction: z.array(frictionRecordSchema).default([]),
  events: z.array(missionEventSchema),
});

export interface InterruptedRecoverySummary {
  missions: number;
  tasks: number;
  workerRuns: number;
}
