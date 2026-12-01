import { z } from "zod";
import type { AgentPermissionMode } from "./harness.ts";

/**
 * Explicit permission gating and live Worker Run interjection (ADR-0007).
 *
 * The Daemon owns authorization: a Harness adapter may only ever *request* an
 * action, never approve one itself. Routine workspace edits and safe test
 * commands are auto-approved inside the isolated worktree, while anything that
 * escapes the worktree, mutates host state, or publishes outside the Mission
 * pauses the run until the user answers over HTTP/SSE.
 */

export const HARNESS_PERMISSION_KINDS = [
  "command",
  "path",
  "network",
  "git",
] as const;

export type HarnessPermissionKind = (typeof HARNESS_PERMISSION_KINDS)[number];

export const harnessPermissionKindSchema = z.enum(HARNESS_PERMISSION_KINDS);

/** One action an adapter asks the Daemon to authorize before it runs it. */
export interface HarnessPermissionRequest {
  kind: HarnessPermissionKind;
  /** The exact command, path, or network endpoint the adapter intends to use. */
  action: string;
  /** Why the adapter considers the action necessary; shown to the user. */
  reason: string;
}

export const harnessPermissionRequestSchema = z.object({
  kind: harnessPermissionKindSchema,
  action: z.string().trim().min(1).max(2000),
  reason: z.string().trim().min(1).max(2000),
});

/** The Daemon's answer to one permission request. */
export interface HarnessPermissionOutcome {
  decision: "allow" | "deny";
  /** Persisted request id, or `null` when a routine action was auto-approved. */
  requestId: string | null;
  note: string | null;
  /** True when the Daemon's classifier approved without asking the user. */
  autoApproved: boolean;
}

export const harnessPermissionOutcomeSchema = z.object({
  decision: z.enum(["allow", "deny"]),
  requestId: z.string().min(1).nullable(),
  note: z.string().nullable(),
  autoApproved: z.boolean(),
});

/**
 * The single permission seam between the authoritative Daemon and a Harness
 * adapter (ADR-0008). Tests drive it through `FakeHarnessAdapter`; a real
 * adapter requests authorization before it performs a gated action.
 */
export interface HarnessPermissionGate {
  authorize(request: HarnessPermissionRequest): Promise<HarnessPermissionOutcome>;
}

/** A live user message delivered to a running Worker Run or Leader Session. */
export interface HarnessInterjection {
  id: string;
  missionId: string;
  /** The Worker Run the user addressed, or `null` for a Leader Session notice. */
  workerRunId: string | null;
  message: string;
  createdAt: string;
}

export const harnessInterjectionSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  workerRunId: z.string().min(1).nullable(),
  message: z.string().min(1),
  createdAt: z.string().min(1),
});

export const PERMISSION_REQUEST_STATES = [
  "pending",
  "allowed",
  "denied",
  "expired",
] as const;

export type PermissionRequestState = (typeof PERMISSION_REQUEST_STATES)[number];

export const permissionRequestStateSchema = z.enum(PERMISSION_REQUEST_STATES);

/** The durable record of one explicit user authorization request. */
export interface PermissionRequestRecord {
  id: string;
  missionId: string;
  workerRunId: string;
  taskId: string;
  agentId: string;
  permissionMode: AgentPermissionMode;
  kind: HarnessPermissionKind;
  action: string;
  reason: string;
  state: PermissionRequestState;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export const permissionRequestRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  workerRunId: z.string().min(1),
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  permissionMode: z.enum(["read-only", "workspace-write"]),
  kind: harnessPermissionKindSchema,
  action: z.string().min(1),
  reason: z.string(),
  state: permissionRequestStateSchema,
  decisionNote: z.string().nullable(),
  createdAt: z.string().min(1),
  decidedAt: z.string().min(1).nullable(),
});

/**
 * How a live interjection is applied, degraded by `HarnessCapabilities`
 * (ADR-0008). Every strategy records the intervention and notifies the Leader;
 * only the delivery mechanism differs.
 */
