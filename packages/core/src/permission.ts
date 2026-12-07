import { z } from "zod";
import type { AgentPermissionMode, HarnessMcpServer } from "./primitives.ts";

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
  /**
   * For `kind: "path"`: whether the adapter intends to read or write it. Omitted
   * values are treated conservatively as `"write"`, so a read-only run never
   * auto-approves a path operation it cannot prove is a read.
   */
  operation?: "read" | "write";
}

export const harnessPermissionRequestSchema = z.object({
  kind: harnessPermissionKindSchema,
  action: z.string().trim().min(1).max(2000),
  reason: z.string().trim().min(1).max(2000),
  operation: z.enum(["read", "write"]).optional(),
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

/** The MCP server name a CLI sees for the Daemon's permission-prompt tool. */
export const PERMISSION_PROMPT_MCP_SERVER_NAME = "kuro-permission-gate";

/** The single tool an interactive CLI may call to raise a permission prompt. */
export const PERMISSION_PROMPT_TOOL_NAME = "permission_prompt";

/**
 * The single permission seam between the authoritative Daemon and a Harness
 * adapter (ADR-0008). Tests drive it through `FakeHarnessAdapter`; a real
 * adapter requests authorization before it performs a gated action.
 */
export interface HarnessPermissionGate {
  authorize(request: HarnessPermissionRequest): Promise<HarnessPermissionOutcome>;
  /**
   * A scoped, authenticated MCP endpoint an interactive CLI can call to raise a
   * permission prompt mid-turn (Claude Code's `--permission-prompt-tool`).
   * Absent when the Daemon cannot expose one.
   */
  readonly promptServer?: HarnessMcpServer;
  /** The tool name under `promptServer`; defaults to `permission_prompt`. */
  readonly promptToolName?: string;
  /** Releases the scoped prompt token once the run is over. */
  release?(): void;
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
/** Who actually authored an interjection. */
export const HUMAN_INTERVENTION_SOURCES = ["user", "leader"] as const;

export type HumanInterventionSource =
  (typeof HUMAN_INTERVENTION_SOURCES)[number];

export const humanInterventionSourceSchema = z.enum(HUMAN_INTERVENTION_SOURCES);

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
  /** True for an HTTP user interjection; `leader` for Commander `worker_message`. */
  source: HumanInterventionSource;
  /** True once the Leader turn consumed this synchronization notice. */
  leaderSyncDelivered: boolean;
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
  source: humanInterventionSourceSchema.default("user"),
  leaderSyncDelivered: z.boolean().default(false),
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

/** True for an absolute POSIX path, a Windows drive path, or a home/shell reference. */
export function isAbsoluteWorkspacePath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("~") ||
    value.startsWith("$") ||
    /^[A-Za-z]:[\\/]/.test(value)
  );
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
  // `~` and `$VAR` resolve against the host's home/environment, never against
  // the worktree, so they always require an explicit decision.
  if (trimmed.startsWith("~") || trimmed.startsWith("$")) return false;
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

/** Long flags whose value names a filesystem location. */
const PATH_TAKING_LONG_FLAGS: ReadonlySet<string> = new Set([
  "--git-dir",
  "--work-tree",
  "--cwd",
  "--chdir",
  "--prefix",
  "--file",
  "--file-path",
  "--output",
  "--output-dir",
  "--out-dir",
  "--input",
  "--config",
  "--config-file",
  "--directory",
  "--path",
  "--repo",
  "--repository",
  "--root",
  "--target",
  "--source",
  "--src",
  "--dest",
  "--destination",
  "--include",
  "--exclude",
  "--project",
  "--build-dir",
  "--cache-dir",
  "--temp-dir",
  "--tmp-dir",
  "--home",
  "--manifest-path",
  "--lockfile-path",
  "--log-file",
  "--test-results-dir",
  "--coverage-dir",
]);

/** Short flags whose attached or following value names a filesystem location. */
const PATH_TAKING_SHORT_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "-f",
  "-F",
  "-o",
  "-I",
  "-d",
  "-e",
  "-t",
  "-p",
  "-L",
  "-geo",
]);

