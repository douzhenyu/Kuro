import { z } from "zod";
import { harnessIdSchema } from "./primitives.ts";
import type { AgentPermissionMode, HarnessId, HarnessMcpServer } from "./primitives.ts";
import type {
  HarnessInterjection,
  HarnessPermissionGate,
  HarnessPermissionRequest,
} from "./permission.ts";

/**
 * The single execution seam between the authoritative Daemon and every external
 * coding CLI (ADR-0001, ADR-0008, ADR-0016).
 *
 * Harness identity, permission modes, workspace modes, delivery strategies, and
 * the Agent-argument allowlist live in `primitives.ts` (Layer 0) and are
 * re-exported here so adapter code has one import site.
 */

export {
  HARNESS_IDS,
  harnessIdSchema,
  AGENT_PERMISSION_MODES,
  agentPermissionModeSchema,
  WORKSPACE_MODES,
  workspaceModeSchema,
  DELIVERY_STRATEGIES,
  deliveryStrategySchema,
  SAFE_HARNESS_ARG_SPECS,
  agentArgsError,
  agentArgsAreSafe,
  assertAgentArgsSafe,
  harnessTuningFlags,
  harnessScopedAgentOptions,
} from "./primitives.ts";

export type {
  HarnessId,
  AgentPermissionMode,
  WorkspaceMode,
  DeliveryStrategy,
  HarnessArgSpec,
  HarnessArgValueSpec,
  HarnessMcpServer,
} from "./primitives.ts";

/** Declared runtime capabilities of a Harness adapter (ADR-0008). */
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

/** What local Harness discovery observed plus the adapter's capabilities. */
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

/**
 * A compact, human-auditable summary of what Kuro can rely on per Harness. The
 * Daemon reads it to decide whether a `workspace-write` Thread may dispatch and
 * whether the Agent can reach the control plane through MCP.
 */
export interface HarnessCapabilityProfile {
  /** True when the Harness has a real `workspace-write` sandbox mode. */
  writable: boolean;
  /** True when Kuro can inject its control-plane MCP server. */
  mcpTools: boolean;
  /** True when the Harness can resume its own session id (`native_resume`). */
  sessionResume: boolean;
  /** True when the Daemon can drive it through a CLI (not a remote service). */
  cliControl: boolean;
  /** Why those flags are what they are, in one line. */
  notes: string;
}

export const HARNESS_CAPABILITY_MATRIX: Record<HarnessId, HarnessCapabilityProfile> = {
  claude: {
    writable: true,
    mcpTools: true,
    sessionResume: true,
    cliControl: true,
    notes:
      "Fail-closed OS sandbox plus --permission-prompt-tool; --resume keeps a native session and --mcp-config reaches the control plane.",
  },
  codex: {
    writable: true,
    mcpTools: false,
    sessionResume: false,
    cliControl: true,
    notes: "`codex exec --sandbox workspace-write`; no MCP host, so kuro-ctl is the control surface.",
  },
  opencode: {
    writable: true,
    mcpTools: false,
    sessionResume: false,
    cliControl: true,
    notes: "`--pure` with a locked OPENCODE_CONFIG_CONTENT and bash disabled; kuro-ctl is the control surface.",
  },
  pi: {
    writable: false,
    mcpTools: false,
    sessionResume: false,
    cliControl: true,
    notes:
      "Read-only tools only: Pi's edit/write follow arbitrary paths with no workspace sandbox, so writable Threads are refused.",
  },
};

/** How a turn's continuity reaches its Harness (ADR-0008). */
export const HARNESS_CONTINUITY_MODES = ["fresh", "native_resume", "handoff"] as const;

export type HarnessContinuityMode = (typeof HARNESS_CONTINUITY_MODES)[number];

/** Why a turn preferred a fresh session over a native resume. */
export const HARNESS_HANDOFF_REASONS = [
  "harness_switch",
  "resume_failure",
  "resume_unavailable",
] as const;

export type HandoffReason = (typeof HARNESS_HANDOFF_REASONS)[number];

export interface HarnessContinuity {
  mode: HarnessContinuityMode;
  nativeSessionId: string | null;
  handoffPacketId: string | null;
  turnIndex: number;
  reason: HandoffReason | null;
}

/** Everything a Harness needs to execute one Turn or Subtask. */
export interface HarnessRunRequest {
  threadId: string;
  /** The Turn this execution belongs to; `null` for a subtask-only run. */
  turnId: string | null;
  /** Present for a `delegate`-spawned Subtask; `null` for a Thread Turn. */
  subtaskId: string | null;
  projectId: string;
  projectPath: string;
  agentId: string;
  agentRole: string;
  /** Markdown role instructions resolved by the Daemon. */
  agentInstructions: string;
  harnessId: HarnessId;
  objective: string;
  /**
   * The Context Builder's prompt: cache-friendly static prefix first, volatile
   * Thread state last. Adapters that need one free-form prompt use this instead
   * of assembling their own from the fields above.
   */
  contextPrompt?: string;
  /** Canonical continuity decision made by the Daemon, never by the Harness. */
  continuity?: HarnessContinuity;
  /** The Thread's permission boundary for this run. */
  permissionMode?: AgentPermissionMode;
  /** Optional model override forwarded to the Harness CLI. */
  model?: string;
  /**
   * Extra Agent-authored CLI arguments. Validated against the per-Harness
   * allowlist before they are ever appended to a real invocation.
   */
  args?: readonly string[];
  /** Thread-scoped control-plane MCP endpoints the session may call. */
  mcpServers?: readonly HarnessMcpServer[];
  /**
   * Daemon-injected control-plane environment (`KURO_API_URL`,
   * `KURO_SESSION_TOKEN`, `KURO_THREAD_ID`, `KURO_TURN_ID`, `PATH`). A Harness
   * that has a shell but no MCP reaches the same control plane through it.
   */
  controlEnv?: Readonly<Record<string, string>>;
  /**
   * The Daemon-owned authorization gate (ADR-0012). An adapter asks before an
   * action that is not routine inside its isolated worktree; the Daemon pauses
   * the run until the user answers.
   */
  permissionGate?: HarnessPermissionGate;
  /**
   * Live user interjections for this run. Only provided when the adapter
   * declares `liveInterjection`; otherwise the Daemon degrades the message to
   * a queued, stop-and-resume, or cancel-and-redispatch strategy.
   */
  interjections?: AsyncIterable<HarnessInterjection>;
}

/** Structured stream emitted by a Harness adapter while a run executes. */
export type HarnessStreamEvent =
  | { type: "output"; text: string }
  | { type: "session_started"; sessionId: string }
  | { type: "tool"; tool: string; label: string; status: "running" | "done" }
  | { type: "token_usage"; inputTokens: number; outputTokens: number }
  | { type: "permission_request"; request: HarnessPermissionRequest }
  | { type: "completed"; summary?: string }
  | { type: "failed"; reason: string; resumeFailed?: boolean };

/**
 * The single execution seam between the authoritative Daemon and every
 * external coding CLI. Tests substitute `FakeHarnessAdapter` for this interface
 * and nothing else.
 */
export interface HarnessAdapter {
  readonly descriptor: HarnessDescriptor;
  run(
    request: HarnessRunRequest,
    signal?: AbortSignal,
  ): AsyncIterable<HarnessStreamEvent>;
}