export const HUMAN_INTERVENTION_STRATEGIES = [
  "direct",
  "queued",
  "stop_and_resume",
  "cancel_and_redispatch",
] as const;

export type HumanInterventionStrategy =
  (typeof HUMAN_INTERVENTION_STRATEGIES)[number];

export const humanInterventionStrategySchema = z.enum(
  HUMAN_INTERVENTION_STRATEGIES,
);

export const HUMAN_INTERVENTION_OUTCOMES = [
  "pending",
  "delivered",
  "queued",
  "resumed",
  "redispatched",
  "expired",
] as const;

export type HumanInterventionOutcome =
  (typeof HUMAN_INTERVENTION_OUTCOMES)[number];

export const humanInterventionOutcomeSchema = z.enum(
  HUMAN_INTERVENTION_OUTCOMES,
);

/** Structured evidence of one user interjection into a running Worker Run. */
export interface HumanInterventionRecord {
  id: string;
  missionId: string;
  workerRunId: string;
  taskId: string;
  message: string;
  strategy: HumanInterventionStrategy;
  outcome: HumanInterventionOutcome;
  /** The follow-up Worker Run the strategy started, when one exists. */
  resultingWorkerRunId: string | null;
  /** True when the notice reached an active Leader Session live. */
  leaderNotified: boolean;
  createdAt: string;
}

export const humanInterventionRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  workerRunId: z.string().min(1),
  taskId: z.string().min(1),
  message: z.string().min(1),
  strategy: humanInterventionStrategySchema,
  outcome: humanInterventionOutcomeSchema,
  resultingWorkerRunId: z.string().min(1).nullable(),
  leaderNotified: z.boolean(),
  createdAt: z.string().min(1),
});

/**
 * Shell commands that are safe to run non-interactively inside an isolated
 * worktree: install-free test, lint, typecheck, and build entry points plus
 * read-only inspection. The list is an ALLOWLIST; anything absent requires an
 * explicit user decision rather than silently prompting a terminal.
 */
export const ROUTINE_WORKSPACE_COMMANDS: readonly string[] = [
  "npm test",
  "npm run test",
  "npm run lint",
  "npm run build",
  "npm run typecheck",
  "npm run type-check",
  "pnpm test",
  "pnpm run test",
  "pnpm run lint",
  "pnpm run build",
  "pnpm run typecheck",
  "pnpm run type-check",
  "pnpm typecheck",
  "pnpm type-check",
  "pnpm lint",
  "pnpm build",
  "yarn test",
  "yarn run test",
  "yarn lint",
  "yarn build",
  "yarn typecheck",
  "npx tsc",
  "npx vitest",
  "npx jest",
  "npx eslint",
  "node --test",
  "node --version",
  "tsc",
  "vitest run",
  "jest",
  "pytest",
  "python -m pytest",
  "cargo test",
  "cargo build",
  "cargo check",
  "go test",
  "go build",
  "go vet",
  "make test",
  "make build",
  "make lint",
  "git status",
  "git diff",
  "git log",
  "git show",
  "git rev-parse",
  "ls",
  "cat",
  "pwd",
  "echo",
  "rg",
  "grep",
  "find",
  "head",
  "tail",
  "wc",
];

