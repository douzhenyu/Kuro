import { z } from "zod";
import {
  agentPermissionModeSchema,
  deliveryStrategySchema,
  harnessIdSchema,
  workspaceModeSchema,
} from "./primitives.ts";
import type {
  AgentPermissionMode,
  HarnessId,
  WorkspaceMode,
} from "./primitives.ts";

/**
 * The control-plane domain model (ADR-0016, `control-plane.md` §3): Project,
 * Thread, Turn, TimelineItem, Subtask, Checkpoint, Diff, Permission, and the
 * Thread detail aggregate. PURE contracts only — the Daemon owns persistence,
 * Git, and every side effect.
 *
 * Naming is final: no `V2` suffix survives the Phase 1 rebuild.
 */

/* ---------------------------------------------------------------------------
 * Projects
 * ------------------------------------------------------------------------- */

/** One registered local Git repository. */
export interface ProjectRecord {
  id: string;
  name: string;
  /** Absolute path to the Project checkout; never normalized away by Kuro. */
  path: string;
  defaultHarness: HarnessId;
  /** A shell command run once after a worktree is created, or `null`. */
  setupHook: string | null;
  /** Relative directories symlinked into every worktree instead of copied. */
  sharedDirectories: string[];
  createdAt: string;
  updatedAt: string;
}

export const createProjectInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  // A repository path is never trimmed: a trailing space is a meaningful part
  // of a directory name, so only an entirely blank path is rejected.
  path: z.string().refine((value) => value.trim().length > 0, {
    message: "Project path must not be blank",
  }),
  defaultHarness: harnessIdSchema.optional(),
  setupHook: z.string().trim().min(1).max(4000).optional(),
  sharedDirectories: z
    .array(z.string().trim().min(1).max(200))
    .max(20)
    .optional(),
});

export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;

export const updateProjectInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  defaultHarness: harnessIdSchema.optional(),
  setupHook: z.string().trim().min(1).max(4000).nullable().optional(),
  sharedDirectories: z
    .array(z.string().trim().min(1).max(200))
    .max(20)
    .optional(),
});

export type UpdateProjectInput = z.infer<typeof updateProjectInputSchema>;

/* ---------------------------------------------------------------------------
 * Threads & Turns
 * ------------------------------------------------------------------------- */

/** The four-state Thread lifecycle (`control-plane.md` §3.2). */
export const THREAD_STATES = ["idle", "running", "waiting", "error"] as const;

export type ThreadState = (typeof THREAD_STATES)[number];

export const threadStateSchema = z.enum(THREAD_STATES);

export const WAITING_REASONS = ["input", "acceptance"] as const;

export type WaitingReason = (typeof WAITING_REASONS)[number];

export const waitingReasonSchema = z.enum(WAITING_REASONS);

/** A first-class conversation bound to a Project and one checkout. */
export interface ThreadRecord {
  id: string;
  projectId: string;
  title: string;
  state: ThreadState;
  waitingReason: WaitingReason | null;
  waitingPrompt: string | null;
  workspaceMode: WorkspaceMode;
  worktreePath: string | null;
  branch: string | null;
  baseCommit: string | null;
  harnessId: HarnessId;
  model: string | null;
  permissionMode: AgentPermissionMode;
  /** The Harness's own session id, when the adapter reported one. */
  nativeSessionId: string | null;
  inputTokens: number;
  outputTokens: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export const createThreadInputSchema = z.object({
  projectId: z.string().trim().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  workspaceMode: workspaceModeSchema.default("worktree"),
  /**
   * The branch a worktree Thread starts from instead of the Project's `HEAD`.
   * A leading `-` would be parsed as a Git option, so it is refused here —
   * before any Daemon process ever sees the value.
   */
  baseBranch: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((v) => !v.startsWith("-"), {
      message: "Branch name must not start with -",
    })
    .optional(),
  harnessId: harnessIdSchema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  permissionMode: agentPermissionModeSchema.default("workspace-write"),
});

export type CreateThreadInput = z.infer<typeof createThreadInputSchema>;

export const updateThreadConfigInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  harnessId: harnessIdSchema.optional(),
  model: z.string().trim().min(1).max(200).nullable().optional(),
  permissionMode: agentPermissionModeSchema.optional(),
});

export type UpdateThreadConfigInput = z.infer<
  typeof updateThreadConfigInputSchema
