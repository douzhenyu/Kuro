import { tmpdir } from "node:os";
import path from "node:path";
import {
  CONTROL_MCP_SERVER_NAME,
  CONTROL_TOOL_NAMES,
  PERMISSION_PROMPT_MCP_SERVER_NAME,
  assertAgentArgsSafe,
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
    // `--mcp-config` lets a wired turn reach the Daemon's control plane.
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
}

/**
 * OpenCode permissions are read from `OPENCODE_PERMISSION`/`OPENCODE_CONFIG_CONTENT`
 * as JSON. A read-only run denies every mutating tool and all shell execution so
 * a Mission can never touch the target business repository.
 *
 * `bash` is a SCALAR `"deny"`, never a `{ "*": "deny" }` map: OpenCode DEEP-MERGES
 * user-level and inline config, so an inherited `bash["npm test*"] = "allow"` could
 * shadow a wildcard entry. A scalar primitive overwrites any inherited object map.
 */
const OPENCODE_READ_ONLY_PERMISSION = {
  edit: "deny",
  bash: "deny",
  webfetch: "deny",
  websearch: "deny",
  task: "deny",
  todowrite: "deny",
  // A scalar deny, like `bash`: a deep-merged inherited rule cannot shadow it.
  external_directory: "deny",
} as const;

/**
 * A writable Worker Run is already inside a disposable Daemon worktree, so
 * OpenCode may edit files there. OpenCode has NO OS-level subprocess sandbox for
 * `bash`: a permitted script such as `npm test` would run unsandboxed on the
 * host. Bash is therefore denied entirely (as a scalar, so no inherited rule can
 * re-enable it); file tools stay allowed inside the worktree and every write
 * outside it is denied.
 */
