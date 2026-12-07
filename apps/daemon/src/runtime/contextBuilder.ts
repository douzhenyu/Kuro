import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import {
  HARNESS_CAPABILITY_MATRIX,
  buildHandoffSummary,
  buildTurnContext,
  type BuiltTurnContext,
  type ContextTurn,
  type HandoffSubtaskBrief,
  type HarnessId,
  type ThreadRecord,
} from "@kuro/core";
import { canonicalPath, isPathInside } from "../kernel/paths.ts";

/**
 * Lightweight external-context assembly and cross-Harness handoff
 * (`control-plane.md` §4 `runtime/contextBuilder.ts`).
 *
 * The Daemon — never the Harness — decides how continuity reaches a Turn, and
 * the pure `buildTurnContext` in `@kuro/core` owns the prompt shape. This module
 * only supplies the two things core cannot: the Project's own `AGENTS.md` from
 * disk, and the Thread's recent turn tail from SQLite.
 */

/** A Project's instruction file is trusted up to this size, then cut. */
export const MAX_PROJECT_INSTRUCTIONS_BYTES = 32 * 1024;

/**
 * Reads `<projectPath>/AGENTS.md`.
 *
 * The read is defensive on purpose: a symlinked `AGENTS.md` that points outside
 * the Project would let a Thread pull an arbitrary host file into an Agent's
 * prompt, so the resolved real path must stay inside the Project. Anything
 * absent, unreadable, or escaping is reported as "no project instructions".
 */
export async function readProjectInstructions(
  projectPath: string,
): Promise<string | null> {
  const candidate = path.join(projectPath, "AGENTS.md");
  try {
    const info = await lstat(candidate);
    if (info.isSymbolicLink()) {
      const resolved = canonicalPath(candidate);
      if (!isPathInside(resolved, canonicalPath(projectPath))) return null;
    } else if (!info.isFile()) {
      return null;
    }
  } catch {
    return null;
  }
  try {
    const content = await readFile(candidate, "utf8");
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length <= MAX_PROJECT_INSTRUCTIONS_BYTES) return content;
    return bytes
      .subarray(0, MAX_PROJECT_INSTRUCTIONS_BYTES)
      .toString("utf8")
      .replace(/\uFFFD+$/, "");
  } catch {
    return null;
  }
}

export interface AssembleTurnContextInput {
  projectPath: string;
  thread: ThreadRecord;
  /** The Thread's bounded turn tail, oldest first. */
  recentTurns: readonly ContextTurn[];
  /**
   * Canonical turns OLDER than `recentTurns`, oldest first. A handoff compacts
   * them instead of re-sending them, so continuity survives a long Thread
   * without spending the whole prompt on it.
   */
  olderTurns?: readonly ContextTurn[];
  /** Subtasks this Thread already delegated, so a fresh session knows them. */
  subtasks?: readonly HandoffSubtaskBrief[];
  /** Checkout-relative paths the Thread's workspace currently modifies. */
  changedFiles?: readonly string[];
  currentRequest: string;
  /** The Harness that executed the previous Turn, or `null` for a first Turn. */
  previousHarnessId: HarnessId | null;
  /** Forces a `handoff` (a failed native resume, for example). */
  forceHandoffReason?: string | null;
  agentRole?: string;
  agentInstructions?: string;
}

export interface AssembledTurnContext {
  mode: "fresh" | "native_resume" | "handoff";
  built: BuiltTurnContext;
}

/**
 * Decides the continuity mode and compiles the prompt for exactly one Turn.
 *
 * Order matters: a forced handoff always wins, then a Harness switch, and only
 * then a native resume — so a Thread that moved to another Harness can never
 * resume a session id that belongs to the previous one.
 */
export async function assembleTurnContext(
  input: AssembleTurnContextInput,
): Promise<AssembledTurnContext> {
  const capability = HARNESS_CAPABILITY_MATRIX[input.thread.harnessId];
  const switched =
    input.previousHarnessId !== null &&
    input.previousHarnessId !== input.thread.harnessId;

  const forced = input.forceHandoffReason ?? null;
  let mode: AssembledTurnContext["mode"];
  let handoffNote: string | null = null;
  if (forced !== null || switched) {
    mode = "handoff";
    handoffNote = [
      switched
        ? `This Thread ran its previous turn on ${input.previousHarnessId} and continues on ${input.thread.harnessId}.`
        : null,
      forced,
      "Continue the Thread from the transcript below instead of assuming repository-only context.",
    ]
      .filter((line): line is string => line !== null && line.trim().length > 0)
      .join(" ");
  } else if (input.thread.nativeSessionId !== null && capability.sessionResume) {
    mode = "native_resume";
  } else {
    mode = "fresh";
  }

  const projectInstructions = await readProjectInstructions(input.projectPath);

  // A brand-new session cannot resume anything, so BOTH handoff and fresh carry
  // the compacted continuity block. `native_resume` never does: the Harness
  // session already holds every token, and re-sending it would defeat its cache.
  const hasHandoffDetail =
    (input.olderTurns?.length ?? 0) > 0 ||
    (input.subtasks?.length ?? 0) > 0 ||
    (input.changedFiles?.length ?? 0) > 0;
  const threadSummary =
    mode === "handoff" || (mode === "fresh" && hasHandoffDetail)
      ? buildHandoffSummary({
          olderTurns: input.olderTurns ?? [],
          subtasks: input.subtasks ?? [],
          changedFiles: input.changedFiles ?? [],
        })
      : null;

  const built = buildTurnContext({
    mode,
    currentRequest: input.currentRequest,
    recentTurns: input.recentTurns,
    projectInstructions,
    ...(threadSummary !== null ? { threadSummary } : {}),
    ...(input.agentRole !== undefined ? { agentRole: input.agentRole } : {}),
    ...(input.agentInstructions !== undefined
      ? { agentInstructions: input.agentInstructions }
      : {}),
    ...(handoffNote !== null ? { handoffNote } : {}),
  });

  return { mode, built };
}
