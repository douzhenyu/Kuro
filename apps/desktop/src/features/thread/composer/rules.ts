import {
  HARNESS_CAPABILITY_MATRIX,
  HARNESS_IDS,
  type AgentPermissionMode,
  type HarnessId,
} from "@kuro/core";

/**
 * Pure Composer rules (`control-plane.md` §8.2, ADR-0008).
 *
 * The Composer may not offer a mode the selected Harness cannot honour, and it
 * must tell the human when a send is about to hand off context. Both are plain
 * functions so `node --test` covers them without a DOM.
 */

/** True when the Harness has a real `workspace-write` sandbox. */
export function harnessIsWritable(harnessId: HarnessId): boolean {
  return HARNESS_CAPABILITY_MATRIX[harnessId].writable;
}

/**
 * The permission mode a Thread can actually run under with this Harness: a
 * read-only Harness (e.g. `pi`) silently keeps `workspace-write` off the table.
 */
export function permissionModeFor(
  harnessId: HarnessId,
  current: AgentPermissionMode,
): AgentPermissionMode {
  return harnessIsWritable(harnessId) ? current : "read-only";
}

/** Why the `workspace-write` toggle is disabled, in the operator's words. */
export function readOnlyOnlyReason(name: string): string {
  return `${name} only supports read-only mode`;
}

/**
 * The inline notice shown before a send that changes Harness on a Thread that
 * already has history — the Daemon carries the transcript across, so the human
 * must know the switch is a hand-off and not a fresh start.
 */
export function handoffNotice(
  from: HarnessId,
  to: HarnessId,
  hasHistory: boolean,
): string | null {
  if (!hasHistory || from === to) return null;
  if (!HARNESS_IDS.includes(from) || !HARNESS_IDS.includes(to)) return null;
  return `将从 ${from} 切换至 ${to}，发送后自动交接上下文与工作区变更`;
}

/** The Composer's placeholder while the Agent is blocked on a question. */
export const REPLY_PLACEHOLDER = "回复 Agent 的问题…（Enter 发送，Shift+Enter 换行）";

export const DEFAULT_PLACEHOLDER = "给这个 Thread 发消息…（Enter 发送，Shift+Enter 换行）";

/** A Thread waiting for an answer, not for an acceptance decision. */
export function awaitingReply(
  state: string,
  waitingReason: string | null,
): boolean {
  return state === "waiting" && waitingReason === "input";
}
