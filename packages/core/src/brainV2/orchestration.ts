import { z } from "zod";
import {
  launchProposalSchema,
  launchTeamMemberSchema,
  type LaunchTeamMember,
} from "./types.ts";

/**
 * Brain v2.1 orchestration contracts (`brain-v2.md` §4). Pure data + Zod only:
 * no filesystem, no SQLite, no Git. The Daemon owns the state machine and the
 * Harness runs; this module owns the vocabulary both of them render.
 */

/** The five Mission states; a Human gate is a REASON of `waiting`, not a state. */
export const MISSION_V2_STATES = ["running", "waiting", "done", "failed", "interrupted"] as const;
export type MissionV2State = (typeof MISSION_V2_STATES)[number];
/** Why a Mission waits: a direct question, or a finished delivery to accept. */
export const WAITING_V2_REASONS = ["input", "acceptance"] as const;
export type WaitingV2Reason = (typeof WAITING_V2_REASONS)[number];
/** One delegated sub-task's lifecycle. */
export const DELEGATE_TASK_STATES = ["queued", "running", "done", "failed", "cancelled"] as const;
export type DelegateTaskState = (typeof DELEGATE_TASK_STATES)[number];
/** The MCP server name the Daemon mounts the five tools under. */
export const CONTROL_MCP_SERVER_NAME = "kuro-control";
/** The five short-call control-plane tools (`brain-v2.md` §4.4). */
export const CONTROL_TOOL_NAMES = ["read_context", "search_missions", "propose_launch", "delegate", "ask_human"] as const;
export type ControlToolName = (typeof CONTROL_TOOL_NAMES)[number];
/** A Human-facing startup mode: one writable Agent, or a starring Squad. */
export const MISSION_V2_MODES = ["solo", "squad"] as const;
export type MissionV2Mode = (typeof MISSION_V2_MODES)[number];

/** One Mission: exactly one worktree, one branch, one shared brief. */
export interface MissionV2Record {
  id: string;
  projectId: string;
  projectPath: string;
  mode: MissionV2Mode;
  state: MissionV2State;
  waitingReason: WaitingV2Reason | null;
  waitingPrompt: string | null;
  squadId: string | null;
  leaderAgentId: string;
  team: LaunchTeamMember[];
  worktreePath: string | null;
  branch: string | null;
  baseCommit: string | null;
  leaderSessionId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  failureReason: string | null;
}