/** True when a raw token names a location rather than a plain word. */
function looksPathLike(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("~") ||
    value.startsWith("$") ||
    value.includes("..") ||
    /^[A-Za-z]:[\\/]/.test(value)
  );
}

/** The unshelled argv of one adapter action, and whether it was well formed. */
export interface ShellActionTokens {
  /** Unquoted, unescaped argv tokens. */
  tokens: string[];
  /**
   * True when the action cannot be parsed unambiguously (an unclosed quote).
   * Such an action is never auto-approved: the Daemon cannot prove what it means.
   */
  malformed: boolean;
}

/**
 * Splits an adapter action into argv tokens WITHOUT running a shell. Single
 * quotes, double quotes, and backslash escapes are honoured, so
 * `cat "/etc/passwd"` and `cat '/etc/passwd'` are both seen exactly like
 * `cat /etc/passwd` — a quoted escape can never hide behind its punctuation.
 * An unclosed quote is reported as malformed instead of guessed at.
 */
export function tokenizeShellAction(action: string): ShellActionTokens {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (const char of action) {
    if (escaped) {
      current += char;
      started = true;
      escaped = false;
      continue;
    }
    if (quote === null) {
      if (char === "\\") {
        escaped = true;
        started = true;
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        started = true;
        continue;
      }
      if (/\s/.test(char)) {
        if (started) {
          tokens.push(current);
          current = "";
          started = false;
        }
        continue;
      }
      current += char;
      started = true;
      continue;
    }
    if (char === quote) {
      quote = null;
      continue;
    }
    // A backslash only escapes inside double quotes in a POSIX shell.
    if (char === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    current += char;
  }
  if (quote !== null) return { tokens, malformed: true };
  if (escaped) {
    // A trailing backslash has no escaped character to bind to.
    return { tokens, malformed: true };
  }
  if (started) tokens.push(current);
  return { tokens, malformed: false };
}

/**
 * Every token in an adapter action that can name a filesystem location. This is
 * the one parser shared by the lexical classifier and the Daemon's realpath
 * check, so a flag-attached path (`-C/etc`, `--cwd=../out`, `-f/etc/passwd`)
 * can never slip past one of them while the other accepts it.
 */
export function harnessActionPathCandidates(
  kind: HarnessPermissionKind,
  action: string,
): string[] {
  const trimmed = action.trim();
  if (trimmed.length === 0) return [];
  if (kind === "path") return [trimmed];
  if (kind === "network") return [];
  const parsed = tokenizeShellAction(trimmed);
  // An unparseable action has no trustworthy argv, and the classifier refuses it
  // outright, so no candidate is invented here.
  if (parsed.malformed) return [];
  const tokens = kind === "git" ? ["git", ...parsed.tokens] : parsed.tokens;
  const candidates: string[] = [];
  // The executable (and, for Git, its subcommand) names a program, not a path.
  const executableWords = kind === "git" ? 2 : 1;
  let executableSeen = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token.length === 0 || token === "--") continue;
    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      if (equals > 0) {
        const flag = token.slice(0, equals);
        const value = token.slice(equals + 1);
        if (PATH_TAKING_LONG_FLAGS.has(flag) || looksPathLike(value)) {
          if (value.length > 0) candidates.push(value);
        }
      } else if (PATH_TAKING_LONG_FLAGS.has(token)) {
        const value = tokens[index + 1];
        if (value !== undefined && !value.startsWith("-")) {
          candidates.push(value);
          index += 1;
        }
      }
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      const short = token.slice(0, 2);
      if (!PATH_TAKING_SHORT_FLAGS.has(short)) continue;
      if (token.length > 2) {
        const attached = token.slice(2);
        candidates.push(attached.startsWith("=") ? attached.slice(1) : attached);
      } else {
        const value = tokens[index + 1];
        if (value !== undefined && !value.startsWith("-")) {
          candidates.push(value);
          index += 1;
        }
      }
      continue;
    }
    // A plain relative token is a path argument too: `cat secret-link` names a
    // file (or symlink) the Daemon must resolve before it can be authorized, and
    // a lexical check alone would never see an escape through it. The command
    // word itself is skipped so a binary name is never mistaken for a path.
    const isExecutableWord = executableSeen < executableWords;
    executableSeen += 1;
    if (looksPathLike(token) || !isExecutableWord) candidates.push(token);
  }
  return candidates;
}

