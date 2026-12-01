import { tmpdir } from "node:os";
import path from "node:path";
import {
  COMMANDER_MCP_SERVER_NAME,
  COMMANDER_TOOL_NAMES,
  assertAgentArgsSafe,
  claudeRoutineBashTools,
  openCodeBashPermission,
  type AgentPermissionMode,
  type AgentWorktreePreference,
  type HarnessCapabilities,
  type HarnessDescriptor,
  type HarnessMcpServer,
  type HarnessId,
} from "@kuro/core";

interface HarnessSpec {
  id: HarnessId;
  name: string;
  command: string;
  protocol: "ACP" | "CLI";
  capabilities: HarnessCapabilities;
}

/**
 * Capability declarations per Harness (ADR-0008). These describe what the
 * adapter can actually do today; unsupported actions degrade in the UI rather
 * than failing at call time.
 *
 * Ticket #3 promotes native session resume for Harnesses whose non-interactive
 * CLI exposes it. Ticket #4 gives every Harness a real `workspace-write`
 * invocation (its own sandbox/permission/tool configuration) and promotes MCP
 * tools for the Harness that can host a Squad Leader Session. Live interjection
 * stays `false` until its ticket implements it.
 */
const READ_ONLY_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  sessionResume: false,
  liveInterjection: false,
  gracefulCancel: true,
  structuredEvents: true,
  tokenUsage: true,
  permissionControl: true,
  mcpTools: false,
};

export const HARNESS_SPECS: readonly HarnessSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    command: "claude",
    protocol: "CLI",
    // `claude --resume <sessionId>` keeps one provider session warm across
    // follow-up turns; the Daemon still owns the canonical transcript.
    // `--mcp-config` lets a Squad Leader Session reach the Daemon's Commander.
    capabilities: {
      ...READ_ONLY_CAPABILITIES,
      sessionResume: true,
      mcpTools: true,
    },
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex",
    protocol: "CLI",
    capabilities: { ...READ_ONLY_CAPABILITIES },
  },
  {
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
    protocol: "CLI",
    capabilities: { ...READ_ONLY_CAPABILITIES },
  },
  {
    id: "pi",
    name: "Pi",
    command: "pi",
    protocol: "CLI",
    // Pi's built-in `edit`/`write` tools accept arbitrary absolute paths and
    // follow symlinks with no workspace sandbox (ADR-0007, ADR-0008). Declare
    // `permissionControl: false` so writable Worker Runs refuse Pi while
    // read-only Agents continue to run with `--tools read,grep,find,ls`.
    capabilities: { ...READ_ONLY_CAPABILITIES, permissionControl: false },
  },
];

export function specFor(id: HarnessId): HarnessSpec {
  const spec = HARNESS_SPECS.find((candidate) => candidate.id === id);
  if (!spec) throw new Error(`Unknown Harness: ${id}`);
  return spec;
}

export interface CliInvocationInput {
  objective: string;
  agentRole: string;
  agentInstructions: string;
  /** Context Compiler output; falls back to role + instructions + objective. */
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
  /** The Agent's worktree isolation preference (ADR-0007). */
  worktreePreference?: AgentWorktreePreference;
  /** Mission-scoped Commander MCP endpoints for a Leader Session. */
  mcpServers?: readonly HarnessMcpServer[];
}

export interface CliInvocation {
  args: string[];
  /** Environment overrides merged over the Daemon's process environment. */
  env: Record<string, string>;
}

/**
 * OpenCode permissions are read from `OPENCODE_PERMISSION` as JSON. A read-only
 * run denies every mutating tool and all shell execution so a Mission can never
 * touch the target business repository.
 */
const OPENCODE_READ_ONLY_PERMISSION = {
  edit: "deny",
  bash: { "*": "deny" },
  webfetch: "deny",
  websearch: "deny",
  task: "deny",
  todowrite: "deny",
  external_directory: { "*": "deny" },
} as const;

/**
 * A writable Worker Run is already inside a disposable Daemon worktree, so
 * OpenCode may edit files there. Host-authority shell execution, network access,
 * sub-agents, and writes outside the worktree stay denied: Issue #7 introduces
 * explicit command/permission gating before any shell tool is exposed.
 */
const OPENCODE_WRITABLE_PERMISSION = {
  read: "allow",
  glob: "allow",
  grep: "allow",
  list: "allow",
  edit: "allow",
  write: "allow",
  // Only the routine test/lint/build allowlist runs without a prompt; every
  // other Bash command is denied natively rather than waiting on terminal stdin.
  bash: openCodeBashPermission("allow"),
  webfetch: "deny",
  websearch: "deny",
  task: "deny",
  todowrite: "deny",
  external_directory: "deny",
} as const;

