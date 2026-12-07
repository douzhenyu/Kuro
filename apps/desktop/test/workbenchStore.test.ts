import assert from "node:assert/strict";
import test from "node:test";
import type {
  ProjectRecord,
  ThreadDetail,
  ThreadRecord,
  TimelineItemRecord,
} from "@kuro/core";
import {
  applyRealtimeEvent,
  createInitialWorkbenchState,
  hydrateProjectsAndThreads,
  hydrateThreadDetail,
  type RealtimeEventInput,
  type WorkbenchState,
} from "../src/client/store.ts";

/**
 * The deterministic reducer (`control-plane.md` §6.2).
 *
 * These tests drive the SAME event payloads the Daemon appends
 * (`turnRunner.ts`, `permissionGate.ts`, `delegator.ts`) through the same 11
 * variants, so a renamed payload key fails here instead of in the UI.
 */

const PROJECT: ProjectRecord = {
  id: "prj_1",
  name: "Kuro",
  path: "/repo/kuro",
  defaultHarness: "claude",
  setupHook: null,
  sharedDirectories: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function thread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: "thr_1",
    projectId: "prj_1",
    title: "Thread one",
    state: "idle",
    waitingReason: null,
    waitingPrompt: null,
    workspaceMode: "worktree",
    worktreePath: "/repo/kuro/.kuro/worktrees/thr_1",
    branch: "kuro/thr_1",
    baseCommit: "base1234567",
    harnessId: "claude",
    model: null,
    permissionMode: "workspace-write",
    nativeSessionId: null,
    inputTokens: 0,
    outputTokens: 0,
    lastError: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function item(overrides: Partial<TimelineItemRecord> = {}): TimelineItemRecord {
  return {
    id: "item_1",
    threadId: "thr_1",
    turnId: "turn_1",
    seq: 1,
    kind: "assistant_text",
    payload: { text: "Hel", streaming: true, harnessId: "claude", model: null },
    createdAt: "2026-01-01T00:00:01.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}

function detail(overrides: Partial<ThreadDetail> = {}): ThreadDetail {
  return {
    thread: thread(),
    items: [],
    subtasks: [],
    checkpoints: [],
    pendingPermissions: [],
    ...overrides,
  };
}

function hydrated(): WorkbenchState {
  const base = hydrateProjectsAndThreads(
    createInitialWorkbenchState(),
    [PROJECT],
    [thread()],
  );
  return hydrateThreadDetail(base, detail());
}

function event(
  eventType: RealtimeEventInput["eventType"],
  payload: Record<string, unknown>,
  overrides: Partial<RealtimeEventInput> = {},
): RealtimeEventInput {
  return {
    seq: 1,
    threadId: "thr_1",
    eventType,
    payload,
    createdAt: "2026-01-01T00:00:02.000Z",
    ...overrides,
  };
}

test("the initial state is empty and every derived collection is a plain record", () => {
  assert.deepEqual(createInitialWorkbenchState(), {
    projects: [],
    threads: {},
    threadOrder: [],
    details: {},
    diffRevisionByThread: {},
    lastSeq: 0,
  });
});

test("hydration replaces projects and orders threads by newest activity", () => {
  const older = thread({ id: "thr_old", updatedAt: "2026-01-01T00:00:00.000Z" });
  const newer = thread({ id: "thr_new", updatedAt: "2026-02-01T00:00:00.000Z" });
  const state = hydrateProjectsAndThreads(
    createInitialWorkbenchState(),
    [PROJECT],
    [older, newer],
  );
  assert.deepEqual(state.projects, [PROJECT]);
  assert.deepEqual(state.threadOrder, ["thr_new", "thr_old"]);
  assert.equal(state.threads["thr_new"]?.id, "thr_new");
});

test("a thread detail snapshot carries its thread, items, checkpoints, and permissions", () => {
  const state = hydrateThreadDetail(
    hydrateProjectsAndThreads(createInitialWorkbenchState(), [PROJECT], []),
    detail({
      items: [item({ id: "item_2", seq: 2 }), item({ id: "item_1", seq: 1 })],
    }),
  );
  assert.deepEqual(state.threadOrder, ["thr_1"]);
  assert.equal(state.details["thr_1"]?.items.length, 2);
  assert.equal(state.details["thr_1"]?.thread.title, "Thread one");
});

test("thread.created and thread.updated upsert the thread record", () => {
  const created = thread({ id: "thr_2", updatedAt: "2026-03-01T00:00:00.000Z" });
  const withNew = applyRealtimeEvent(
    hydrated(),
    event("thread.created", { thread: created }, { seq: 3 }),
  );
  assert.equal(withNew.threads["thr_2"]?.id, "thr_2");
  assert.equal(withNew.threadOrder[0], "thr_2");
  assert.equal(withNew.lastSeq, 3);

  const updated = thread({ title: "Renamed", state: "running" });
  const withUpdate = applyRealtimeEvent(
    withNew,
    event("thread.updated", { thread: updated }, { seq: 4 }),
  );
  assert.equal(withUpdate.threads["thr_1"]?.title, "Renamed");
  assert.equal(withUpdate.details["thr_1"]?.thread.state, "running");
  // The previous state is untouched.
  assert.equal(withNew.threads["thr_1"]?.title, "Thread one");
});

test("thread.deleted removes the thread, its detail, and its diff revision", () => {
  const before = applyRealtimeEvent(
    hydrated(),
    event("workspace.diff_changed", { threadId: "thr_1" }),
  );
  assert.equal(before.diffRevisionByThread["thr_1"], 1);
  const after = applyRealtimeEvent(
    before,
    event("thread.deleted", { threadId: "thr_1" }, { seq: 5 }),
  );
  assert.deepEqual(after.threads, {});
  assert.deepEqual(after.threadOrder, []);
  assert.deepEqual(after.details, {});
  assert.deepEqual(after.diffRevisionByThread, {});
  assert.equal(after.lastSeq, 5);
});

test("timeline.item_added appends in seq order and dedupes by itemId", () => {
  const base = hydrated();
  const added = applyRealtimeEvent(
    base,
    event("timeline.item_added", {
      itemId: "item_9",
      kind: "system_note",
      seq: 9,
      turnId: null,
      payload: { level: "info", message: "hello" },
    }),
  );
  assert.equal(added.details["thr_1"]?.items.length, 1);
  assert.equal(added.details["thr_1"]?.items[0]?.seq, 9);

  const earlier = applyRealtimeEvent(
    added,
    event("timeline.item_added", {
      itemId: "item_2",
      kind: "user_message",
      seq: 2,
      turnId: "turn_1",
      payload: { text: "hi" },
    }),
  );
  assert.deepEqual(
    earlier.details["thr_1"]?.items.map((entry) => entry.seq),
    [2, 9],
  );
  assert.equal(earlier.details["thr_1"]?.items[1]?.createdAt, "2026-01-01T00:00:02.000Z");

  // A replay of the same item must not duplicate it.
  const replayed = applyRealtimeEvent(
    earlier,
    event("timeline.item_added", {
      itemId: "item_9",
      kind: "system_note",
      seq: 9,
      turnId: null,
      payload: { level: "info", message: "hello" },
    }),
  );
  assert.equal(replayed.details["thr_1"]?.items.length, 2);
});

test("timeline.item_delta accumulates streaming text on the matching assistant item", () => {
  const base = hydrateThreadDetail(hydrated(), detail({ items: [item()] }));
  const first = applyRealtimeEvent(
    base,
    event("timeline.item_delta", { itemId: "item_1", seq: 1, delta: "lo" }),
    { seq: 2 },
  );
  const second = applyRealtimeEvent(
    first,
    event("timeline.item_delta", { itemId: "item_1", seq: 1, delta: "!" }, { seq: 3 }),
  );
  const payload = second.details["thr_1"]?.items[0]
    ?.payload as { text: string; streaming: boolean };
  assert.equal(payload.text, "Hello!");
  assert.equal(payload.streaming, true);
  // The original snapshot is not mutated.
  assert.equal((base.details["thr_1"]?.items[0]?.payload as { text: string }).text, "Hel");

  // A delta for an unknown item is ignored rather than invented.
  const ignored = applyRealtimeEvent(
    second,
    event("timeline.item_delta", { itemId: "nope", seq: 1, delta: "?" }, { seq: 4 }),
  );
  assert.deepEqual(ignored.details, second.details);
});

test("timeline.item_updated replaces the payload and its timestamp", () => {
  const base = hydrateThreadDetail(hydrated(), detail({ items: [item()] }));
  const updated = applyRealtimeEvent(
    base,
    event(
      "timeline.item_updated",
      {
        itemId: "item_1",
        kind: "assistant_text",
        seq: 1,
        turnId: "turn_1",
        payload: { text: "Hello", streaming: false, harnessId: "claude", model: "opus" },
      },
      { createdAt: "2026-01-01T00:00:09.000Z" },
    ),
  );
  const entry = updated.details["thr_1"]?.items[0];
  assert.equal((entry?.payload as { streaming: boolean }).streaming, false);
  assert.equal(entry?.updatedAt, "2026-01-01T00:00:09.000Z");
  assert.equal(entry?.createdAt, "2026-01-01T00:00:01.000Z");
});

test("permission.requested and permission.decided keep the pending list in sync", () => {
  const base = hydrateThreadDetail(
    hydrated(),
    detail({
      items: [
        item({
          id: "item_perm",
          seq: 5,
          kind: "permission",
          payload: {
            requestId: "req_1",
            actionKind: "shell",
            action: "rm -rf build",
            reason: "destructive",
            state: "pending",
          },
        }),
      ],
    }),
  );

  const requested = applyRealtimeEvent(
    base,
    event(
      "permission.requested",
      {
        requestId: "req_1",
        threadId: "thr_1",
        turnId: "turn_1",
        runId: "run_1",
        kind: "shell",
        action: "rm -rf build",
        reason: "destructive",
        classification: "destructive",
      },
      { seq: 6 },
    ),
  );
  assert.deepEqual(
    requested.details["thr_1"]?.pendingPermissions.map((entry) => entry.id),
    ["req_1"],
  );
  assert.equal(requested.details["thr_1"]?.pendingPermissions[0]?.state, "pending");

  const decided = applyRealtimeEvent(
    requested,
    event(
      "permission.decided",
      {
        requestId: "req_1",
        threadId: "thr_1",
        turnId: "turn_1",
        kind: "shell",
        decision: "deny",
        state: "denied",
        note: "too risky",
      },
      { seq: 7, createdAt: "2026-01-01T00:00:08.000Z" },
    ),
  );
  assert.deepEqual(decided.details["thr_1"]?.pendingPermissions, []);
  const payload = decided.details["thr_1"]?.items[0]?.payload as {
    state: string;
    decisionNote: string | null;
  };
  assert.equal(payload.state, "denied");
  assert.equal(payload.decisionNote, "too risky");
  assert.equal(decided.details["thr_1"]?.items[0]?.updatedAt, "2026-01-01T00:00:08.000Z");
});

test("workspace.diff_changed bumps only that thread's diff revision", () => {
  const base = hydrated();
  const once = applyRealtimeEvent(base, event("workspace.diff_changed", { threadId: "thr_1" }));
  const twice = applyRealtimeEvent(
    once,
    event("workspace.diff_changed", { threadId: "thr_1" }, { seq: 2 }),
  );
  assert.equal(twice.diffRevisionByThread["thr_1"], 2);
  assert.equal(twice.diffRevisionByThread["thr_other"], undefined);
  assert.deepEqual(once.diffRevisionByThread, { thr_1: 1 });
});

test("workspace.checkpoint_created appends the checkpoint and bumps the diff revision", () => {
  const checkpoint = {
    id: "cp_1",
    threadId: "thr_1",
    turnId: "turn_1",
    baseCommit: "base1234567",
    headCommit: "head1234567",
    filesChanged: 3,
    createdAt: "2026-01-01T00:00:05.000Z",
  };
  const once = applyRealtimeEvent(
    hydrated(),
    event("workspace.checkpoint_created", { checkpoint }, { seq: 2 }),
  );
  assert.equal(once.details["thr_1"]?.checkpoints.length, 1);
  assert.equal(once.details["thr_1"]?.checkpoints[0]?.headCommit, "head1234567");
  assert.equal(once.diffRevisionByThread["thr_1"], 1);

  const replayed = applyRealtimeEvent(
    once,
    event("workspace.checkpoint_created", { checkpoint }, { seq: 3 }),
  );
  assert.equal(replayed.details["thr_1"]?.checkpoints.length, 1);
  assert.equal(replayed.diffRevisionByThread["thr_1"], 2);
});

test("subtask.updated upserts a subtask and then folds in its outcome", () => {
  const started = applyRealtimeEvent(
    hydrated(),
    event("subtask.updated", {
      subtaskId: "sub_1",
      batchId: "batch_1",
      state: "running",
      agentLabel: "explorer",
    }),
  );
  assert.equal(started.details["thr_1"]?.subtasks.length, 1);
  assert.equal(started.details["thr_1"]?.subtasks[0]?.state, "running");

  const finished = applyRealtimeEvent(
    started,
    event(
      "subtask.updated",
      {
        subtaskId: "sub_1",
        batchId: "batch_1",
        state: "done",
        agentLabel: "explorer",
        summary: "found the bug",
        commit: "abc1234",
      },
      { seq: 2 },
    ),
  );
  const subtask = finished.details["thr_1"]?.subtasks[0];
  assert.equal(finished.details["thr_1"]?.subtasks.length, 1);
  assert.equal(subtask?.state, "done");
  assert.equal(subtask?.outcome?.summary, "found the bug");
  assert.equal(subtask?.outcome?.commit, "abc1234");
});

test("events for an un-hydrated thread still advance the cursor", () => {
  const base = createInitialWorkbenchState();
  const next = applyRealtimeEvent(
    base,
    event("timeline.item_added", {
      itemId: "item_1",
      kind: "user_message",
      seq: 1,
      turnId: null,
      payload: { text: "hi" },
    }, { seq: 42 }),
  );
  assert.deepEqual(next.details, {});
  assert.equal(next.lastSeq, 42);
  // A stale (already folded) seq never moves the cursor backwards.
  assert.equal(applyRealtimeEvent(next, event("thread.updated", { thread: thread() }, { seq: 3 })).lastSeq, 42);
});
