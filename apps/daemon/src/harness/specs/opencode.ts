import { assertAgentArgsSafe } from "@kuro/core";
import type { AgentPermissionMode } from "@kuro/core";
import {
  READ_ONLY_CAPABILITIES,
  promptWithRoleAndInstructions,
  type CliInvocation,
  type CliInvocationInput,
  type HarnessSpec,
} from "./shared.ts";

/**
 * OpenCode (`opencode run --pure`) — `control-plane.md` §7.
 *
 * OpenCode has NO OS-level subprocess sandbox for `bash`, so the Daemon pins the
 * whole permission policy inline. `OPENCODE_CONFIG_CONTENT` is merged ABOVE user
 * and project config, which is exactly why the policy is written there: no
 * inherited `opencode.json`, agent definition, or permission rule can re-enable
 * shell execution.
 */
export const OPENCODE_SPEC: HarnessSpec = {
  id: "opencode",
  name: "OpenCode",
  command: "opencode",
  protocol: "CLI",
  capabilities: { ...READ_ONLY_CAPABILITIES },
};

/**
 * A read-only run denies every mutating tool and all shell execution so a turn
 * can never touch the target business repository.
 *
 * `bash` is a SCALAR `"deny"`, never a `{ "*": "deny" }` map: OpenCode
 * DEEP-MERGES user-level and inline config, so an inherited
 * `bash["npm test*"] = "allow"` could shadow a wildcard entry. A scalar
 * primitive overwrites any inherited object map.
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
 * A writable run is already inside a disposable Daemon worktree, so OpenCode may
 * edit files there. Bash stays denied entirely (as a scalar, so no inherited
 * rule can re-enable it); file tools stay allowed inside the worktree and every
 * write outside it is denied.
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

export function openCodePermissionEnv(
  env: NodeJS.ProcessEnv = process.env,
  mode: AgentPermissionMode = "read-only",
): string {
  let existing: Record<string, unknown> = {};
  const raw = env.OPENCODE_PERMISSION?.trim();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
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
 * The inline OpenCode config a run is pinned to. Pinning the global `permission`
 * AND both built-in agents' permissions means no user-level agent definition
 * (nor a target repository's `opencode.json`) can re-enable `bash`, reach an
 * external directory, or drop the enforced policy. `tools: { bash: false }`
 * disables the tool itself, so even an inherited permission rule cannot
 * resurrect it.
 */
export function openCodeConfigContent(
  _env: NodeJS.ProcessEnv = process.env,
  mode: AgentPermissionMode = "read-only",
): string {
  return JSON.stringify({
    permission:
      mode === "workspace-write"
        ? OPENCODE_WRITABLE_PERMISSION
        : OPENCODE_READ_ONLY_PERMISSION,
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

export function opencodeInvocation(
  input: CliInvocationInput,
  env: NodeJS.ProcessEnv = process.env,
): CliInvocation {
  assertAgentArgsSafe("opencode", input.args);
  const writable = input.permissionMode === "workspace-write";
  const modelArgs = input.model ? ["--model", input.model] : [];
  return {
    // `--pure` refuses external/project plugins so a target repository can never
    // execute code inside the Daemon's run.
    args: [
      "run",
      "--pure",
      "--format",
      "json",
      "--agent",
      writable ? "build" : "plan",
      ...modelArgs,
      ...(input.args ?? []),
      input.prompt ?? promptWithRoleAndInstructions(input),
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
