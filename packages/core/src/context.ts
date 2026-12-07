import { stableHash } from "./primitives.ts";

/**
 * Lightweight external-context assembly and cross-Harness handoff
 * (`control-plane.md` §4 `runtime/contextBuilder.ts`, ADR-0008).
 *
 * The whole point is byte stability: the static prefix depends ONLY on the
 * Agent role, its instructions, and the Project's own instruction file, so a
 * Harness that caches its prompt prefix keeps hitting that cache across turns,
 * summary updates, and new requests. `staticPrefixHash` proves it.
 */

/** A `fresh`/`handoff` turn carries at most this many canonical turn tails. */
export const DEFAULT_MAX_RECENT_TURNS = 6;

/** One canonical turn tail carried into a `fresh`/`handoff` session. */
export interface ContextTurn {
  role: "user" | "assistant";
  content: string;
}

export interface BuildTurnContextInput {
  /** The Agent's role, e.g. "Implementer". */
  agentRole?: string;
  agentInstructions?: string;
  /** The target repository's own `AGENTS.md`, read by the Daemon. */
  projectInstructions?: string | null;
  /** The rolling summary the Daemon maintains for this Thread. */
  threadSummary?: string | null;
  /** Canonical turn tails, oldest first. */
  recentTurns?: readonly ContextTurn[];
  mode: "fresh" | "native_resume" | "handoff";
  currentRequest: string;
  /** Why the session changed, present for `handoff`. */
  handoffNote?: string | null;
  maxRecentTurns?: number;
}

/** The compiled prompt for exactly one turn. */
export interface BuiltTurnContext {
  /** Cache-friendly prefix: role, instructions, project instructions. */
  staticPrefix: string;
  /** Volatile suffix: handoff note, summary, recent turns, current request. */
  dynamicSuffix: string;
  /** What the adapter sends when it accepts a free-form prompt. */
  prompt: string;
  /** `stableHash(staticPrefix)`, byte-identical across turns. */
  staticPrefixHash: string;
}

function section(heading: string, body: string): string {
  const trimmed = body.trim();
  if (trimmed.length === 0) return "";
  return `${heading}\n${trimmed}`;
}

function renderRecentTurns(turns: readonly ContextTurn[]): string {
  const rendered = turns
    .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.content.trim()}`)
    .filter((line) => line.length > 0);
  if (rendered.length === 0) return "";
  return `## Recent turns\n${rendered.join("\n\n")}`;
}

function joinSections(sections: readonly string[]): string {
  return sections.filter((value) => value.length > 0).join("\n\n");
}

/**
 * Builds the context for ONE turn.
 *
 * `native_resume` sends only the new request: the Harness session already holds
 * every prior token, so re-sending the prefix would both waste the cache and
 * duplicate history. `fresh` and `handoff` re-send everything the new session
 * cannot know: the optional handoff note, the rolling summary, a bounded tail of
 * recent turns, and the current request.
 */
export function buildTurnContext(input: BuildTurnContextInput): BuiltTurnContext {
  const staticPrefix = joinSections([
    section("# Role", input.agentRole ?? ""),
    section("# Instructions", input.agentInstructions ?? ""),
    section("# Project instructions", input.projectInstructions ?? ""),
  ]);

  const currentRequest = section("# Current request", input.currentRequest);

  let dynamicSuffix: string;
  if (input.mode === "native_resume") {
    dynamicSuffix = currentRequest;
  } else {
    const maxRecentTurns = Math.max(0, input.maxRecentTurns ?? DEFAULT_MAX_RECENT_TURNS);
    const recentTurns =
      maxRecentTurns === 0
        ? []
        : (input.recentTurns ?? []).slice(-maxRecentTurns);
    dynamicSuffix = joinSections([
      section("# Handoff", input.handoffNote ?? ""),
      section("# Thread summary", input.threadSummary ?? ""),
      renderRecentTurns(recentTurns),
      currentRequest,
    ]);
  }

  const prompt =
    input.mode === "native_resume"
      ? dynamicSuffix
      : joinSections([staticPrefix, dynamicSuffix]);

  return {
    staticPrefix,
    dynamicSuffix,
    prompt,
    staticPrefixHash: stableHash(staticPrefix),
  };
}
