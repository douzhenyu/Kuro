import { z } from "zod";
import { harnessIdSchema } from "./harness.ts";
import type { HarnessId, ThreadBrief } from "./domain.ts";

/**
 * Multi-turn Mission continuity (ADR-0008). The Daemon owns the canonical
 * transcript; a Harness' native session is only a cache-friendly fast path and
 * a `Handoff Packet` is the deterministic fallback when that path is unavailable.
 */

export const MISSION_TURN_ROLES = ["user", "assistant"] as const;

export type MissionTurnRole = (typeof MISSION_TURN_ROLES)[number];

export const missionTurnRoleSchema = z.enum(MISSION_TURN_ROLES);

export const MISSION_RESUME_MODES = [
  "fresh",
  "native_resume",
  "handoff",
] as const;

/** How a turn's context reached its Harness. */
export type MissionResumeMode = (typeof MISSION_RESUME_MODES)[number];

export const missionResumeModeSchema = z.enum(MISSION_RESUME_MODES);

export const HANDOFF_REASONS = [
  "harness_switch",
  "resume_failure",
  "resume_unavailable",
] as const;

export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export const handoffReasonSchema = z.enum(HANDOFF_REASONS);

/** One persisted canonical turn; SQLite, not the Harness, is authoritative. */
export interface MissionTurnRecord {
  id: string;
  missionId: string;
  turnIndex: number;
  role: MissionTurnRole;
  harnessId: HarnessId | null;
  content: string;
  nativeSessionId: string | null;
  resumeMode: MissionResumeMode | null;
  handoffPacketId: string | null;
  contextSnapshotId: string | null;
  createdAt: string;
}

export const missionTurnRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  turnIndex: z.number().int().positive(),
  role: missionTurnRoleSchema,
  harnessId: harnessIdSchema.nullable(),
  content: z.string(),
  nativeSessionId: z.string().min(1).nullable(),
  resumeMode: missionResumeModeSchema.nullable(),
  handoffPacketId: z.string().min(1).nullable(),
  contextSnapshotId: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});

/** The Daemon-maintained Mission Brief (CONTEXT.md), never owned by a Harness. */
export interface MissionBriefRecord extends ThreadBrief {
  missionId: string;
  updatedAt: string;
}

const workspaceStateSchema = z.object({
  branch: z.string(),
  modifiedFiles: z.array(z.string()),
  statusSummary: z.string(),
});

export const missionBriefRecordSchema = z.object({
  missionId: z.string().min(1),
  goal: z.string(),
  settledDecisions: z.array(z.string()),
  workspaceState: workspaceStateSchema,
  updatedAt: z.string().min(1),
});

/** A Mission-scoped hard constraint that survives compaction and handoffs. */
export interface MissionPinRecord {
  id: string;
  missionId: string;
  text: string;
  origin: "auto" | "manual";
  locked: boolean;
  sourceTurnId: string | null;
  createdAt: string;
}

export const missionPinRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  text: z.string().min(1),
  origin: z.enum(["auto", "manual"]),
  locked: z.boolean(),
  sourceTurnId: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});

/**
 * The immutable continuity bundle injected when a Harness switch or a broken
 * native session forces the Daemon to rehydrate context from its own store.
 */
export interface HandoffPacketRecord {
  id: string;
  missionId: string;
  fromHarness: HarnessId;
  toHarness: HarnessId;
  reason: HandoffReason;
  brief: ThreadBrief;
  /** Every Pin captured verbatim at handoff time; never truncated. */
  pins: MissionPinRecord[];
  includedHabitIds: string[];
  includedSkillIds: string[];
  recentTurnIds: string[];
  recentTurnsIncluded: number;
  totalTokens: number;
  /** The exact compiled prompt delivered with this packet. */
  prompt: string;
  createdAt: string;
}

export const handoffPacketRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  fromHarness: harnessIdSchema,
  toHarness: harnessIdSchema,
  reason: handoffReasonSchema,
  brief: z.object({
    goal: z.string(),
    settledDecisions: z.array(z.string()),
    workspaceState: workspaceStateSchema,
  }),
  pins: z.array(missionPinRecordSchema),
  includedHabitIds: z.array(z.string()),
  includedSkillIds: z.array(z.string()),
  recentTurnIds: z.array(z.string()),
  recentTurnsIncluded: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  prompt: z.string(),
  createdAt: z.string().min(1),
});

export const CONTEXT_SNAPSHOT_SCOPES = ["leader_turn", "worker_run"] as const;

export type ContextSnapshotScope = (typeof CONTEXT_SNAPSHOT_SCOPES)[number];

export const contextSnapshotScopeSchema = z.enum(CONTEXT_SNAPSHOT_SCOPES);

/**
 * Immutable provenance for one compiled context: the Home Repo version, the
 * exact rules that made it in (and were filtered), and the delivered bytes.
 */
export interface ContextSnapshotRecord {
  id: string;
  missionId: string;
  scope: ContextSnapshotScope;
  turnId: string | null;
  workerRunId: string | null;
  /**
   * The Agent whose role instructions headed this compiled context. Habit
   * Evolution attribution only needs `includedRuleIds`, but an Agent-targeted
   * Evolution is attributed through this id (ADR-0005, ADR-0008).
   */
  agentId: string | null;
  homeCommit: string | null;
  includedRuleIds: string[];
  excludedRuleIds: string[];
  skillVersions: Record<string, string>;
  tokenEstimate: number;
  contentHash: string;
  /** Hash of the cache-friendly static prefix, stable across consecutive turns. */
  staticPrefixHash: string;
  prompt: string;
  createdAt: string;
}

/** A Context Snapshot without its (potentially huge) compiled prompt text. */
export type ContextSnapshotMetadata = Omit<ContextSnapshotRecord, "prompt">;

export const contextSnapshotRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  scope: contextSnapshotScopeSchema,
  turnId: z.string().min(1).nullable(),
  workerRunId: z.string().min(1).nullable(),
  agentId: z.string().min(1).nullable(),
  homeCommit: z.string().min(1).nullable(),
  includedRuleIds: z.array(z.string()),
  excludedRuleIds: z.array(z.string()),
  skillVersions: z.record(z.string(), z.string()),
  tokenEstimate: z.number().int().nonnegative(),
  contentHash: z.string().min(1),
  staticPrefixHash: z.string().min(1),
  prompt: z.string(),
  createdAt: z.string().min(1),
});

/** The exact Home Repo Habit a compile considered, resolved to its scope. */
export interface ContextRule {
  id: string;
  title: string;
  scope: "global" | "project";
  priority: "high" | "normal";
  locked: boolean;
  body: string;
}

/** Attached Skill metadata; `version` is recorded in the snapshot provenance. */
export interface ContextSkill {
  id: string;
  name: string;
  version: string;
  content?: string;
}

/** One canonical turn injected as recent continuity context. */
export interface ContextTurn {
  id: string;
  role: MissionTurnRole;
  content: string;
}

/** Result of one deterministic follow-up Leader turn. */
export interface MissionTurnResult {
  turn: MissionTurnRecord;
  assistantTurn: MissionTurnRecord;
  resumeMode: MissionResumeMode;
  /** True when a failed native resume was retried with a Handoff Packet. */
  fallback: boolean;
  /** Harness failure evidence for the final attempt, or `null` on success. */
  failure: string | null;
  handoffPacket: HandoffPacketRecord | null;
  contextSnapshot: ContextSnapshotRecord;
}
