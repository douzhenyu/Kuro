import type { SubtaskState } from "@kuro/core";

/**
 * Pure presentation helpers for `delegate` sub-tasks.
 *
 * Both the Timeline's `SubtaskCard` and the Inspector's `SubtasksTab` render the
 * same five states, so the tone map lives here once — no React, no DOM, no
 * import from either feature, so `node --test` can assert it directly.
 */

export interface SubtaskTone {
  /** Badge chrome: border + surface + text. */
  badge: string;
  /** The status dot beside the label. */
  dot: string;
}

/** Minimalist palette only: neutral, indigo, green, red, amber. */
export const SUBTASK_TONE: Readonly<Record<SubtaskState, SubtaskTone>> = {
  queued: { badge: "border-[#E7E7EA] bg-[#F5F5F7] text-[#6F6F76]", dot: "bg-[#9A9AA0]" },
  running: {
    badge: "border-[#D7DBF8] bg-[#F6F7FF] text-[#353B7D]",
    dot: "bg-[#5A5AC0]",
  },
  done: { badge: "border-[#CBE6D6] bg-[#F6FCF8] text-[#2E7D4F]", dot: "bg-[#2E9E5B]" },
  failed: { badge: "border-[#F0C6C6] bg-[#FFF7F7] text-[#8A1F1F]", dot: "bg-[#B91C1C]" },
  cancelled: {
    badge: "border-[#F0D4A8] bg-[#FFFBF2] text-[#8A5A12]",
    dot: "bg-[#D9A24A]",
  },
};

/** Only work that has not finished can be cancelled. */
export function isCancellable(state: SubtaskState): boolean {
  return state === "queued" || state === "running";
}

/** A batch or subtask id rendered compactly: `batch_01H…` stays readable. */
export function shortId(id: string, keep = 8): string {
  if (id.length <= keep + 1) return id;
  return `${id.slice(0, keep)}…`;
}