const OPENCODE_WRITABLE_PERMISSION = {
  read: "allow",
  glob: "allow",
  grep: "allow",
  list: "allow",
  edit: "allow",
  write: "allow",
  bash: "deny",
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
 * Bash is enabled because every invocation is routed to Kuro's
 * `PermissionGate` through the `--permission-prompt-tool` endpoint below: an
 * allowlisted in-worktree command is approved immediately, anything else pauses
 * the run for the user instead of escalating to a terminal prompt.
 */
export const CLAUDE_WRITABLE_TOOLS = "Read,Edit,Write,Glob,Grep,Bash";

/**
 * Claude Code's native OS sandbox for a writable Worker Run, fail-closed. When
 * the Seatbelt/Bubblewrap sandbox is unavailable the run fails instead of
 * silently executing routine commands unsandboxed on the host.
 *
 * `autoAllowBashIfSandboxed: false` is DELIBERATE: a sandboxed command is not
 * self-authorizing. Every Bash invocation is routed through the Daemon's HTTP
 * MCP permission prompt, so the authoritative `PermissionGate` decides (routine
 * in-worktree commands are approved immediately; `rm -rf`, `git push`, symlink
 * escapes, and network egress pause for the user). The filesystem/network
 * allowlists start empty and only grow through that gate, and
 * `filesystem.disabled: false` makes sure filesystem isolation itself can never
 * be switched off.
 */
export const CLAUDE_WRITABLE_SANDBOX = {
  enabled: true,
  failIfUnavailable: true,
  allowUnsandboxedCommands: false,
  autoAllowBashIfSandboxed: false,
  excludedCommands: [],
  filesystem: { disabled: false, allowWrite: [] },
  network: {
    allowedDomains: [],
    allowAllUnixSockets: false,
    allowLocalBinding: false,
  },
} as const;

/** The five Brain v2.1 short-call tools, pre-approved for a wired Claude turn. */
export const CLAUDE_CONTROL_TOOLS = CONTROL_TOOL_NAMES.map(
  (tool) => `mcp__${CONTROL_MCP_SERVER_NAME}__${tool}`,
).join(",");

/**
 * Tools denied on top of the allowlist. MCP servers are a remote execution
 * surface Kuro does not control, so every `mcp__*` tool is refused even when an
 * enterprise policy re-enables a server that `--safe-mode` disabled.
 */
export const CLAUDE_DISALLOWED_TOOLS = "mcp__*";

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

/**
 * Settings applied on top of user-level settings for one Claude run. The
 * `permissions` lists are pinned EMPTY so an inherited `~/.claude/settings.json`
 * allow/ask/deny rule can never silently auto-allow a dangerous command or
 * bypass `--permission-prompt-tool`: only Kuro's gate decides.
 */
export function claudeSettingsJson(
  options: {
    plansDirectory?: string;
    writable?: boolean;
    deniedReadPaths?: readonly string[];
  } = {},
): string {
  const plansDirectory = options.plansDirectory ?? CLAUDE_PLANS_DIRECTORY;
  const deniedReadPaths = [...new Set(options.deniedReadPaths ?? [])].filter(
    (entry) => entry.trim().length > 0,
  );
  return JSON.stringify({
    disableAllHooks: true,
    plansDirectory,
    // An empty ALLOW/ASK list is an explicit LOCK, not "inherit": user-level
    // permission rules would otherwise apply before the Daemon's prompt tool is
    // consulted. `deny` carries Claude's absolute-path rule for the Daemon's own
    // state directory, so even its built-in Read/Grep/Glob tools cannot read the
    // control token (`//` is Claude's absolute-path prefix).
    permissions: {
      allow: [],
      ask: [],
      deny: claudeDeniedReadRules(deniedReadPaths),
    },
    ...(options.writable
      ? {
          sandbox: {
            ...CLAUDE_WRITABLE_SANDBOX,
            filesystem: {
              ...CLAUDE_WRITABLE_SANDBOX.filesystem,
              // OS-level (Seatbelt/Bubblewrap) read denial for the same paths:
              // a Bash command cannot read the token either.
              denyRead: deniedReadPaths,
            },
          },
        }
      : {}),
  });
}

/**
 * Claude permission-deny rules for Daemon-owned paths. `//` marks an absolute
 * path, and the `/**` variant covers every entry below a directory, so the
 * control token AND the runtime state directory are unreadable to Claude's own
 * file tools in every mode.
 */
export function claudeDeniedReadRules(
  deniedReadPaths: readonly string[],
): string[] {
  const rules: string[] = [];
  for (const entry of deniedReadPaths) {
    const target = entry.trim().replace(/^\/+/, "").replace(/\/+$/, "");
    if (target.length === 0) continue;
    // Claude Code's `//` prefix denotes an absolute filesystem path, and
    // `Read(...)` is the canonical rule honored for file reads (and best-effort
    // for Grep/Glob); emitting `Grep(...)`/`Glob(...)` rules triggers stderr
    // warnings without adding enforcement.
    rules.push(`Read(//${target})`, `Read(//${target}/**)`);
  }
  return [...new Set(rules)];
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
 * The inline OpenCode config a run is pinned to. `OPENCODE_CONFIG_CONTENT` is
 * merged ABOVE user and project config, so pinning the global `permission` AND
 * both built-in agents' permissions here means no user-level agent definition
 * (nor a target repository's `opencode.json`) can re-enable `bash`, reach an
 * external directory, or drop the enforced policy. `tools: { bash: false }`
 * disables the tool itself, so even an inherited permission rule cannot resurrect
 * it.
 */
export function openCodeConfigContent(
  env: NodeJS.ProcessEnv = process.env,
  mode: AgentPermissionMode = "read-only",
): string {
  const policy =
    mode === "workspace-write"
      ? OPENCODE_WRITABLE_PERMISSION
      : OPENCODE_READ_ONLY_PERMISSION;
  return JSON.stringify({
    permission: policy,
    agent: {
      build: {
        permission: OPENCODE_WRITABLE_PERMISSION,
        tools: { bash: false },
      },
      plan: {
        permission: OPENCODE_READ_ONLY_PERMISSION,
        tools: { bash: false },
      },
    },
  });
}

/**
 * Non-interactive invocation for one single-turn Worker Run. Every Harness is
 * pinned to a mode that matches the requested permission boundary: read-only
 * runs cannot mutate anything, while `workspace-write` runs may only write
 * inside the disposable worktree the Daemon provisioned for them.
 */
function baseInvocationFor(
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
      const writable = input.permissionMode === "workspace-write";
      const promptTool = input.permissionPrompt ?? null;
      const servers = [
        ...(input.mcpServers ?? []),
        ...(promptTool ? [promptTool.server] : []),
      ];
      const mcpConfig = harnessMcpConfig(servers);
      const hasControl = (input.mcpServers ?? []).some(
        (server) => server.name === CONTROL_MCP_SERVER_NAME,
      );
      const allowedTools = [
        ...(hasControl ? [CLAUDE_CONTROL_TOOLS] : []),
        ...(promptTool
          ? [
              `mcp__${PERMISSION_PROMPT_MCP_SERVER_NAME}__${promptTool.toolName}`,
            ]
          : []),
      ];
      return {
        args: [
          "-p",
          "--verbose",
          "--output-format",
          "stream-json",
          ...modelArgs,
          "--permission-mode",
          // A GATED writable run needs `manual`: `acceptEdits` natively
          // auto-approves some filesystem commands (`rm`, `mv`, `cp`, `mkdir`)
          // WITHOUT consulting `--permission-prompt-tool`. `manual` routes every
          // write and Bash call to Kuro's `PermissionGate` MCP tool, which
          // auto-approves routine in-worktree actions and pauses for anything
          // dangerous or out of scope. An ungated writable run keeps
          // `acceptEdits` (its Bash is denied non-interactively).
          writable
            ? promptTool
              ? "manual"
              : "acceptEdits"
            : "plan",
          // Plan mode alone still allows file writes, so the tool allowlist is
          // the actual read-only boundary and no plan-file writer may run. A
          // writable Worker Run is already inside a disposable Daemon worktree.
          "--tools",
          writable ? CLAUDE_WRITABLE_TOOLS : CLAUDE_READ_ONLY_TOOLS,
          // An interactive prompt endpoint (or the Commander) is pinned with
          // `--strict-mcp-config`; every other run disables MCP entirely so a
          // policy-managed server can never become reachable.
          ...(mcpConfig
            ? [
                "--strict-mcp-config",
                "--mcp-config",
                mcpConfig,
                ...(allowedTools.length > 0
                  ? ["--allowedTools", allowedTools.join(",")]
                  : []),
              ]
            : [
                "--safe-mode",
                // Belt and braces: deny every MCP tool so a policy-managed
                // server can never become reachable during the run.
                "--disallowedTools",
                CLAUDE_DISALLOWED_TOOLS,
              ]),
          // A writable run's Bash is governed by the OS sandbox, never by
          // unisolated `Bash(prefix:*)` wildcards. Without a prompt tool `-p`
          // must not wait on stdin, so prompting is disabled explicitly.
          ...(promptTool
            ? [
                "--permission-prompts",
                "host",
                "--permission-prompt-tool",
                `mcp__${PERMISSION_PROMPT_MCP_SERVER_NAME}__${promptTool.toolName}`,
              ]
            : ["--permission-prompts", "none"]),
          // A user-level `plansDirectory` would let plan-mode writes land in the
          // business repository; pin it outside, disable all hooks, and (for a
          // writable run) require Claude's fail-closed OS sandbox.
          "--settings",
          claudeSettingsJson({
            writable,
            ...(input.deniedReadPaths
              ? { deniedReadPaths: input.deniedReadPaths }
              : {}),
          }),
          // Keep the run read-only beyond the plan permission mode: no project
          // slash commands/skills. A Harness that declares `sessionResume` keeps
          // its own session files so the next turn can resume natively; the
          // Daemon's SQLite transcript stays authoritative either way.
          ...(input.sessionResume ? [] : ["--no-session-persistence"]),
          ...(input.nativeSessionId
            ? ["--resume", input.nativeSessionId]
            : []),
          "--disable-slash-commands",
          // NO settings source is loaded. Claude merges LISTS across sources
          // instead of overriding them, so `user` would let
          // `~/.claude/settings.json` inject `permissions.allow`,
          // `sandbox.excludedCommands`, or `sandbox.filesystem.allowWrite`.
          // Kuro's `--settings` JSON is therefore the sole settings source.
          "--setting-sources",
          "",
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
          // A target repository's own `opencode.json` must never override the
          // enforced permission policy or add agent rules.
          OPENCODE_DISABLE_PROJECT_CONFIG: "true",
          OPENCODE_CONFIG_CONTENT: openCodeConfigContent(env, input.permissionMode),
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

/**
 * The final invocation: a Harness-specific base plus the Daemon-injected
 * control-plane environment (`KURO_API_URL`, session token, Mission/Run ids,
 * and a `PATH` that exposes `kuro-ctl`). Control variables are added LAST so a
 * Harness-specific default can never shadow them.
 */
export function cliInvocationFor(
  id: HarnessId,
  input: CliInvocationInput,
  env: NodeJS.ProcessEnv = process.env,
): CliInvocation {
  const base = baseInvocationFor(id, input, env);
  return {
    args: base.args,
    env: { ...base.env, ...(input.controlEnv ?? {}) },
  };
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