>;

/** How a message reaches a Thread that is already running a Turn. */
export const MESSAGE_DELIVERY_MODES = ["queue", "interrupt"] as const;

export type MessageDeliveryMode = (typeof MESSAGE_DELIVERY_MODES)[number];

export const sendMessageInputSchema = z.object({
  message: z.string().trim().min(1).max(50_000),
  mode: z.enum(MESSAGE_DELIVERY_MODES).default("queue"),
});

export type SendMessageInput = z.infer<typeof sendMessageInputSchema>;

export const acceptThreadInputSchema = z.object({
  strategy: deliveryStrategySchema,
  note: z.string().trim().max(1000).optional(),
});

export type AcceptThreadInput = z.infer<typeof acceptThreadInputSchema>;

export const TURN_STATES = [
  "running",
  "completed",
  "interrupted",
  "failed",
] as const;

export type TurnState = (typeof TURN_STATES)[number];

export const turnStateSchema = z.enum(TURN_STATES);

/** One serialized execution of a Thread. */
export interface TurnRecord {
  id: string;
  threadId: string;
  seq: number;
  harnessId: HarnessId;
  model: string | null;
  state: TurnState;
  userPrompt: string;
  baseCommit: string | null;
  headCommit: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/* ---------------------------------------------------------------------------
 * Subtask states (declared before the timeline payload that embeds them)
 * ------------------------------------------------------------------------- */

export const SUBTASK_STATES = [
  "queued",
  "running",
  "done",
  "failed",
  "cancelled",
] as const;

export type SubtaskState = (typeof SUBTASK_STATES)[number];

export const subtaskStateSchema = z.enum(SUBTASK_STATES);

/* ---------------------------------------------------------------------------
 * Timeline items (`control-plane.md` §3.3)
 * ------------------------------------------------------------------------- */

export const TIMELINE_ITEM_KINDS = [
  "user_message",
  "assistant_text",
  "tool_call",
  "permission",
  "subtask",
  "checkpoint",
  "system_note",
] as const;

export type TimelineItemKind = (typeof TIMELINE_ITEM_KINDS)[number];

export const timelineItemKindSchema = z.enum(TIMELINE_ITEM_KINDS);

/** A human message or follow-up queued into the Thread. */
export interface UserMessagePayload {
  text: string;
}

export const userMessagePayloadSchema = z.object({
  text: z.string(),
});

/** Streaming or final assistant text. */
export interface AssistantTextPayload {
  text: string;
  streaming: boolean;
  harnessId: HarnessId;
  model: string | null;
}

export const assistantTextPayloadSchema = z.object({
  text: z.string(),
  streaming: z.boolean(),
  harnessId: harnessIdSchema,
  model: z.string().min(1).nullable(),
});

/** One structured tool call card (file read/write, search, command). */
export interface ToolCallPayload {
  tool: string;
  label: string;
  status: "running" | "done" | "error";
  detail?: string | null;
}

export const toolCallPayloadSchema = z.object({
  tool: z.string().min(1),
  label: z.string(),
  status: z.enum(["running", "done", "error"]),
  detail: z.string().nullable().optional(),
});

/** An inline permission approval card and its decision. */
export interface PermissionTimelinePayload {
  requestId: string;
  actionKind: string;
  action: string;
  reason: string;
  state: "pending" | "allowed" | "denied" | "expired";
  decisionNote?: string | null;
}

export const permissionTimelinePayloadSchema = z.object({
  requestId: z.string().min(1),
  actionKind: z.string().min(1),
  action: z.string(),
  reason: z.string(),
  state: z.enum(["pending", "allowed", "denied", "expired"]),
  decisionNote: z.string().nullable().optional(),
});

/** A `delegate`-spawned sub-agent card. */
export interface SubtaskTimelinePayload {
  subtaskId: string;
  agentLabel: string;
  harnessId: HarnessId;
  objective: string;
  state: SubtaskState;
  summary?: string | null;
  commit?: string | null;
  error?: string | null;
  /** The `delegate` batch this sub-task belongs to. */
  batchId?: string;
  /** Project-relative POSIX paths the sub-agent may write. */
  writeScope?: string[];
  /** What the sub-agent reported producing. */
  artifacts?: string[];
  /** Decisions the sub-agent recorded. */
  decisions?: string[];
  /** How the sub-agent verified its work, when it said. */
  verification?: string | null;
}

/**
 * Every enriched field is OPTIONAL: a payload persisted by an older build keeps
 * validating byte for byte, so the Desktop can replay old rows unchanged.
 */
export const subtaskTimelinePayloadSchema = z.object({
  subtaskId: z.string().min(1),
  agentLabel: z.string().min(1),
  harnessId: harnessIdSchema,
  objective: z.string(),
  state: subtaskStateSchema,
  summary: z.string().nullable().optional(),
  commit: z.string().min(1).nullable().optional(),
  error: z.string().nullable().optional(),
  batchId: z.string().min(1).optional(),
  writeScope: z.array(z.string()).optional(),
  artifacts: z.array(z.string()).optional(),
  decisions: z.array(z.string()).optional(),
  verification: z.string().nullable().optional(),
});

/** A revertible Turn-end code snapshot marker. */
export interface CheckpointTimelinePayload {
  checkpointId: string;
  turnId: string;
  baseCommit: string;
  headCommit: string;
  filesChanged: number;
}

export const checkpointTimelinePayloadSchema = z.object({
  checkpointId: z.string().min(1),
  turnId: z.string().min(1),
  baseCommit: z.string().min(1),
  headCommit: z.string().min(1),
  filesChanged: z.number().int().min(0),
});

/** An interrupt notice, Harness-switch handoff, or error explanation. */
export interface SystemNotePayload {
  level: "info" | "warn" | "error";
  message: string;
}

export const systemNotePayloadSchema = z.object({
  level: z.enum(["info", "warn", "error"]),
  message: z.string(),
});

export type TimelineItemPayload =
  | UserMessagePayload
  | AssistantTextPayload
  | ToolCallPayload
  | PermissionTimelinePayload
  | SubtaskTimelinePayload
  | CheckpointTimelinePayload
  | SystemNotePayload;

/** Every payload schema keyed by the `kind` of the item that carries it. */
export const TIMELINE_ITEM_PAYLOAD_SCHEMAS: Readonly<
  Record<TimelineItemKind, z.ZodType>
> = {
  user_message: userMessagePayloadSchema,
  assistant_text: assistantTextPayloadSchema,
  tool_call: toolCallPayloadSchema,
  permission: permissionTimelinePayloadSchema,
  subtask: subtaskTimelinePayloadSchema,
  checkpoint: checkpointTimelinePayloadSchema,
  system_note: systemNotePayloadSchema,
};

/**
 * The payload schema for one item kind. The persisted payload column carries a
 * JSON object whose shape is fixed by `kind`, so validation is per kind rather
 * than a union that would have to guess.
 */
export function timelineItemPayloadSchema(
  kind: TimelineItemKind,
): z.ZodType {
  return TIMELINE_ITEM_PAYLOAD_SCHEMAS[kind];
}

export const timelineItemPayloadUnionSchema = z.union([
  userMessagePayloadSchema,
  assistantTextPayloadSchema,
  toolCallPayloadSchema,
  permissionTimelinePayloadSchema,
  subtaskTimelinePayloadSchema,
  checkpointTimelinePayloadSchema,
  systemNotePayloadSchema,
]);

/** One element of the Thread timeline, totally ordered by `(threadId, seq)`. */
export interface TimelineItemRecord {
  id: string;
  threadId: string;
  turnId: string | null;
  seq: number;
  kind: TimelineItemKind;
  payload: TimelineItemPayload;
  createdAt: string;
  updatedAt: string;
}

export const timelineItemRecordSchema = z
  .object({
    id: z.string().min(1),
    threadId: z.string().min(1),
    turnId: z.string().min(1).nullable(),
    seq: z.number().int().min(0),
    kind: timelineItemKindSchema,
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  // `kind` fixes the payload shape: validating them independently would let a
  // persisted `checkpoint` row carry a `user_message` payload and crash a
  // renderer that trusted the discriminant.
  .superRefine((value, ctx) => {
    const parsed = timelineItemPayloadSchema(value.kind).safeParse(value.payload);
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
      ctx.addIssue({
        code: "custom",
        message: `payload does not match kind ${value.kind}: ${issue.message}`,
        path: ["payload", ...issue.path],
      });
    }
  });

/* ---------------------------------------------------------------------------
 * Subtasks (`delegate`)
 * ------------------------------------------------------------------------- */

/** The structured result a delegated sub-agent reports back. */
export interface SubtaskOutcome {
  summary: string;
  artifacts: string[];
  decisions: string[];
  rejected: string[];
  verification?: string | null;
  commit: string | null;
}

export const subtaskOutcomeSchema = z.object({
  summary: z.string(),
  artifacts: z.array(z.string()),
  decisions: z.array(z.string()),
  rejected: z.array(z.string()),
  verification: z.string().nullable().optional(),
  commit: z.string().min(1).nullable(),
});

const FENCED_BLOCK = /```([A-Za-z0-9_-]*)[^\S\n]*\r?\n([\s\S]*?)```/g;

/** Tolerant string-array reader: anything unusable degrades to `[]`. */
function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      items.push(entry);
    }
  }
  return items;
}