/**
 * Claude Code plan mode writes plans to `plansDirectory`, which a user-level
 * setting can point into the target business repository. Every Kuro run pins it
 * to a Daemon-owned directory outside any repository.
 */
export const CLAUDE_PLANS_DIRECTORY = path.join(
  tmpdir(),
  "kuro-claude-plans",
);

/**
 * Read-only tool allowlist for Claude Code: without Write, Edit, or Bash nothing
 * a plan-mode turn produces can be written into `projectPath`.
 */
export const CLAUDE_READ_ONLY_TOOLS = "Read,Grep,Glob";

/**
 * Tools a writable Worker Run may use inside its disposable Daemon worktree.
 * Bash is available only through the routine-command allowlist below, which is
 * what lets a worker run tests, lint, and typecheck non-interactively while
 * anything outside that list still needs the Daemon's explicit gate.
 */
export const CLAUDE_WRITABLE_TOOLS = "Read,Edit,Write,Glob,Grep,Bash";

/**
 * Non-interactive Bash approval list for a writable Claude Worker Run. Claude
 * Code denies any Bash command outside these entries in `-p` mode instead of
 * waiting on a terminal `y/n` prompt, so a background run can never hang.
 */
export const CLAUDE_WRITABLE_ALLOWED_TOOLS = claudeRoutineBashTools().join(",");

/**
 * Every Commander tool a Squad Leader Session may call. They are passed as
 * `--allowedTools` so the Leader can discover and invoke the Commander without
 * an interactive approval prompt.
 */
export const CLAUDE_COMMANDER_TOOLS = COMMANDER_TOOL_NAMES.map(
  (tool) => `mcp__${COMMANDER_MCP_SERVER_NAME}__${tool}`,
).join(",");

/**
 * Tools denied on top of the allowlist. MCP servers are a remote execution
 * surface Kuro does not control, so every `mcp__*` tool is refused even when an
 * enterprise policy re-enables a server that `--safe-mode` disabled.
 */
export const CLAUDE_DISALLOWED_TOOLS = "mcp__*";

/** JSON `--mcp-config` payload exposing exactly the Commander endpoint. */
export function commanderMcpConfig(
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

/** Settings applied on top of user-level settings for a read-only run. */
export function claudeSettingsJson(
  plansDirectory: string = CLAUDE_PLANS_DIRECTORY,
): string {
  return JSON.stringify({ disableAllHooks: true, plansDirectory });
}

/** Prompt for CLIs that have no separate system-prompt flag. */
export function promptWithRoleAndInstructions(
  input: CliInvocationInput,
): string {
  return [
    input.agentRole.trim() ? `Agent role: ${input.agentRole.trim()}` : "",
    input.agentInstructions.trim(),
    `Mission objective:\n${input.objective.trim()}`,
  ]
    .filter((section) => section.length > 0)
    .join("\n\n");
}

export function openCodePermissionEnv(
  env: NodeJS.ProcessEnv = process.env,
  mode: AgentPermissionMode = "read-only",
): string {
  let existing: Record<string, unknown> = {};
  const raw = env.OPENCODE_PERMISSION?.trim();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      // Invalid user configuration is replaced by the enforced policy below.
    }
  }
  return JSON.stringify({
    ...existing,
    ...(mode === "workspace-write"
      ? OPENCODE_WRITABLE_PERMISSION
      : OPENCODE_READ_ONLY_PERMISSION),
  });
}

/**
 * Non-interactive invocation for one single-turn Worker Run. Every Harness is
 * pinned to a mode that matches the requested permission boundary: read-only
 * runs cannot mutate anything, while `workspace-write` runs may only write
 * inside the disposable worktree the Daemon provisioned for them.
 */
