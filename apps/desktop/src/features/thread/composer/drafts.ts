import type { MessageDeliveryMode, ThreadRecord } from "@kuro/core";

/**
 * Pure per-Thread Composer draft state (B#7).
 *
 * The Composer is one component across every Thread, so its text MUST be keyed
 * by Thread id: switching from Thread A to Thread B has to show B's own draft,
 * B's own delivery mode, and never inherit A's `"interrupt"` intent. Keeping
 * the reducer here (instead of in the component) means the isolation rules are
 * covered by `node --test` with no DOM.
 */
export interface ComposerDraft {
  message: string;
  mode: MessageDeliveryMode;
}

export type ComposerDrafts = Record<string, ComposerDraft>;

export const EMPTY_DRAFT: ComposerDraft = { message: "", mode: "queue" };

/** The draft a Thread presents; an unseen Thread starts empty and queued. */
export function draftFor(drafts: ComposerDrafts, threadId: string): ComposerDraft {
  return drafts[threadId] ?? EMPTY_DRAFT;
}

function write(
  drafts: ComposerDrafts,
  threadId: string,
  patch: Partial<ComposerDraft>,
): ComposerDrafts {
  const current = draftFor(drafts, threadId);
  const next: ComposerDraft = { ...current, ...patch };
  if (next.message === current.message && next.mode === current.mode) return drafts;
  return { ...drafts, [threadId]: next };
}

export function setDraftMessage(
  drafts: ComposerDrafts,
  threadId: string,
  message: string,
): ComposerDrafts {
  return write(drafts, threadId, { message });
}

export function setDraftMode(
  drafts: ComposerDrafts,
  threadId: string,
  mode: MessageDeliveryMode,
): ComposerDrafts {
  return write(drafts, threadId, { mode });
}

/**
 * Clears a draft only when it still holds `submitted`.
 *
 * A send is in flight for a whole round-trip; if the human kept typing, the
 * newly typed text must survive. Returns the SAME record when nothing changed so
 * React can skip the update.
 */
export function clearSubmittedDraft(
  drafts: ComposerDrafts,
  threadId: string,
  submitted: string,
): ComposerDrafts {
  const current = drafts[threadId];
  if (current === undefined || current.message !== submitted) return drafts;
  if (current.message.length === 0) return drafts;
  return { ...drafts, [threadId]: { ...current, message: "" } };
}

/**
 * The delivery mode a send may actually use: `"interrupt"` is only meaningful
 * while the Thread runs, so a stale choice never interrupts an idle Thread.
 */
export function deliveryModeFor(
  thread: Pick<ThreadRecord, "state">,
  mode: MessageDeliveryMode,
): MessageDeliveryMode {
  return thread.state === "running" ? mode : "queue";
}
