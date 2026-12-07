import assert from "node:assert/strict";
import test from "node:test";
import type { SubtaskRecord } from "@kuro/core";
import {
  countActiveSubtasks,
  groupSubtasksByBatch,
} from "../src/features/inspector/subtaskGroups.ts";

/**
 * `delegate` fan-out rollups (`delegator.ts`).
 *
 * The Inspector's `subtasks` tab is pure arithmetic over `detail.subtasks`, so
 * every rule — creation order, newest batch first, the five state counts — is
 * asserted here directly instead of through a rendered card.
 */

function subtask(overrides: Partial<SubtaskRecord> = {}): SubtaskRecord {
  return {
    id: "sub_1",
    batchId: "batch_1",
    threadId: "thr_1",
    idempotencyKey: null,
    agentLabel: "explorer",
    harnessId: "claude",
    objective: "find the bug",
    writeScope: [],
    runVerify: false,
    state: "queued",
    outcome: null,
    error: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    finishedAt: null,
    ...overrides,
  };
}

test("an empty thread groups into no batches", () => {
  assert.deepEqual(groupSubtasksByBatch([]), []);
  assert.equal(countActiveSubtasks([]), 0);
});

test("one batch reports total, per-state counts, and active work", () => {
  const groups = groupSubtasksByBatch([
    subtask({ id: "sub_1", state: "done" }),
    subtask({ id: "sub_2", state: "running", createdAt: "2026-01-01T00:00:01.000Z" }),
    subtask({ id: "sub_3", state: "failed", createdAt: "2026-01-01T00:00:02.000Z" }),
    subtask({ id: "sub_4", state: "cancelled", createdAt: "2026-01-01T00:00:03.000Z" }),
    subtask({ id: "sub_5", state: "queued", createdAt: "2026-01-01T00:00:04.000Z" }),
  ]);

  assert.equal(groups.length, 1);
  const group = groups[0];
  assert.ok(group);
  assert.equal(group.batchId, "batch_1");
  assert.equal(group.total, 5);
  assert.equal(group.done, 1);
  assert.equal(group.running, 1);
  assert.equal(group.queued, 1);
  assert.equal(group.failed, 1);
  assert.equal(group.cancelled, 1);
  // queued + running: the only sub-tasks a Cancel click can still stop.
  assert.equal(group.active, 2);
  // The batch is ordered by the newest member's createdAt.
  assert.equal(group.createdAt, "2026-01-01T00:00:04.000Z");
  assert.deepEqual(
    group.subtasks.map((entry) => entry.id),
    ["sub_1", "sub_2", "sub_3", "sub_4", "sub_5"],
  );
});

test("sub-tasks keep creation order inside a batch, whatever the input order", () => {
  const groups = groupSubtasksByBatch([
    subtask({ id: "sub_c", createdAt: "2026-01-01T00:00:03.000Z" }),
    subtask({ id: "sub_a", createdAt: "2026-01-01T00:00:01.000Z" }),
    subtask({ id: "sub_b", createdAt: "2026-01-01T00:00:02.000Z" }),
  ]);
  assert.deepEqual(
    groups[0]?.subtasks.map((entry) => entry.id),
    ["sub_a", "sub_b", "sub_c"],
  );
});

test("batches are newest-first by latest createdAt, then by batchId", () => {
  const groups = groupSubtasksByBatch([
    subtask({ id: "old", batchId: "batch_old", createdAt: "2026-01-01T00:00:00.000Z" }),
    subtask({ id: "new_1", batchId: "batch_new", createdAt: "2026-01-02T00:00:00.000Z" }),
    subtask({ id: "new_2", batchId: "batch_new", createdAt: "2026-01-02T00:00:05.000Z" }),
    // Two batches sharing their newest timestamp fall back to the batchId.
    subtask({ id: "mid_b", batchId: "batch_b", createdAt: "2026-01-01T12:00:00.000Z" }),
    subtask({ id: "mid_a", batchId: "batch_a", createdAt: "2026-01-01T12:00:00.000Z" }),
  ]);
  assert.deepEqual(
    groups.map((group) => group.batchId),
    ["batch_new", "batch_a", "batch_b", "batch_old"],
  );
  assert.equal(groups[0]?.total, 2);
  assert.equal(groups[0]?.createdAt, "2026-01-02T00:00:05.000Z");
});

test("countActiveSubtasks counts only queued and running work", () => {
  assert.equal(
    countActiveSubtasks([
      subtask({ id: "a", state: "queued" }),
      subtask({ id: "b", state: "running" }),
      subtask({ id: "c", state: "done" }),
      subtask({ id: "d", state: "failed" }),
      subtask({ id: "e", state: "cancelled" }),
    ]),
    2,
  );
});