/**
 * Parses a sub-agent's structured outcome. The LAST fenced ```json block wins,
 * and any missing or unusable field degrades to an empty value: a sub-agent's
 * prose must never throw inside the Daemon's completion path.
 */
export function parseSubtaskOutcome(
  outputText: string,
  commit: string | null,
): SubtaskOutcome {
  const fallback: SubtaskOutcome = {
    summary: outputText.trim() || "(no output)",
    artifacts: [],
    decisions: [],
    rejected: [],
    commit,
  };
  const blocks: string[] = [];
  for (const match of outputText.matchAll(FENCED_BLOCK)) {
    const language = (match[1] ?? "").toLowerCase();
    if (language !== "" && language !== "json") continue;
    const body = match[2];
    if (body !== undefined) blocks.push(body);
  }
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const body = blocks[index];
    if (body === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      continue;
    }
    const record = parsed as Record<string, unknown>;
    const summary =
      typeof record["summary"] === "string" && record["summary"].trim().length > 0
        ? record["summary"].trim()
        : fallback.summary;
    const verification = record["verification"];
    const parsedCommit = record["commit"];
    return {
      summary,
      artifacts: toStringArray(record["artifacts"]),
      decisions: toStringArray(record["decisions"]),
      rejected: toStringArray(record["rejected"]),
      verification:
        typeof verification === "string" && verification.trim().length > 0
          ? verification
          : null,
      commit:
        typeof parsedCommit === "string" && parsedCommit.trim().length > 0
          ? parsedCommit
          : commit,
    };
  }
  return fallback;
}

