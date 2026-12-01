import { z } from "zod";
import type { HandoffReason, MissionResumeMode } from "./continuity.ts";
import type { HarnessId } from "./domain.ts";
import type { AgentWorktreePreference } from "./workspace.ts";

/** Every Harness Kuro negotiates with (ADR-0008). */
export const HARNESS_IDS = ["claude", "codex", "opencode", "pi"] as const;

export const harnessIdSchema = z.enum(HARNESS_IDS);

/**
 * An Agent's permission boundary (ADR-0007): a read-only Agent never receives a
 * writable worktree, while a workspace-write Agent executes inside one and
 * delivers a commit-bounded ChangeSet.
 */
export const AGENT_PERMISSION_MODES = ["read-only", "workspace-write"] as const;

export type AgentPermissionMode = (typeof AGENT_PERMISSION_MODES)[number];

export const agentPermissionModeSchema = z.enum(AGENT_PERMISSION_MODES);

/** A Commander MCP endpoint handed to a Leader Session. */
export interface HarnessMcpServer {
  name: string;
  url: string;
  headers?: Record<string, string>;
}

/**
 * Declared runtime capabilities of a Harness adapter. The Daemon degrades
 * unavailable actions instead of assuming uniform ACP support (ADR-0008).
 */
export interface HarnessCapabilities {
  streaming: boolean;
  sessionResume: boolean;
  liveInterjection: boolean;
  gracefulCancel: boolean;
  structuredEvents: boolean;
  tokenUsage: boolean;
  permissionControl: boolean;
  mcpTools: boolean;
}

export const harnessCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  sessionResume: z.boolean(),
  liveInterjection: z.boolean(),
  gracefulCancel: z.boolean(),
  structuredEvents: z.boolean(),
  tokenUsage: z.boolean(),
  permissionControl: z.boolean(),
  mcpTools: z.boolean(),
});

/** What local Harness discovery observed plus the adapter's declared capabilities. */
export interface HarnessDescriptor {
  id: HarnessId;
  /** Human readable product name, e.g. "Claude Code". */
  name: string;
  /** Executable looked up on PATH. */
  command: string;
  installed: boolean;
  version: string | null;
  binaryPath: string | null;
  protocol: "ACP" | "CLI";
  capabilities: HarnessCapabilities;
}

export const harnessDescriptorSchema = z.object({
  id: harnessIdSchema,
  name: z.string().min(1),
  command: z.string().min(1),
  installed: z.boolean(),
  version: z.string().min(1).nullable(),
  binaryPath: z.string().min(1).nullable(),
  protocol: z.enum(["ACP", "CLI"]),
  capabilities: harnessCapabilitiesSchema,
});

/** How a turn's continuity reaches its Harness (ADR-0008). */
export type HarnessContinuityMode = MissionResumeMode;

export interface HarnessContinuity {
  mode: HarnessContinuityMode;
  nativeSessionId: string | null;
  handoffPacketId: string | null;
  turnIndex: number;
  reason: HandoffReason | null;
}

/**
 * Harness CLI flags an Agent may never supply itself. Agent `args` are user
 * authored, so the Daemon validates them against this denylist at the schema
 * boundary AND again right before an invocation is built: a saved document can
 * never widen the sandbox, change the permission mode, load MCP servers or
 * hooks, or point at different settings (ADR-0007).
 */
export const RESERVED_AGENT_ARG_FLAGS = [
  "-p",
  "-t",
  "-c",
  "--add-dir",
  "--agent",
  "--allowed-tools",
  "--allowedTools",
  "--append-system-prompt",
  "--approval-mode",
  "--auto",
  "--auto-approve",
  "--bypass-approvals",
  "--config",
  "--continue",
  "--dangerously-bypass-approvals-and-sandbox",
  "--dangerously-skip-permissions",
  "--disallowed-tools",
  "--disallowedTools",
  "--full-auto",
  "--hooks",
  "--mcp-config",
  "--model",
  "--no-sandbox",
  "--no-session-persistence",
  "--permission-mode",
  "--permission-prompt-tool",
  "--print",
  "--profile",
  "--resume",
  "--safe-mode",
  "--sandbox",
  "--setting-sources",
  "--settings",
  "--strict-mcp-config",
  "--system-prompt",
  "--tools",
] as const;

