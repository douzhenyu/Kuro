import { existsSync } from "node:fs";
import { assertAgentArgsSafe } from "@kuro/core";
import { canonicalPath } from "../../kernel/paths.ts";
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
/** The macOS Seatbelt launcher every sandboxed Pi run is wrapped with. */
export const PI_SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * Quotes one path for a Seatbelt profile. Backslashes and double quotes are the
 * characters that can terminate a literal early, so both are escaped.
 */
function seatbeltString(value: string): string {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")}"`;
}

/**
 * The Seatbelt profile that allows everything Pi normally needs EXCEPT reads of
 * the Daemon's own store and control token. Both the path as given and its
 * canonical (symlink-resolved) form are denied, so an alias cannot bypass it.
 *
 * Exported for the unit test: generating a profile must never require spawning
 * `sandbox-exec`.
 */
export function buildPiSeatbeltProfile(
  deniedReadPaths: readonly string[],
): string {
  const denied = new Set<string>();
  for (const candidate of deniedReadPaths) {
    if (candidate.trim().length === 0) continue;
    denied.add(candidate);
    denied.add(canonicalPath(candidate));
  }
  const filters = [...denied].sort().flatMap((candidate) => [
    `  (literal ${seatbeltString(candidate)})`,
    `  (subpath ${seatbeltString(candidate)})`,
  ]);
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-read*",
    ...filters,
    ")",
  ].join("\n");
}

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
  const sandboxProfile = piSandboxProfile(input.deniedReadPaths);
  return {
    ...(sandboxProfile !== null ? { sandboxProfile } : {}),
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

/**
 * The macOS-only wrapper profile, or `null` when Seatbelt cannot be used. A
 * non-macOS host and the fake adapter keep their previous behaviour unchanged.
 */
export function piSandboxProfile(
  deniedReadPaths: readonly string[] | undefined,
): string | null {
  if (process.platform !== "darwin") return null;
  if (deniedReadPaths === undefined || deniedReadPaths.length === 0) return null;
  if (!existsSync(PI_SANDBOX_EXEC)) return null;
  return buildPiSeatbeltProfile(deniedReadPaths);
}
