import { z } from "zod";
import type { HandoffReason, MissionResumeMode } from "./continuity.ts";
import type { HarnessId } from "./domain.ts";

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

export const harnessMcpServerSchema = z.object({
  name: z.string().min(1),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).optional(),
});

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
