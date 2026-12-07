import type { SubtaskRecord } from "@kuro/core";

/**
 * Pure batch arithmetic for `delegate` fan-outs (ADR-0016 §3, `delegator.ts`).
 *
 * A `delegate` call spawns N sub-agents under ONE `batchId`, so the Inspector's
 * `subtasks` tab is a list of batches, not a flat list of cards. Zero React, zero
 * DOM, no I/O: `node --test` drives it directly.
 */

/** One `delegate` batch and its live rollup. */
export interface SubtaskBatchGroup {
  batchId: string;
  /** The newest sub-task's `createdAt`: what orders batches.
   *
   * ISO-8601 UTC timestamps compare correctly as plain strings, which is why
   * this is a string and not a `Date`. */
  createdAt: string;
  subtasks: SubtaskRecord[];
  total: number;
  done: number;
  running: number;
  queued: number;
  failed: number;
  cancelled: number;
  /** `queued + running`: work a Cancel click can still stop. */
  active: number;
}

const ACTIVE_STATES: ReadonlySet<SubtaskRecord["state"]> = new Set([
  "queued",
  "running",
]);

/** How many sub-tasks of this Thread can still be stopped. */
export function countActiveSubtasks(subtasks: readonly SubtaskRecord[]): number {
  return subtasks.filter((subtask) => ACTIVE_STATES.has(subtask.state)).length;
}

/** `(createdAt, id)`: total order, so a batch renders the same on every fold. */
function creationOrder(left: SubtaskRecord, right: SubtaskRecord): number {
  if (left.createdAt !== right.createdAt) {
    return left.createdAt < right.createdAt ? -1 : 1;
  }
  return left.id.localeCompare(right.id);
}

/**
 * Groups sub-tasks by batch: newest batch first, each batch in creation order.
 *
 * The counts are computed from the same pass that groups, so a card and its
 * header can never disagree.
 */
export function groupSubtasksByBatch(
  subtasks: readonly SubtaskRecord[],
): SubtaskBatchGroup[] {
  const byBatch = new Map<string, SubtaskRecord[]>();
  for (const subtask of subtasks) {
    const bucket = byBatch.get(subtask.batchId);
    if (bucket === undefined) byBatch.set(subtask.batchId, [subtask]);
    else bucket.push(subtask);
  }

  const groups: SubtaskBatchGroup[] = [];
  for (const [batchId, bucket] of byBatch) {
    const ordered = [...bucket].sort(creationOrder);
    const group: SubtaskBatchGroup = {
      batchId,
      createdAt: ordered.at(-1)?.createdAt ?? "",
      subtasks: ordered,
      total: ordered.length,
      done: 0,
      running: 0,
      queued: 0,
      failed: 0,
      cancelled: 0,
      active: 0,
    };
    for (const subtask of ordered) {
      group[subtask.state] += 1;
      if (ACTIVE_STATES.has(subtask.state)) group.active += 1;
    }
    groups.push(group);
  }

  return groups.sort((left, right) => {
    if (left.createdAt !== right.createdAt) {
      return left.createdAt < right.createdAt ? 1 : -1;
    }
    return left.batchId.localeCompare(right.batchId);
  });
}