/** Commands that always need an explicit human decision, never auto-approved. */
const DANGEROUS_COMMAND_RULES: readonly {
  pattern: RegExp;
  reason: string;
}[] = [
  {
    pattern: /^git\s+push\b/i,
    reason: "git push publishes work outside the isolated worktree",
  },
  {
    pattern: /^git\s+reset\s+--hard\b/i,
    reason: "git reset --hard discards committed and uncommitted work",
  },
  {
    pattern: /^git\s+clean\b/i,
    reason: "git clean deletes untracked files",
  },
  {
    pattern: /^git\s+(checkout|restore)\b[^]*\s--\s/i,
    reason: "git checkout/restore can discard tracked modifications",
  },
  {
    pattern: /^git\s+(filter-branch|rebase|branch\s+-D)\b/i,
    reason: "this Git rewrite is destructive",
  },
  {
    pattern: /^(sudo|su|doas)\b/i,
    reason: "privilege escalation is outside the Daemon sandbox",
  },
  {
    pattern: /^(rm|rmdir)\b/i,
    reason: "file deletion is never auto-approved",
  },
  {
    pattern: /^(chmod|chown|chgrp)\b/i,
    reason: "permission and ownership changes affect the host",
  },
  {
    pattern: /^(curl|wget|ssh|scp|rsync|nc|ncat|telnet)\b/i,
    reason: "network egress and remote shells require explicit authorization",
  },
  {
    pattern: /^(kill|pkill|killall|shutdown|reboot|halt)\b/i,
    reason: "process and host control is outside the Mission",
  },
  {
    pattern: /^(docker|kubectl|helm|terraform|aws|gcloud|az)\b/i,
    reason: "infrastructure control is outside the Mission",
  },
  {
    pattern: /^(mkfs|dd|mount|umount|systemctl|launchctl|crontab)\b/i,
    reason: "host system mutation is outside the Mission",
  },
  {
    pattern: /^(npm|pnpm|yarn|bun)\s+publish\b/i,
    reason: "package publishing leaves the isolated worktree",
  },
  {
    pattern: /\bfind\b[^]*(-delete|-exec)\b/i,
    reason: "find -delete/-exec can mutate or execute outside the Mission",
  },
];