/** The first path candidate that leaves the isolated worktree, if any. */
function escapingPathArgument(
  kind: HarnessPermissionKind,
  action: string,
  worktreePath: string,
): string | null {
  for (const candidate of harnessActionPathCandidates(kind, action)) {
    if (!isPathInsideWorktree(candidate, worktreePath)) return candidate;
  }
  return null;
}

function dangerousCommandReason(command: string): string | null {
  for (const rule of DANGEROUS_COMMAND_RULES) {
    if (rule.pattern.test(command)) return rule.reason;
  }
  return null;
}

/** Reads the first two words of a command, normalized to single spaces. */
function commandInvocation(tokens: readonly string[]): {
  head: string;
  tokenCount: number;
} {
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
  /** For `kind: "path"`; omitted means the conservative `"write"`. */
  operation?: "read" | "write";
}): HarnessActionClassification {
  const action = input.action.trim();
  if (action.length === 0) return explicitAction("An empty action cannot be authorized");
  const operation = input.operation ?? "write";

  if (input.kind === "path") {
    if (input.permissionMode === "read-only" && operation !== "read") {
      return explicitAction(
        "A read-only Agent may not write to the workspace",
      );
    }
    return isPathInsideWorktree(action, input.worktreePath)
      ? ROUTINE
      : explicitAction("The path escapes the isolated worktree");
  }

  if (input.kind === "network") {
    return explicitAction("Network access leaves the isolated worktree");
  }

  // Shell composition and dangerous commands are checked for Git actions too,
  // not only `kind: "command"`: `git status; rm -rf /` must never be considered
  // a routine Git operation because its first words look safe.
  const commandText = input.kind === "git" ? `git ${action}` : action;
  if (SHELL_CONTROL_CHARACTERS.test(action)) {
    return explicitAction(
      "Shell composition is not auto-approved; run one allowlisted command at a time",
    );
  }
  const dangerous = dangerousCommandReason(commandText);
  if (dangerous !== null) return explicitAction(dangerous);
  // Quoting is parsed before any path argument is judged, so `cat "/etc/passwd"`
  // is checked as `/etc/passwd` rather than as a harmless relative word. An
  // unclosed quote cannot be verified safely and is never auto-approved.
  const parsed = tokenizeShellAction(action);
  if (parsed.malformed) {
    return explicitAction("Malformed quoting cannot be verified safely");
  }

  if (input.kind === "git") {
    const routine = matchesRoutinePrefix(commandText);
    if (routine === null) {
      return explicitAction("This Git operation can mutate or publish the repository");
    }
    const escaping = escapingPathArgument("git", action, input.worktreePath);
    if (escaping !== null) {
      return explicitAction(`${escaping} points outside the isolated worktree`);
    }
    return ROUTINE;
  }

  // kind === "command"
  if (input.permissionMode === "read-only") {
    const routine = matchesRoutinePrefix(action);
    const readOnly =
      routine !== null &&
      !/^(npm|pnpm|yarn|bun|npx|node|tsc|vitest|jest|pytest|python|cargo|go|make)\b/.test(
        action,
      );
    if (!readOnly) {
      return explicitAction("A read-only Agent may not execute or build");
    }
    // A read-only allowlisted command is still refused when one of its arguments
    // names a location outside the isolated worktree: `cat /etc/passwd` and
    // `rg secret ../other` read the host, whatever the command prefix allows.
    const escaping = escapingPathArgument("command", action, input.worktreePath);
    if (escaping !== null) {
      return explicitAction(`${escaping} points outside the isolated worktree`);
    }
    return ROUTINE;
  }

  const invocation = commandInvocation(parsed.tokens);
  if (invocation.tokenCount === 0) {
    return explicitAction("An empty command cannot be authorized");
  }
  const routine = matchesRoutinePrefix(action);
  if (routine === null) {
    return explicitAction(
      `${invocation.head} is not on the routine workspace-command allowlist`,
    );
  }
  const escaping = escapingPathArgument("command", action, input.worktreePath);
  if (escaping !== null) {
    return explicitAction(`${escaping} points outside the isolated worktree`);
  }
  return ROUTINE;
}
