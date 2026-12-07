import type {
  AgentPermissionMode,
  HarnessCapabilities,
  HarnessId,
  HarnessMcpServer,
} from "@kuro/core";

/**
 * Shared Harness vocabulary (`control-plane.md` §4 `harness/specs/`): the spec
 * shape, the capability default every read-only Harness starts from, the one
 * invocation input every spec consumes, and the two pure helpers (MCP config,
 * role prompt) that are identical for all four CLIs.
 *
 * Keeping this here — and out of `index.ts` — is what lets each per-Harness file
 * stay independent: no per-Harness file imports another one.
 */

export interface HarnessSpec {
  id: HarnessId;
  name: string;
  command: string;
  protocol: "ACP" | "CLI";
  capabilities: HarnessCapabilities;
}

/**
 * Capability defaults (ADR-0008). These describe what an adapter can actually
 * do today; unsupported actions degrade in the UI rather than failing at call
 * time. A Harness promotes a capability only when its CLI really exposes it.
 */
export const READ_ONLY_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  sessionResume: false,
  liveInterjection: false,
  gracefulCancel: true,
  structuredEvents: true,
  tokenUsage: true,
  permissionControl: true,
  mcpTools: false,
};

export interface CliInvocationInput {
  objective: string;
  agentRole: string;
  agentInstructions: string;
  /** Context Builder output; falls back to role + instructions + objective. */
  prompt?: string;
  /** Native Harness session handle when the Daemon chose resume. */
  nativeSessionId?: string | null;
  /** True when the adapter's declared capabilities include `sessionResume`. */
  sessionResume?: boolean;
  /** The Agent's permission boundary for a writable worktree run. */
  permissionMode?: AgentPermissionMode;
  /** Optional Agent model override (`--model` where the CLI supports it). */
  model?: string;
  /** Extra Agent-authored arguments, validated against reserved safety flags. */
  args?: readonly string[];
  /** Thread-scoped control-plane MCP endpoints for the session. */
  mcpServers?: readonly HarnessMcpServer[];
  /** A scoped MCP endpoint an interactive CLI can call for a permission prompt. */
  permissionPrompt?: { server: HarnessMcpServer; toolName: string };
  /** Daemon-injected control-plane environment, merged last. */
  controlEnv?: Readonly<Record<string, string>>;
  /**
   * Daemon-owned paths a Harness process must never READ: the published control
   * token and the runtime state directory around it. They are denied at the OS
   * level (Claude's sandbox `denyRead`) and in the Harness's own tool rules.
   */
  deniedReadPaths?: readonly string[];
}

export interface CliInvocation {
  args: string[];
  /** Environment overrides merged over the Daemon's process environment. */
  env: Record<string, string>;
  /**
   * A macOS Seatbelt profile the adapter must apply with
   * `/usr/bin/sandbox-exec -p <profile> <binary> ...`. Pi is the only Harness
   * that needs its own profile (the other CLIs expose their own sandbox flags).
   */
  sandboxProfile?: string;
}

/** JSON `--mcp-config` payload exposing exactly the given MCP servers. */
export function harnessMcpConfig(
  servers: readonly HarnessMcpServer[] | undefined,
): string | null {
  if (!servers || servers.length === 0) return null;
  return JSON.stringify({
    mcpServers: Object.fromEntries(
      servers.map((server) => [
        server.name,
        {
          type: "http",
          url: server.url,
          ...(server.headers ? { headers: server.headers } : {}),
        },
      ]),
    ),
  });
}

/** Prompt for CLIs that have no separate system-prompt flag. */
export function promptWithRoleAndInstructions(
  input: CliInvocationInput,
): string {
  return [
    input.agentRole.trim() ? `Agent role: ${input.agentRole.trim()}` : "",
    input.agentInstructions.trim(),
    `Objective:\n${input.objective.trim()}`,
  ]
    .filter((section) => section.length > 0)
    .join("\n\n");
}
