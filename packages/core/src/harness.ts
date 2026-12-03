import { z } from "zod";
import type { HarnessId } from "./domain.ts";
import type {
  HarnessInterjection,
  HarnessPermissionGate,
  HarnessPermissionRequest,
} from "./permission.ts";
import type { AgentWorktreePreference } from "./workspace.ts";

/** Every Harness Kuro negotiates with (ADR-0008). */
export const HARNESS_IDS = ["claude", "codex", "opencode", "pi"] as const;

export const harnessIdSchema = z.enum(HARNESS_IDS);

/**
 * An Agent's permission boundary (ADR-0007): a read-only Agent never receives a
 * writable worktree, while a workspace-write Agent executes inside one and
 * delivers a commit-bounded ChangeSet.
 */
export const AGENT_PERMISSION_MODES = ["read-only", "workspace-write"] as const;

export type AgentPermissionMode = (typeof AGENT_PERMISSION_MODES)[number];

export const agentPermissionModeSchema = z.enum(AGENT_PERMISSION_MODES);

/** A Commander MCP endpoint handed to a Leader Session. */
export interface HarnessMcpServer {
  name: string;
  url: string;
  headers?: Record<string, string>;
}

/**
 * Declared runtime capabilities of a Harness adapter. The Daemon degrades
 * unavailable actions instead of assuming uniform ACP support (ADR-0008).
 */
export interface HarnessCapabilities {
  streaming: boolean;
  sessionResume: boolean;
  liveInterjection: boolean;
  gracefulCancel: boolean;
  structuredEvents: boolean;
  tokenUsage: boolean;
  permissionControl: boolean;
  mcpTools: boolean;
}

export const harnessCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  sessionResume: z.boolean(),
  liveInterjection: z.boolean(),
  gracefulCancel: z.boolean(),
  structuredEvents: z.boolean(),
  tokenUsage: z.boolean(),
  permissionControl: z.boolean(),
  mcpTools: z.boolean(),
});

/** What local Harness discovery observed plus the adapter's declared capabilities. */
export interface HarnessDescriptor {
  id: HarnessId;
  /** Human readable product name, e.g. "Claude Code". */
  name: string;
  /** Executable looked up on PATH. */
  command: string;
  installed: boolean;
  version: string | null;
  binaryPath: string | null;
  protocol: "ACP" | "CLI";
  capabilities: HarnessCapabilities;
}

export const harnessDescriptorSchema = z.object({
  id: harnessIdSchema,
  name: z.string().min(1),
  command: z.string().min(1),
  installed: z.boolean(),
  version: z.string().min(1).nullable(),
  binaryPath: z.string().min(1).nullable(),
  protocol: z.enum(["ACP", "CLI"]),
  capabilities: harnessCapabilitiesSchema,
});

/** How a turn's continuity reaches its Harness (ADR-0008). */
export const HARNESS_CONTINUITY_MODES = ["fresh", "native_resume", "handoff"] as const;

export type HarnessContinuityMode = (typeof HARNESS_CONTINUITY_MODES)[number];

/** Why a turn preferred a fresh session over a native resume. */
export const HARNESS_HANDOFF_REASONS = [
  "harness_switch",
  "resume_failure",
  "resume_unavailable",
] as const;

export type HandoffReason = (typeof HARNESS_HANDOFF_REASONS)[number];

export interface HarnessContinuity {
  mode: HarnessContinuityMode;
  nativeSessionId: string | null;
  handoffPacketId: string | null;
  turnIndex: number;
  reason: HandoffReason | null;
}

/**
 * Every extra CLI flag an Agent may author, per Harness (ADR-0007). Agent `args`
 * are user-authored, so the Daemon enforces a strict ALLOWLIST — not a denylist
 * of known-bad flags — at the Zod schema boundary AND again right before an
 * invocation is built. A flag Kuro does not explicitly list here (a sandbox,
 * permission, MCP, hook, settings, tool, or extension switch) is rejected even
 * if it was invented after this allowlist was written.
 */
type HarnessArgValueSpec =
  | { kind: "boolean" }
  | { kind: "non-empty" }
  | { kind: "positive-int" }
  | { kind: "positive-number" }
  | { kind: "enum"; values: readonly string[] };