export function cliInvocationFor(
  id: HarnessId,
  input: CliInvocationInput,
  env: NodeJS.ProcessEnv = process.env,
): CliInvocation {
  const prompt = input.prompt ?? promptWithRoleAndInstructions(input);
  // Re-validated here, not only at the Zod boundary: an Agent document saved
  // under an older rule set must still be unable to widen its own sandbox,
  // permission mode, MCP servers, hooks, settings, or tool allowlist, and an
  // empty/unknown entry is rejected rather than silently dropped.
  assertAgentArgsSafe(id, input.args);
  const extraArgs = [...(input.args ?? [])];
  const modelArgs = input.model ? ["--model", input.model] : [];
  switch (id) {
    case "claude": {
      const commander = commanderMcpConfig(input.mcpServers);
      const writable = input.permissionMode === "workspace-write";
      return {
        args: [
          "-p",
          "--verbose",
          "--output-format",
          "stream-json",
          ...modelArgs,
          "--permission-mode",
          writable ? "acceptEdits" : "plan",
          // Plan mode alone still allows file writes, so the tool allowlist is
          // the actual read-only boundary and no plan-file writer may run. A
          // writable Worker Run is already inside a disposable Daemon worktree.
          "--tools",
          writable ? CLAUDE_WRITABLE_TOOLS : CLAUDE_READ_ONLY_TOOLS,
          // A writable run pre-approves only routine test/lint/build shell
          // commands; anything else is denied non-interactively instead of
          // blocking on a `y/n` prompt. A Commander Leader Session (read-only)
          // keeps its own pre-approved tool list below.
          ...(writable
            ? ["--allowedTools", CLAUDE_WRITABLE_ALLOWED_TOOLS]
            : []),
          // `--safe-mode` prevents every MCP server from loading, so a Commander
          // Leader Session instead pins exactly Kuro's server with
          // `--strict-mcp-config` and pre-approves its tools. Those runs
          // also skip the blanket MCP deny, which would otherwise block them.
          ...(commander
            ? [
                "--strict-mcp-config",
                "--mcp-config",
                commander,
                "--allowedTools",
                CLAUDE_COMMANDER_TOOLS,
              ]
            : [
                "--safe-mode",
                // Belt and braces: deny every MCP tool so a policy-managed
                // server can never become reachable during a read-only run.
                "--disallowedTools",
                CLAUDE_DISALLOWED_TOOLS,
              ]),
          // A user-level `plansDirectory` would let plan-mode writes land in the
          // business repository; pin it outside and disable all hooks.
          "--settings",
          claudeSettingsJson(),
          // Keep the run read-only beyond the plan permission mode: no project
          // slash commands/skills. A Harness that declares `sessionResume` keeps
          // its own session files so the next turn can resume natively; the
          // Daemon's SQLite transcript stays authoritative either way.
          ...(input.sessionResume ? [] : ["--no-session-persistence"]),
          ...(input.nativeSessionId
            ? ["--resume", input.nativeSessionId]
            : []),
          "--disable-slash-commands",
          // Only user-level settings may load. `project` and `local` sources
          // would execute `.claude/settings*.json` startup hooks inside the
          // target business repository, which a read-only run must never do.
          "--setting-sources",
          "user",
          "--append-system-prompt",
          input.agentInstructions,
          // Safe Agent-authored flags land just before the prompt, after every
          // flag Kuro owns, so they can only tune behaviour, never the policy.
          ...extraArgs,
          input.prompt ?? input.objective,
        ],
        env: {},
      };
    }
    case "codex":
      return {
        args: [
          "exec",
          ...modelArgs,
          "--sandbox",
          input.permissionMode === "workspace-write"
            ? "workspace-write"
            : "read-only",
          "--json",
          ...extraArgs,
          prompt,
        ],
        env: {},
      };
    case "opencode": {
      const writable = input.permissionMode === "workspace-write";
      return {
        // `--pure` refuses external/project plugins so a target repository can
        // never execute code inside the Daemon's run.
        args: [
          "run",
          "--pure",
          "--format",
          "json",
          "--agent",
          writable ? "build" : "plan",
          ...modelArgs,
          ...extraArgs,
          prompt,
        ],
        env: {
          OPENCODE_PERMISSION: openCodePermissionEnv(env, input.permissionMode),
        },
      };
    }
    case "pi":
      if (input.permissionMode === "workspace-write") {
        throw new Error(
          "Pi does not support workspace-write isolation: its built-in file tools have no workspace sandbox",
        );
      }
      return {
        args: [
          "-p",
          "--mode",
          "json",
          "--no-session",
          "--no-mcp",
          // No project extensions or skills may load during a read-only run.
          "--no-extensions",
          "--no-skills",
          "--tools",
          "read,grep,find,ls",
          ...modelArgs,
          "--append-system-prompt",
          input.agentInstructions,
          ...extraArgs,
          input.prompt ?? input.objective,
        ],
        env: {},
      };
  }
}

export function descriptorFor(
  spec: HarnessSpec,
  observed: Pick<HarnessDescriptor, "installed" | "version" | "binaryPath">,
): HarnessDescriptor {
  return {
    id: spec.id,
    name: spec.name,
    command: spec.command,
    protocol: spec.protocol,
    capabilities: spec.capabilities,
    ...observed,
  };
}
