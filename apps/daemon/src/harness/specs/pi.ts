import { assertAgentArgsSafe } from "@kuro/core";
import {
  READ_ONLY_CAPABILITIES,
  promptWithRoleAndInstructions,
  type CliInvocation,
  type CliInvocationInput,
  type HarnessSpec,
} from "./shared.ts";

/**
 * Pi (`pi -p --mode json`) — `control-plane.md` §7, ADR-0007.
 *
 * Pi's built-in `edit`/`write` tools accept arbitrary absolute paths and follow
 * symlinks with no workspace sandbox, so a writable Pi run is REFUSED rather than
 * approximated. The read-only tool allowlist is the entire boundary.
 */
export const PI_SPEC: HarnessSpec = {
  id: "pi",
  name: "Pi",
  command: "pi",
  protocol: "CLI",
  // Declare `permissionControl: false` so a writable Thread refuses Pi instead of
  // dispatching a run the Daemon cannot contain.
  capabilities: { ...READ_ONLY_CAPABILITIES, permissionControl: false },
};

export function piInvocation(input: CliInvocationInput): CliInvocation {
  if (input.permissionMode === "workspace-write") {
    throw new Error(
      "Pi does not support workspace-write isolation: its built-in file tools have no workspace sandbox",
    );
  }
  assertAgentArgsSafe("pi", input.args);
  const modelArgs = input.model ? ["--model", input.model] : [];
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
      ...(input.args ?? []),
      input.prompt ?? input.objective,
    ],
    env: {},
  };
}
