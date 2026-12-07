import { tmpdir } from "node:os";
import path from "node:path";
import {
  CONTROL_MCP_SERVER_NAME,
  CONTROL_TOOL_NAMES,
  PERMISSION_PROMPT_MCP_SERVER_NAME,
  assertAgentArgsSafe,
} from "@kuro/core";
import {
  READ_ONLY_CAPABILITIES,
  harnessMcpConfig,
  type CliInvocation,
  type CliInvocationInput,
  type HarnessSpec,
} from "./shared.ts";

/**
 * Claude Code's invocation and policy (`control-plane.md` §7).
 *
 * Claude is the only Harness Kuro lets hold a control-plane MCP server AND the
 * only one whose Bash can be gated per command, so its configuration is the most
 * safety-critical file in this directory. Every flag below is deliberate:
 * fail-closed OS sandbox, one settings source, an explicit tool allowlist, and a
 * permission prompt answered by the Daemon instead of stdin.
 */
export const CLAUDE_SPEC: HarnessSpec = {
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
};

/**
 * Claude Code plan mode writes plans to `plansDirectory`, which a user-level
 * setting can point into the target business repository. Every Kuro run pins it
 * to a Daemon-owned directory outside any repository.
 */
export const CLAUDE_PLANS_DIRECTORY = path.join(tmpdir(), "kuro-claude-plans");

/**
 * Read-only tool allowlist for Claude Code: without Write, Edit, or Bash nothing
 * a plan-mode turn produces can be written into `projectPath`.
 */
export const CLAUDE_READ_ONLY_TOOLS = "Read,Grep,Glob";

/**
 * Tools a writable run may use inside its disposable Daemon worktree. Bash is
 * enabled because every invocation is routed to Kuro's `PermissionGate` through
 * the `--permission-prompt-tool` endpoint below: an allowlisted in-worktree
 * command is approved immediately, anything else pauses the run for the user
 * instead of escalating to a terminal prompt.
 */
export const CLAUDE_WRITABLE_TOOLS = "Read,Edit,Write,Glob,Grep,Bash";

/**
 * Claude Code's native OS sandbox for a writable run, fail-closed. When the
 * Seatbelt/Bubblewrap sandbox is unavailable the run fails instead of silently
 * executing routine commands unsandboxed on the host.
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

/** The four short-call control tools, pre-approved for a wired Claude turn. */
export const CLAUDE_CONTROL_TOOLS = CONTROL_TOOL_NAMES.map(
  (tool) => `mcp__${CONTROL_MCP_SERVER_NAME}__${tool}`,
).join(",");

/**
 * Tools denied on top of the allowlist. MCP servers are a remote execution
 * surface Kuro does not control, so every `mcp__*` tool is refused even when an
 * enterprise policy re-enables a server that `--safe-mode` disabled.
 */
export const CLAUDE_DISALLOWED_TOOLS = "mcp__*";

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
 * Non-interactive Claude invocation for one single turn.
 *
 * A read-only run is pinned to `plan` PLUS a read-only tool allowlist (plan mode
 * alone still writes plan files). A writable run lives in a disposable worktree
 * and is either gated (`manual` + the Daemon's prompt tool) or, when ungated,
 * `acceptEdits` with Bash refused non-interactively.
 */
export function claudeInvocation(input: CliInvocationInput): CliInvocation {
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
      ? [`mcp__${PERMISSION_PROMPT_MCP_SERVER_NAME}__${promptTool.toolName}`]
      : []),
  ];
  const modelArgs = input.model ? ["--model", input.model] : [];
  // Re-validated here, not only at the Zod boundary: an Agent document saved
  // under an older rule set must still be unable to widen its own sandbox,
  // permission mode, MCP servers, hooks, settings, or tool allowlist, and an
  // empty/unknown entry is rejected rather than silently dropped.
  assertAgentArgsSafe("claude", input.args);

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
      // dangerous or out of scope. An ungated writable run keeps `acceptEdits`
      // (its Bash is denied non-interactively).
      writable ? (promptTool ? "manual" : "acceptEdits") : "plan",
      // Plan mode alone still allows file writes, so the tool allowlist is the
      // actual read-only boundary and no plan-file writer may run. A writable
      // run is already inside a disposable Daemon worktree.
      "--tools",
      writable ? CLAUDE_WRITABLE_TOOLS : CLAUDE_READ_ONLY_TOOLS,
      // An interactive prompt endpoint (or the control plane) is pinned with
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
            // Belt and braces: deny every MCP tool so a policy-managed server
            // can never become reachable during the run.
            "--disallowedTools",
            CLAUDE_DISALLOWED_TOOLS,
          ]),
      // A writable run's Bash is governed by the OS sandbox, never by unisolated
      // `Bash(prefix:*)` wildcards. Without a prompt tool `-p` must not wait on
      // stdin, so prompting is disabled explicitly.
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
      // slash commands/skills. A Harness that declares `sessionResume` keeps its
      // own session files so the next turn can resume natively; the Daemon's
      // SQLite transcript stays authoritative either way.
      ...(input.sessionResume ? [] : ["--no-session-persistence"]),
      ...(input.nativeSessionId ? ["--resume", input.nativeSessionId] : []),
      "--disable-slash-commands",
      // NO settings source is loaded. Claude merges LISTS across sources instead
      // of overriding them, so `user` would let `~/.claude/settings.json` inject
      // `permissions.allow`, `sandbox.excludedCommands`, or
      // `sandbox.filesystem.allowWrite`. Kuro's `--settings` JSON is therefore
      // the sole settings source.
      "--setting-sources",
      "",
      "--append-system-prompt",
      input.agentInstructions,
      // Safe Agent-authored flags land just before the prompt, after every flag
      // Kuro owns, so they can only tune behaviour, never the policy.
      ...(input.args ?? []),
      input.prompt ?? input.objective,
    ],
    env: {},
  };
}
