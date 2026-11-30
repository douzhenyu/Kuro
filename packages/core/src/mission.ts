import { z } from "zod";
import { harnessIdSchema } from "./harness.ts";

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

export const INFLIGHT_MISSION_STATES: readonly MissionState[] = [
  "created",
  "planning",
  "executing",
];

export function isInflightMissionState(state: MissionState): boolean {
  return INFLIGHT_MISSION_STATES.includes(state);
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
  state: TaskState;
  createdAt: string;
  updatedAt: string;
}

export const taskRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  objective: z.string().min(1),
  state: taskStateSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export interface WorkerRunRecord {
  id: string;
  missionId: string;
  taskId: string;
  agentId: string;
  harnessId: z.infer<typeof harnessIdSchema>;
  state: WorkerRunState;
  startedAt: string;
  finishedAt: string | null;
  failureReason: string | null;
}

export const workerRunRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  harnessId: harnessIdSchema,
  state: workerRunStateSchema,
  startedAt: z.string().min(1),
  finishedAt: z.string().min(1).nullable(),
  failureReason: z.string().min(1).nullable(),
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
  events: MissionEvent[];
}

export const missionDetailSchema = z.object({
  mission: missionRecordSchema,
  tasks: z.array(taskRecordSchema),
  workerRuns: z.array(workerRunRecordSchema),
  events: z.array(missionEventSchema),
});

export interface InterruptedRecoverySummary {
  missions: number;
  tasks: number;
  workerRuns: number;
}