/** One sub-agent execution spawned from a Thread by `delegate`. */
export interface SubtaskRecord {
  id: string;
  batchId: string;
  threadId: string;
  idempotencyKey: string | null;
  agentLabel: string;
  harnessId: HarnessId;
  objective: string;
  /** Project-relative POSIX paths this sub-agent may write. */
  writeScope: string[];
  /** Whether the Daemon runs the Project's verification command afterwards. */
  runVerify: boolean;
  state: SubtaskState;
  outcome: SubtaskOutcome | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export const subtaskRecordSchema = z.object({
  id: z.string().min(1),
  batchId: z.string().min(1),
  threadId: z.string().min(1),
  idempotencyKey: z.string().min(1).nullable(),
  agentLabel: z.string().min(1),
  harnessId: harnessIdSchema,
  objective: z.string(),
  writeScope: z.array(z.string()),
  runVerify: z.boolean(),
  state: subtaskStateSchema,
  outcome: subtaskOutcomeSchema.nullable(),
  error: z.string().nullable(),
  createdAt: z.string().min(1),
  finishedAt: z.string().min(1).nullable(),
});

/* ---------------------------------------------------------------------------
 * Checkpoints & Diff
 * ------------------------------------------------------------------------- */

/** A Turn-bound Git snapshot the workspace can be reverted to. */
export interface CheckpointRecord {
  id: string;
  threadId: string;
  turnId: string;
  baseCommit: string;
  headCommit: string;
  filesChanged: number;
  createdAt: string;
}

export const checkpointRecordSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  baseCommit: z.string().min(1),
  headCommit: z.string().min(1),
  filesChanged: z.number().int().min(0),
  createdAt: z.string().min(1),
});

export const DIFF_FILE_STATUSES = [
  "added",
  "modified",
  "deleted",
  "renamed",
  "untracked",
] as const;

export type DiffFileStatus = (typeof DIFF_FILE_STATUSES)[number];

export const diffFileStatusSchema = z.enum(DIFF_FILE_STATUSES);