export interface HarnessArgSpec {
  flag: string;
  value: HarnessArgValueSpec;
}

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
function agentArgValueError(
  spec: HarnessArgSpec,
  value: string,
): string | null {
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
 * schemas and by every CLI invocation builder, so a document written under an
 * older rule set is still rejected at run time.
 */
export function assertAgentArgsSafe(
  harness: HarnessId,
  args: readonly string[] | undefined,
): void {
  const error = agentArgsError(harness, args);
  if (error !== null) {
    throw new Error(
      `Agent args for ${harness} are not allowed: ${error}`,
    );
  }
}

/** Human-readable tuning flags the Studio shows for the selected Harness. */
export function harnessTuningFlags(harness: HarnessId): readonly string[] {
  return (SAFE_HARNESS_ARG_SPECS[harness] ?? []).map((spec) => spec.flag);
}

/** Everything a Harness needs to execute one Worker Run or Leader turn. */
export interface HarnessRunRequest {
  missionId: string;
  /** Present for Worker Runs tied to a Task; `null` for Leader-only turns. */
  taskId: string | null;
  /** Present for Worker Runs; `null` for Leader-only turns. */
  workerRunId: string | null;
  /** Canonical turn ID associated with this execution when tracked. */
  turnId?: string | null;
  projectId: string;
  projectPath: string;
  agentId: string;
  agentRole: string;
  /** Markdown role instructions from the Home Repo Agent document. */
  agentInstructions: string;
  harnessId: HarnessId;
  objective: string;
  /**
   * The Context Compiler's prompt: cache-friendly static prefix first, volatile
   * Mission state last. Adapters that need a free-form prompt use this instead
   * of assembling their own from the fields above.
   */
  contextPrompt?: string;
  /** Canonical continuity decision made by the Daemon, never by the Harness. */
  continuity?: HarnessContinuity;
  /** The Agent's permission boundary for this run. */
  permissionMode?: AgentPermissionMode;
  /** Optional Agent model override forwarded to the Harness CLI. */
  model?: string;
  /**
   * Extra Agent-authored CLI arguments. Validated against the reserved-flag
   * denylist before they are ever appended to a real invocation.
   */
  args?: readonly string[];
  /** The Agent's worktree isolation preference (ADR-0007). */
  worktreePreference?: AgentWorktreePreference;
  /** Mission-scoped Commander MCP endpoints a Leader Session may call. */
  mcpServers?: readonly HarnessMcpServer[];
  /**
   * Daemon-injected control-plane environment (`KURO_API_URL`,
   * `KURO_SESSION_TOKEN`, `KURO_MISSION_ID`, `KURO_RUN_ID`, `PATH`). A Harness
   * that has a shell but no MCP reaches the same control plane through it.
   */
  controlEnv?: Readonly<Record<string, string>>;
  /**
   * The Daemon-owned authorization gate (ADR-0007). An adapter asks before an
   * action that is not routine inside its isolated worktree; the Daemon pauses
   * the run until the user answers, independently of plan approval.
   */
  permissionGate?: HarnessPermissionGate;
  /**
   * Live user interjections for this run. Only provided when the adapter
   * declares `liveInterjection`; otherwise the Daemon degrades the message to
   * a queued, stop-and-resume, or cancel-and-redispatch strategy.
   */
  interjections?: AsyncIterable<HarnessInterjection>;
}

/** Structured stream emitted by a Harness adapter while a Worker Run executes. */
export type HarnessStreamEvent =
  | { type: "output"; text: string }
  | { type: "session_started"; sessionId: string }
  | { type: "tool"; tool: string; label: string; status: "running" | "done" }
  | { type: "token_usage"; inputTokens: number; outputTokens: number }
  | { type: "permission_request"; request: HarnessPermissionRequest }
  | { type: "completed"; summary?: string }
  | { type: "failed"; reason: string; resumeFailed?: boolean };

/**
 * The single execution seam between the authoritative Daemon and every
 * external coding CLI (ADR-0001, ADR-0008). Tests substitute
 * FakeHarnessAdapter for this interface and nothing else.
 */
export interface HarnessAdapter {
  readonly descriptor: HarnessDescriptor;
  run(
    request: HarnessRunRequest,
    signal?: AbortSignal,
  ): AsyncIterable<HarnessStreamEvent>;
}

/**
 * The Agent fields that are only valid for the Harness the Agent is bound to.
 *
 * `model` and `args` are Harness-specific (Claude's `--effort high` is not a
 * Codex flag). When a follow-up turn or a Worker Run explicitly targets ANOTHER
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
