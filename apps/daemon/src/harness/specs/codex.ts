import { assertAgentArgsSafe } from "@kuro/core";
import {
  READ_ONLY_CAPABILITIES,
  promptWithRoleAndInstructions,
  type CliInvocation,
  type CliInvocationInput,
  type HarnessSpec,
} from "./shared.ts";

/**
 * Codex (`codex exec`) — `control-plane.md` §7.
 *
 * Codex owns its own sandbox `--sandbox` mode, so the Daemon's entire boundary is
 * that one flag: `workspace-write` inside a disposable worktree, `read-only`
 * everywhere else. Codex hosts no MCP client, so it reaches the Daemon through
 * `kuro-ctl` and the injected `KURO_*` environment instead.
 */
export const CODEX_SPEC: HarnessSpec = {
  id: "codex",
  name: "Codex",
  command: "codex",
  protocol: "CLI",
  capabilities: { ...READ_ONLY_CAPABILITIES },
};

export function codexInvocation(input: CliInvocationInput): CliInvocation {
  assertAgentArgsSafe("codex", input.args);
  const modelArgs = input.model ? ["--model", input.model] : [];
  return {
    args: [
      "exec",
      ...modelArgs,
      "--sandbox",
      input.permissionMode === "workspace-write" ? "workspace-write" : "read-only",
      "--json",
      ...(input.args ?? []),
      input.prompt ?? promptWithRoleAndInstructions(input),
    ],
    env: {},
  };
}
