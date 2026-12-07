import { z } from "zod";

/**
 * Layer 0 primitives: the smallest vocabulary every other `@kuro/core` module
 * shares (ADR-0016 §2). Nothing here imports another Kuro module, so the whole
 * package stays a strict downward DAG.
 */

/* ---------------------------------------------------------------------------
 * Harness identity (ADR-0008)
 * ------------------------------------------------------------------------- */

/** Every Harness Kuro negotiates with. */
export const HARNESS_IDS = ["claude", "codex", "opencode", "pi"] as const;

export type HarnessId = (typeof HARNESS_IDS)[number];

export const harnessIdSchema = z.enum(HARNESS_IDS);

/* ---------------------------------------------------------------------------
 * Execution boundaries
 * ------------------------------------------------------------------------- */

/**
 * A Thread's permission boundary: a read-only Thread never receives a writable
 * checkout, while a workspace-write Thread runs inside one and delivers a
 * commit-bounded ChangeSet.
 */
export const AGENT_PERMISSION_MODES = ["read-only", "workspace-write"] as const;

export type AgentPermissionMode = (typeof AGENT_PERMISSION_MODES)[number];

export const agentPermissionModeSchema = z.enum(AGENT_PERMISSION_MODES);

/** Whether a Thread runs in the Project checkout or an isolated worktree. */
export const WORKSPACE_MODES = ["local", "worktree"] as const;

export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];

export const workspaceModeSchema = z.enum(WORKSPACE_MODES);

/** How an accepted Thread's worktree reaches the Project (ADR-0011). */
export const DELIVERY_STRATEGIES = ["merge", "keep_branch", "pr_handoff"] as const;

export type DeliveryStrategy = (typeof DELIVERY_STRATEGIES)[number];

export const deliveryStrategySchema = z.enum(DELIVERY_STRATEGIES);

/** A control-plane MCP endpoint handed to a Harness session. */
export interface HarnessMcpServer {
  name: string;
  url: string;
  headers?: Record<string, string>;
}

/* ---------------------------------------------------------------------------
 * Agent-authored CLI arguments (strict allowlist, ADR-0007)
 * ------------------------------------------------------------------------- */

export type HarnessArgValueSpec =
  | { kind: "boolean" }
  | { kind: "non-empty" }
  | { kind: "positive-int" }
  | { kind: "positive-number" }
  | { kind: "enum"; values: readonly string[] };

export interface HarnessArgSpec {
  flag: string;
  value: HarnessArgValueSpec;
}

/**
 * Every extra CLI flag an Agent may author, per Harness (ADR-0007). Agent `args`
 * are user-authored, so the Daemon enforces a strict ALLOWLIST — not a denylist
 * of known-bad flags — at the Zod schema boundary AND again right before an
 * invocation is built. A flag Kuro does not explicitly list here (a sandbox,
 * permission, MCP, hook, settings, tool, or extension switch) is rejected even
 * if it was invented after this allowlist was written.
 */
export const SAFE_HARNESS_ARG_SPECS: Readonly<
  Record<HarnessId, readonly HarnessArgSpec[]>
> = {
  claude: [
    { flag: "--effort", value: { kind: "non-empty" } },
    { flag: "--max-turns", value: { kind: "positive-int" } },
    { flag: "--max-budget-usd", value: { kind: "positive-number" } },
    { flag: "--fallback-model", value: { kind: "non-empty" } },
  ],
  codex: [
    { flag: "--color", value: { kind: "enum", values: ["always", "never", "auto"] } },
  ],
  opencode: [
    { flag: "--variant", value: { kind: "non-empty" } },
    // A bare boolean flag: `--thinking` takes no value at all.
    { flag: "--thinking", value: { kind: "boolean" } },
    {
      flag: "--log-level",
      value: { kind: "enum", values: ["DEBUG", "INFO", "WARN", "ERROR"] },
    },
  ],
  pi: [
    {
      flag: "--thinking",
      value: {
        kind: "enum",
        values: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      },
    },
    { flag: "--provider", value: { kind: "non-empty" } },
  ],
};

const MAX_AGENT_ARG_VALUE_LENGTH = 200;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * Validates one value against its allowlisted spec. Empty strings,
 * whitespace-only tokens, control characters, and anything that looks like
 * another flag are refused so a value can never smuggle in an option.
 */
function agentArgValueError(spec: HarnessArgSpec, value: string): string | null {
  if (value.length === 0) return `${spec.flag} requires a non-empty value`;
  if (CONTROL_CHARACTERS.test(value)) {
    return `${spec.flag} value contains a control character`;
  }
  if (value.trim().length === 0) {
    return `${spec.flag} value may not be whitespace`;
  }
  if (value.startsWith("-")) return `${spec.flag} value may not be a flag`;
  if (value.length > MAX_AGENT_ARG_VALUE_LENGTH) {
    return `${spec.flag} value is too long`;
  }
  switch (spec.value.kind) {
    case "non-empty":
    case "boolean":
      return null;
    case "positive-int":
      return /^[1-9]\d*$/.test(value) && Number(value) <= 1_000_000
        ? null
        : `${spec.flag} value must be a positive integer`;
    case "positive-number":
      return /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) && Number(value) > 0
        ? null
        : `${spec.flag} value must be a positive number`;
    case "enum":
      return spec.value.values.includes(value)
        ? null
        : `${spec.flag} value must be one of ${spec.value.values.join(", ")}`;
  }
}