/** One changed file in a Thread workspace, with its unified diff. */
export interface DiffFileEntry {
  path: string;
  status: DiffFileStatus;
  oldPath?: string | null;
  additions: number;
  deletions: number;
  patch: string;
}

export const diffFileEntrySchema = z.object({
  path: z.string().min(1),
  status: diffFileStatusSchema,
  oldPath: z.string().min(1).nullable().optional(),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  patch: z.string(),
});

/** The whole workspace change set of one Thread. */
export interface WorkspaceDiff {
  branch: string;
  baseCommit: string | null;
  hasUncommitted: boolean;
  hasCommits: boolean;
  files: DiffFileEntry[];
}

export const workspaceDiffSchema = z.object({
  branch: z.string(),
  baseCommit: z.string().min(1).nullable(),
  hasUncommitted: z.boolean(),
  hasCommits: z.boolean(),
  files: z.array(diffFileEntrySchema),
});

export const revertFileInputSchema = z.object({
  path: z.string().min(1),
});

export type RevertFileInput = z.infer<typeof revertFileInputSchema>;

/* ---------------------------------------------------------------------------
 * Workspace file browsing & branches (`control-plane.md` §8.2 inspector)
 * ------------------------------------------------------------------------- */

/** One entry of a Thread checkout's file tree, `path` being checkout-relative. */
export interface WorkspaceFileEntry {
  /** POSIX-normalized path relative to the checkout root. */
  path: string;
  name: string;
  kind: "file" | "dir";
  /** File size in bytes; absent for a directory. */
  sizeBytes?: number;
}

export const workspaceFileEntrySchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(["file", "dir"]),
  sizeBytes: z.number().int().min(0).optional(),
});

/** A (possibly truncated) listing of one Thread checkout. */
export interface WorkspaceFileTree {
  /** The canonical checkout root the entries are relative to. */
  root: string;
  /** `true` when the listing stopped at the entry cap. */
  truncated: boolean;
  entries: WorkspaceFileEntry[];
}

export const workspaceFileTreeSchema = z.object({
  root: z.string().min(1),
  truncated: z.boolean(),
  entries: z.array(workspaceFileEntrySchema),
});

/** The text of one checkout file, or its binary/oversize refusal. */
export interface WorkspaceFileContent {
  path: string;
  /** The decoded text; empty for a binary file. */
  content: string;
  /** The file's REAL size, even when only a prefix was read. */
  sizeBytes: number;
  truncated: boolean;
  binary: boolean;
}

export const workspaceFileContentSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  sizeBytes: z.number().int().min(0),
  truncated: z.boolean(),
  binary: z.boolean(),
});

/** The local branches of a Project repository, current branch first. */
export interface WorkspaceBranchInfo {
  current: string;
  branches: string[];
}

export const workspaceBranchInfoSchema = z.object({
  current: z.string().min(1),
  branches: z.array(z.string().min(1)),
});

/* ---------------------------------------------------------------------------
 * Permission requests
 * ------------------------------------------------------------------------- */

/** The Desktop projection of one Run-level permission request. */
export interface PermissionRequestView {
  id: string;
  threadId: string;
  turnId: string | null;
  kind: string;
  action: string;
  reason: string;
  state: "pending" | "allowed" | "denied" | "expired";
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export const permissionRequestViewSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  turnId: z.string().min(1).nullable(),
  kind: z.string().min(1),
  action: z.string(),
  reason: z.string(),
  state: z.enum(["pending", "allowed", "denied", "expired"]),
  decisionNote: z.string().nullable(),
  createdAt: z.string().min(1),
  decidedAt: z.string().min(1).nullable(),
});

export const permissionDecisionInputSchema = z.object({
  decision: z.enum(["allow", "deny"]),
  note: z.string().trim().max(2000).optional(),
});

export type PermissionDecisionInput = z.infer<
  typeof permissionDecisionInputSchema
>;

/* ---------------------------------------------------------------------------
 * Thread detail aggregate
 * ------------------------------------------------------------------------- */

/** Everything `GET /api/threads/:id` answers with, in one round trip. */
export interface ThreadDetail {
  thread: ThreadRecord;
  items: TimelineItemRecord[];
  subtasks: SubtaskRecord[];
  checkpoints: CheckpointRecord[];
  pendingPermissions: PermissionRequestView[];
}
