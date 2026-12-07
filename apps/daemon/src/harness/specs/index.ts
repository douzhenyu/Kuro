import type {
  HarnessDescriptor,
  HarnessId,
} from "@kuro/core";
import {
  type CliInvocation,
  type CliInvocationInput,
  type HarnessSpec,
} from "./shared.ts";
import { CLAUDE_SPEC, claudeInvocation } from "./claude.ts";
import { CODEX_SPEC, codexInvocation } from "./codex.ts";
import { OPENCODE_SPEC, opencodeInvocation } from "./opencode.ts";
import { PI_SPEC, piInvocation } from "./pi.ts";

/**
 * The one import site for per-Harness CLI knowledge (`control-plane.md` §4
 * `harness/specs/`). Each Harness owns its own file; this barrel is the only
 * place that knows all four exist.
 */
export * from "./shared.ts";
export * from "./claude.ts";
export * from "./codex.ts";
export * from "./opencode.ts";
export * from "./pi.ts";

/** Every Harness Kuro negotiates with, in a stable UI order. */
export const HARNESS_SPECS: readonly HarnessSpec[] = [
  CLAUDE_SPEC,
  CODEX_SPEC,
  OPENCODE_SPEC,
  PI_SPEC,
];

export function specFor(id: HarnessId): HarnessSpec {
  const spec = HARNESS_SPECS.find((candidate) => candidate.id === id);
  if (!spec) throw new Error(`Unknown Harness: ${id}`);
  return spec;
}

/** The Harness-specific base invocation, before Daemon environment injection. */
function baseInvocationFor(
  id: HarnessId,
  input: CliInvocationInput,
  env: NodeJS.ProcessEnv,
): CliInvocation {
  switch (id) {
    case "claude":
      return claudeInvocation(input);
    case "codex":
      return codexInvocation(input);
    case "opencode":
      return opencodeInvocation(input, env);
    case "pi":
      return piInvocation(input);
  }
}

/**
 * The final invocation: a Harness-specific base plus the Daemon-injected
 * control-plane environment (`KURO_API_URL`, session token, Thread/Run ids, and a
 * `PATH` that exposes `kuro-ctl`). Control variables are added LAST so a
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
    // A Harness that needs an OS sandbox wrapper (Pi/Seatbelt) must keep it:
    // dropping the profile would silently run the CLI unprotected.
    ...(base.sandboxProfile !== undefined
      ? { sandboxProfile: base.sandboxProfile }
      : {}),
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