/**
 * Returns the first allowlist violation in `args`, or `null` when every token
 * is a permitted tuning flag for `harness`.
 *
 * Both `["--flag", "value"]` and `["--flag=value"]` are supported for value
 * flags; a boolean flag must stand alone. Anything else — a positional
 * argument, `--`, a short flag, an unknown/removed flag, or a missing/invalid
 * value — is rejected.
 */
export function agentArgsError(
  harness: HarnessId,
  args: readonly string[] | undefined,
): string | null {
  const specs = SAFE_HARNESS_ARG_SPECS[harness] as
    | readonly HarnessArgSpec[]
    | undefined;
  if (!specs) return `Harness ${harness} accepts no Agent arguments`;
  const tokens = args ?? [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (typeof token !== "string") return "Agent arguments must be strings";
    if (token.length === 0) return "Agent arguments may not be empty strings";
    if (CONTROL_CHARACTERS.test(token)) {
      return `Agent argument ${JSON.stringify(token)} contains a control character`;
    }
    if (token.trim().length === 0) {
      return "Agent arguments may not be whitespace";
    }
    if (token !== token.trim()) {
      return `Agent argument ${JSON.stringify(token)} has surrounding whitespace`;
    }
    if (token === "--") {
      return "The `--` separator is not an Agent argument";
    }
    if (!token.startsWith("--")) {
      return `Agent argument ${JSON.stringify(token)} is not a long flag`;
    }
    const equals = token.indexOf("=");
    const flag = equals === -1 ? token : token.slice(0, equals);
    let value = equals === -1 ? null : token.slice(equals + 1);
    const spec = specs.find((candidate) => candidate.flag === flag);
    if (!spec) {
      return `${flag} is not an allowed ${harness} tuning flag`;
    }
    if (spec.value.kind === "boolean") {
      if (value !== null) return `${flag} does not take a value`;
      continue;
    }
    if (value === null) {
      const next = tokens[index + 1];
      // A separate value may not itself look like a flag: that would mean the
      // value is missing and the next option was silently swallowed.
      if (next === undefined || next.startsWith("-")) {
        return `${flag} requires a value`;
      }
      value = next;
      index += 1;
    }
    const valueError = agentArgValueError(spec, value);
    if (valueError !== null) return valueError;
  }
  return null;
}

/** True when every Agent-authored argument is on this Harness's allowlist. */
export function agentArgsAreSafe(
  harness: HarnessId,
  args: readonly string[] | undefined,
): boolean {
  return agentArgsError(harness, args) === null;
}

/**
 * Refuses Agent arguments outside the per-Harness allowlist. Called by the Zod
 * schemas and by every CLI invocation builder, so a value written under an
 * older rule set is still rejected at run time.
 */
export function assertAgentArgsSafe(
  harness: HarnessId,
  args: readonly string[] | undefined,
): void {
  const error = agentArgsError(harness, args);
  if (error !== null) {
    throw new Error(`Agent args for ${harness} are not allowed: ${error}`);
  }
}

/** Human-readable tuning flags the Desktop shows for the selected Harness. */
export function harnessTuningFlags(harness: HarnessId): readonly string[] {
  return (SAFE_HARNESS_ARG_SPECS[harness] ?? []).map((spec) => spec.flag);
}

/**
 * The Agent fields that are only valid for the Harness the Agent is bound to.
 *
 * `model` and `args` are Harness-specific (Claude's `--effort high` is not a
 * Codex flag). When a follow-up turn or a Subtask explicitly targets ANOTHER
 * Harness, they are omitted entirely so a foreign flag can never reach a CLI
 * that does not understand it.
 */
export function harnessScopedAgentOptions(
  agent: { harness: HarnessId; model?: string; args: readonly string[] },
  targetHarness: HarnessId,
): { model?: string; args?: string[] } {
  if (agent.harness !== targetHarness) return {};
  return {
    ...(agent.model ? { model: agent.model } : {}),
    args: [...agent.args],
  };
}

/* ---------------------------------------------------------------------------
 * Pure text helpers
 * ------------------------------------------------------------------------- */

/** Deterministic 64-bit FNV-1a hash, used for byte-level prefix provenance. */
export function stableHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** A rough mixed CJK/ASCII token estimate, suitable for live budget feedback. */
export function estimateTokens(text: string): number {
  if (!text.trim()) return 0;
  return Math.max(8, Math.ceil(text.length * 0.65));
}