/** One delegated sub-task, persisted before any Harness starts. */
export interface DelegateTaskV2Record {
  id: string;
  batchId: string;
  missionId: string;
  idempotencyKey: string | null;
  agentId: string;
  role: string;
  objective: string;
  writeScope: string[];
  runVerify: boolean;
  state: DelegateTaskState;
  outcome: WorkerOutcomeV2 | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/** The structured return contract of one delegated sub-task (§4.4). */
export interface WorkerOutcomeV2 {
  summary: string;
  artifacts: string[];
  decisions: string[];
  rejected: string[];
  verification?: string | null;
  commit: string | null;
}

export const workerOutcomeV2Schema = z.object({
  summary: z.string(),
  artifacts: z.array(z.string()),
  decisions: z.array(z.string()),
  rejected: z.array(z.string()),
  verification: z.string().nullable().optional(),
  commit: z.string().nullable(),
});

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** The last fenced JSON block of a Harness output, if it is a JSON object. */
function lastJsonBlock(text: string): unknown {
  const raw = [...text.matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/gi)].at(-1)?.[1]?.trim();
  if (raw === undefined || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * Parses a sub-task's structured delivery. A missing or malformed JSON block is
 * NOT an error: the raw output becomes the summary and the Daemon-enforced
 * commit is preserved, so a chatty Agent never loses its work.
 */
export function parseWorkerOutcome(outputText: string, commit: string | null): WorkerOutcomeV2 {
  const parsed = lastJsonBlock(outputText);
  const fallback: WorkerOutcomeV2 = {
    summary: outputText.trim() || "(no output)",
    artifacts: [],
    decisions: [],
    rejected: [],
    commit,
  };
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fallback;
  const record = parsed as Record<string, unknown>;
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  const verification = typeof record.verification === "string" ? record.verification.trim() : "";
  return {
    summary: summary.length > 0 ? summary : fallback.summary,
    artifacts: stringList(record.artifacts),
    decisions: stringList(record.decisions),
    rejected: stringList(record.rejected),
    ...(verification.length > 0 ? { verification } : {}),
    commit,
  };
}

/** One intake (idea incubation) conversation with the Main Agent. */
export interface IntakeMessageV2 {
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

export interface IntakeSessionV2Record {
  id: string;
  status: "clarifying" | "proposed" | "launched" | "cancelled";
  nativeSessionId: string | null;
  messages: IntakeMessageV2[];
  proposal: z.infer<typeof launchProposalSchema> | null;
  launchedMissionId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** `propose_launch`: the editable startup card, never an execution. */
export const proposeLaunchInputSchema = launchProposalSchema;
export type ProposeLaunchInput = z.infer<typeof proposeLaunchInputSchema>;

/** `delegate({ tasks[], idempotencyKey? })` — short call, always returns fast. */
export const delegateInputSchema = z.object({
  tasks: z
    .array(
      z.object({
        agentId: z.string().min(1),
        objective: z.string().trim().min(1).max(4000),
        writeScope: z.array(z.string()).max(20).optional(),
        runVerify: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(10),
  idempotencyKey: z.string().trim().min(1).max(120).optional(),
});
export type DelegateInput = z.infer<typeof delegateInputSchema>;

/** `ask_human({ question })` — short call that fences the current turn. */
export const askHumanInputSchema = z.object({
  question: z.string().trim().min(1).max(2000),
});
export type AskHumanInput = z.infer<typeof askHumanInputSchema>;

/** The human acceptance decision at the delivery boundary. */
export const acceptMissionV2InputSchema = z.object({
  strategy: z.enum(["merge", "keep_branch", "pr_handoff"]),
  note: z.string().max(1000).optional(),
});
export type AcceptMissionV2Input = z.infer<typeof acceptMissionV2InputSchema>;

/** A hand edit of a proposal card; every field is optional (form patching). */
export const patchLaunchProposalInputSchema = z.object({
  mode: launchProposalSchema.shape.mode.optional(),
  workspace: launchProposalSchema.shape.workspace.optional(),
  brief: launchProposalSchema.shape.brief.partial().optional(),
  teamDraft: z
    .object({
      leader: launchTeamMemberSchema.partial().optional(),
      members: z.array(launchTeamMemberSchema.partial()).max(16).optional(),
    })
    .optional(),
});
export type PatchLaunchProposalInput = z.infer<typeof patchLaunchProposalInputSchema>;

/** Validates and applies one hand edit on top of a stored proposal. */
export function patchLaunchProposal(
  current: z.infer<typeof launchProposalSchema>,
  patch: PatchLaunchProposalInput,
): z.infer<typeof launchProposalSchema> {
  return launchProposalSchema.parse({
    mode: patch.mode ?? current.mode,
    workspace: patch.workspace ?? current.workspace,
    brief: { ...current.brief, ...(patch.brief ?? {}) },
    teamDraft: {
      leader: { ...current.teamDraft.leader, ...(patch.teamDraft?.leader ?? {}) },
      members: (patch.teamDraft?.members ?? current.teamDraft.members).map((member) => ({ ...member })),
    },
  });
}

/**
 * The ordered Mission event catalogue the SSE stream and the Desktop share.
 * Only the events Brain v2.1 actually emits are listed: a Mission's lifecycle,
 * sub-task dispatch, the Run-level permission gate, and Harness output.
 */
export const MISSION_EVENT_TYPES = [
  "mission.created",
  "mission.state_changed",
  "mission.completed",
  "mission.failed",
  "task.created",
  "task.state_changed",
  "permission.requested",
  "permission.decided",
  "harness.output",
  "harness.tool",
  "harness.token_usage",
] as const;

export type MissionEventType = (typeof MISSION_EVENT_TYPES)[number];

/** One structured, ordered execution event; the SSE stream and SQLite share it. */
export interface MissionEvent {
  id: number;
  missionId: string;
  sequence: number;
  type: MissionEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** What a Daemon restart had to park, reported once at startup. */
export interface InterruptedRecoverySummary {
  missions: number;
  tasks: number;
  workerRuns: number;
}