/**
 * Prefixes of reserved flags. Git-style `--flag=value` forms are matched on the
 * flag name only, so `--sandbox=danger-full-access` is caught too.
 */
export const RESERVED_AGENT_ARG_PREFIXES = [
  "--allowed",
  "--append-system-prompt",
  "--approval",
  "--auto",
  "--bypass",
  "--config",
  "--dangerous",
  "--disallowed",
  "--hook",
  "--mcp",
  "--no-sandbox",
  "--permission",
  "--profile",
  "--safe-mode",
  "--sandbox",
  "--setting",
  "--strict-mcp",
  "--system-prompt",
  "--tool",
  "mcp__",
] as const;

const RESERVED_AGENT_ARG_FLAG_SET: ReadonlySet<string> = new Set(
  RESERVED_AGENT_ARG_FLAGS,
);

/** True when one Agent-authored CLI argument would override Kuro's safety setup. */
export function isReservedAgentArg(argument: string): boolean {
  const flag = argument.split("=", 1)[0]?.trim() ?? "";
  if (flag.length === 0) return false;
  if (RESERVED_AGENT_ARG_FLAG_SET.has(flag)) return true;
  return RESERVED_AGENT_ARG_PREFIXES.some((prefix) => flag.startsWith(prefix));
}

/**
 * Refuses Agent arguments that could escalate permissions or load executable
 * configuration. Called by the Zod schemas and by every CLI invocation builder,
 * so a document written before this check existed is still rejected at run time.
 */
export function assertAgentArgsSafe(
  args: readonly string[] | undefined,
): void {
  for (const argument of args ?? []) {
    if (isReservedAgentArg(argument)) {
      throw new Error(
        `Agent argument ${JSON.stringify(argument)} is reserved by Kuro and may never override the sandbox, permission mode, MCP servers, hooks, settings, or tool allowlist`,
      );
    }
  }
}

/** Everything a Harness needs to execute one Worker Run or Leader turn. */
export interface HarnessRunRequest {
  missionId: string;
  /** Present for Worker Runs tied to a Task; `null` for Leader-only turns. */
  taskId: string | null;
  /** Present for Worker Runs; `null` for Leader-only turns. */
  workerRunId: string | null;
  /** Canonical turn ID associated with this execution when tracked. */
  turnId?: string | null;
  projectId: string;
  projectPath: string;
  agentId: string;
  agentRole: string;
  /** Markdown role instructions from the Home Repo Agent document. */
  agentInstructions: string;
  harnessId: HarnessId;
  objective: string;
  /**
   * The Context Compiler's prompt: cache-friendly static prefix first, volatile
   * Mission state last. Adapters that need a free-form prompt use this instead
   * of assembling their own from the fields above.
   */
  contextPrompt?: string;
  /** Canonical continuity decision made by the Daemon, never by the Harness. */
  continuity?: HarnessContinuity;
  /** The Agent's permission boundary for this run. */
  permissionMode?: AgentPermissionMode;
  /** Optional Agent model override forwarded to the Harness CLI. */
  model?: string;
  /**
   * Extra Agent-authored CLI arguments. Validated against the reserved-flag
   * denylist before they are ever appended to a real invocation.
   */
  args?: readonly string[];
  /** The Agent's worktree isolation preference (ADR-0007). */
  worktreePreference?: AgentWorktreePreference;
  /** Mission-scoped Commander MCP endpoints a Leader Session may call. */
  mcpServers?: readonly HarnessMcpServer[];
}

/** Structured stream emitted by a Harness adapter while a Worker Run executes. */
export type HarnessStreamEvent =
  | { type: "output"; text: string }
  | { type: "session_started"; sessionId: string }
  | { type: "tool"; tool: string; label: string; status: "running" | "done" }
  | { type: "token_usage"; inputTokens: number; outputTokens: number }
  | { type: "completed"; summary?: string }
  | { type: "failed"; reason: string; resumeFailed?: boolean };

/**
 * The single execution seam between the authoritative Daemon and every
 * external coding CLI (ADR-0001, ADR-0008). Tests substitute
 * FakeHarnessAdapter for this interface and nothing else.
 */
export interface HarnessAdapter {
  readonly descriptor: HarnessDescriptor;
  run(
    request: HarnessRunRequest,
    signal?: AbortSignal,
  ): AsyncIterable<HarnessStreamEvent>;
}
