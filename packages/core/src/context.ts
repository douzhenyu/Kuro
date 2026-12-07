import { stableHash, type HarnessId } from "./primitives.ts";
import type { SubtaskState } from "./domain.ts";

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

/** The compact view of one `delegate` Subtask a handoff summary carries. */
export interface HandoffSubtaskBrief {
  agentLabel: string;
  harnessId: HarnessId;
  state: SubtaskState;
  summary?: string | null;
  artifacts?: readonly string[];
  decisions?: readonly string[];
  error?: string | null;
}

export interface BuildHandoffSummaryInput {
  /** Turns older than the recent-turn tail (oldest first). */
  olderTurns?: readonly ContextTurn[];
  /** Subtasks already recorded on this Thread. */
  subtasks?: readonly HandoffSubtaskBrief[];
  /** Checkout-relative paths currently modified in the Thread's workspace. */
  changedFiles?: readonly string[];
  /** Optional maximum total character budget (default 4000). */
  maxChars?: number;
}

/** The default character budget of one `buildHandoffSummary` answer. */
export const DEFAULT_HANDOFF_SUMMARY_MAX_CHARS = 4000;

/** One turn of the earlier-conversation section never exceeds this. */
const HANDOFF_TURN_LINE_MAX_CHARS = 240;

/** A subtask decision/artifact entry never exceeds this. */
const HANDOFF_DETAIL_LINE_MAX_CHARS = 160;

/** How many workspace paths the modified-files section lists. */
export const HANDOFF_MAX_CHANGED_FILES = 40;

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

/* ---------------------------------------------------------------------------
 * Handoff summary (`control-plane.md` §4: cross-Harness mid-thread handoff)
 * ------------------------------------------------------------------------- */

/** The very last code unit of a truncated string is never a lone surrogate. */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * A single-line, length-bounded rendering of free-form text.
 *
 * Whitespace is collapsed because one turn must occupy exactly one line, and a
 * cut never lands between the two halves of a surrogate pair, so the result is
 * always well-formed UTF-16 even when the budget falls inside an emoji.
 */
function compactLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  if (maxChars <= 1) return "";
  const kept = collapsed.slice(0, maxChars - 1);
  const lastCode = kept.charCodeAt(kept.length - 1);
  const body = isHighSurrogate(lastCode) ? kept.slice(0, -1) : kept;
  return `${body.trimEnd()}…`;
}

/** Cuts `text` to `maxChars` without ever splitting a surrogate pair. */
function truncateClean(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  const kept = text.slice(0, maxChars);
  const lastCode = kept.charCodeAt(kept.length - 1);
  const body = isHighSurrogate(lastCode) ? kept.slice(0, -1) : kept;
  // Prefer a whole-line cut; a mid-sentence cut is the last resort.
  const lastNewline = body.lastIndexOf("\n");
  if (lastNewline > body.length / 2) return body.slice(0, lastNewline).trimEnd();
  return body.trimEnd();
}

function renderHandoffTurn(turn: ContextTurn): string {
  const speaker = turn.role === "user" ? "User" : "Assistant";
  return `- ${speaker}: ${compactLine(turn.content, HANDOFF_TURN_LINE_MAX_CHARS)}`;
}

function renderHandoffSubtask(subtask: HandoffSubtaskBrief): string[] {
  const headline = subtask.summary ?? subtask.error ?? "(no result reported)";
  const lines = [
    `- ${compactLine(subtask.agentLabel, 60)} [${subtask.harnessId}] ${subtask.state}: ${compactLine(headline, HANDOFF_DETAIL_LINE_MAX_CHARS)}`,
  ];
  const decisions = (subtask.decisions ?? [])
    .map((entry) => compactLine(entry, HANDOFF_DETAIL_LINE_MAX_CHARS))
    .filter((entry) => entry.length > 0);
  if (decisions.length > 0) {
    lines.push(`  - decisions: ${decisions.join("; ")}`);
  }
  const artifacts = (subtask.artifacts ?? [])
    .map((entry) => compactLine(entry, HANDOFF_DETAIL_LINE_MAX_CHARS))
    .filter((entry) => entry.length > 0);
  if (artifacts.length > 0) {
    lines.push(`  - artifacts: ${artifacts.join(", ")}`);
  }
  return lines;
}

function renderChangedFiles(paths: readonly string[]): string {
  const shown = paths.slice(0, HANDOFF_MAX_CHANGED_FILES);
  const lines = shown.map((path) => `- ${path}`);
  const hidden = paths.length - shown.length;
  if (hidden > 0) lines.push(`- … and ${hidden} more`);
  return `### Modified workspace files\n${lines.join("\n")}`;
}

/**
 * Builds the deterministic, compact "what happened before now" block a
 * cross-Harness handoff carries (`handoff` and `fresh` continuity modes).
 *
 * Everything that varies between two identical Thread states — ordering of the
 * changed-file set, unbounded turn text, a wall clock — is removed, so the same
 * Thread state always compiles to the same bytes. That keeps the Harness-side
 * prompt cache stable and makes the summary safe to assert on.
 *
 * `null` means "there is nothing to summarize": a first Turn with no history.
 */
export function buildHandoffSummary(
  input: BuildHandoffSummaryInput,
): string | null {
  const maxChars = Math.max(
    0,
    Math.trunc(input.maxChars ?? DEFAULT_HANDOFF_SUMMARY_MAX_CHARS),
  );
  if (maxChars === 0) return null;

  const turnLines = (input.olderTurns ?? [])
    .filter((turn) => turn.content.trim().length > 0)
    .map(renderHandoffTurn);
  const subtaskLines = (input.subtasks ?? []).flatMap(renderHandoffSubtask);
  const changedFiles = [
    ...new Set(
      (input.changedFiles ?? [])
        .map((path) => path.trim())
        .filter((path) => path.length > 0),
    ),
  ].sort();

  const subtaskSection =
    subtaskLines.length > 0
      ? `### Delegated subtasks\n${subtaskLines.join("\n")}`
      : "";
  const filesSection =
    changedFiles.length > 0 ? renderChangedFiles(changedFiles) : "";
  const tailSections = [subtaskSection, filesSection].filter(
    (value) => value.length > 0,
  );
  if (turnLines.length === 0 && tailSections.length === 0) return null;

  // The tail sections (subtasks, modified files) are the most actionable part of
  // a handoff, so they get the budget first; the earlier conversation keeps
  // whatever is left, newest turn first.
  const reserved = tailSections.reduce(
    (total, value) => total + value.length + 2,
    0,
  );
  let remaining = Math.max(0, maxChars - reserved);
  const keptTurns: string[] = [];
  for (let index = turnLines.length - 1; index >= 0; index -= 1) {
    const line = turnLines[index];
    if (line === undefined) continue;
    const cost = line.length + 1;
    if (cost > remaining) break;
    keptTurns.unshift(line);
    remaining -= cost;
  }
  const turnsSection =
    keptTurns.length > 0
      ? `### Earlier conversation\n${keptTurns.join("\n")}`
      : "";

  const summary = joinSections([
    turnsSection,
    ...tailSections,
  ]);
  if (summary.length === 0) return null;
  return truncateClean(summary, maxChars);
}