/** Shell metacharacters that compose commands beyond the allowlisted prefix. */
const SHELL_CONTROL_CHARACTERS = /[;&|<>`$(){}\r\n]/;

export interface HarnessActionClassification {
  risk: "routine" | "explicit";
  reason: string;
}

const ROUTINE: HarnessActionClassification = {
  risk: "routine",
  reason: "Routine action inside the isolated worktree",
};

function explicitAction(reason: string): HarnessActionClassification {
  return { risk: "explicit", reason };
}

/** True for an absolute POSIX path or a Windows drive-qualified path. */
export function isAbsoluteWorkspacePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

/**
 * Resolves `.`/`..` segments without touching the filesystem. `escapes` is true
 * when a relative path climbs above its own root.
 */
export function resolveWorkspaceSegments(value: string): {
  segments: string[];
  escapes: boolean;
} {
  const segments: string[] = [];
  let escapes = false;
  for (const segment of value.split(/[\\/]+/)) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0) segments.pop();
      else escapes = true;
      continue;
    }
    segments.push(segment);
  }
  return { segments, escapes };
}

/**
 * True when `candidate` names a location inside `worktreePath`. Absolute paths
 * outside it, symlink-free `..` escapes, and every path when the worktree is
 * unknown are treated as outside.
 */
export function isPathInsideWorktree(
  candidate: string,
  worktreePath: string,
): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || worktreePath.trim().length === 0) return false;
  const root = resolveWorkspaceSegments(worktreePath);
  if (isAbsoluteWorkspacePath(trimmed)) {
    const target = resolveWorkspaceSegments(trimmed);
    if (root.segments.length === 0 || target.segments.length < root.segments.length) {
      return false;
    }
    return root.segments.every(
      (segment, index) => target.segments[index] === segment,
    );
  }
  const relative = resolveWorkspaceSegments(trimmed);
  return !relative.escapes;
}

/** True when a command token looks like a workspace path that escapes the run. */
function commandArgumentEscapesWorktree(
  token: string,
  worktreePath: string,
): boolean {
  if (token.length === 0 || token.startsWith("-")) return false;
  const candidate = token.includes("=") ? (token.split("=").at(-1) ?? "") : token;
  if (candidate.length === 0) return false;
  if (!isAbsoluteWorkspacePath(candidate) && !candidate.includes("..")) {
    return false;
  }
  return !isPathInsideWorktree(candidate, worktreePath);
}

function dangerousCommandReason(command: string): string | null {
  for (const rule of DANGEROUS_COMMAND_RULES) {
    if (rule.pattern.test(command)) return rule.reason;
  }
  return null;
}

/** Reads the first two words of a command, normalized to single spaces. */
function commandInvocation(command: string): { head: string; tokenCount: number } {
  const tokens = command.trim().split(/\s+/);
  return {
    head: tokens.slice(0, 2).join(" "),
    tokenCount: tokens.length,
  };
}

function matchesRoutinePrefix(command: string): string | null {
  const normalized = command.trim().replace(/\s+/g, " ");
  let best: string | null = null;
  for (const prefix of ROUTINE_WORKSPACE_COMMANDS) {
    if (
      normalized === prefix ||
      normalized.startsWith(`${prefix} `)
    ) {
      if (best === null || prefix.length > best.length) best = prefix;
    }
  }
  return best;
}

/**
 * Classifies one adapter action (ADR-0007). A `routine` action may proceed
 * without interrupting the user; `explicit` must pause the run and surface an
 * authorization request independent of dispatch-plan approval.
 */
export function classifyHarnessAction(input: {
  permissionMode: AgentPermissionMode;
  worktreePath: string;
  kind: HarnessPermissionKind;
  action: string;
}): HarnessActionClassification {
  const action = input.action.trim();
  if (action.length === 0) return explicitAction("An empty action cannot be authorized");

  if (input.kind === "path") {
    return isPathInsideWorktree(action, input.worktreePath)
      ? ROUTINE
      : explicitAction("The path escapes the isolated worktree");
  }

  if (input.kind === "network") {
    return explicitAction("Network access leaves the isolated worktree");
  }

  if (input.kind === "git") {
    const routine = matchesRoutinePrefix(`git ${action}`);
    return routine !== null
      ? ROUTINE
      : explicitAction("This Git operation can mutate or publish the repository");
  }

  // kind === "command"
  if (SHELL_CONTROL_CHARACTERS.test(action)) {
    return explicitAction(
      "Shell composition is not auto-approved; run one allowlisted command at a time",
    );
  }
  const dangerous = dangerousCommandReason(action);
  if (dangerous !== null) return explicitAction(dangerous);

  if (input.permissionMode === "read-only") {
    const routine = matchesRoutinePrefix(action);
    const readOnly =
      routine !== null &&
      !/^(npm|pnpm|yarn|bun|npx|node|tsc|vitest|jest|pytest|python|cargo|go|make)\b/.test(
        action,
      );
    return readOnly
      ? ROUTINE
      : explicitAction("A read-only Agent may not execute or build");
  }

  const invocation = commandInvocation(action);
  if (invocation.tokenCount === 0) {
    return explicitAction("An empty command cannot be authorized");
  }
  const routine = matchesRoutinePrefix(action);
  if (routine === null) {
    return explicitAction(
      `${invocation.head} is not on the routine workspace-command allowlist`,
    );
  }
  const tokens = action.split(/\s+/).slice(1);
  for (const token of tokens) {
    if (commandArgumentEscapesWorktree(token, input.worktreePath)) {
      return explicitAction(
        `${token} points outside the isolated worktree`,
      );
    }
  }
  return ROUTINE;
}

/**
 * The Claude Code / OpenCode shell allowlist derived from the single routine
 * command list, so the native sandbox and the Daemon classifier cannot drift.
 */
export function routineShellPatterns(): readonly string[] {
  return ROUTINE_WORKSPACE_COMMANDS;
}

/** A glob permission map an OpenCode run can enforce non-interactively. */
export function openCodeBashPermission(
  decision: "allow" | "deny",
): Record<string, string> {
  const map: Record<string, string> = { "*": "deny" };
  if (decision === "allow") {
    for (const prefix of ROUTINE_WORKSPACE_COMMANDS) {
      map[`${prefix}*`] = "allow";
    }
  }
  return map;
}

/** Claude Code `--allowedTools` entries for the routine shell allowlist. */
export function claudeRoutineBashTools(): readonly string[] {
  return ROUTINE_WORKSPACE_COMMANDS.map((prefix) => `Bash(${prefix}:*)`);
}
