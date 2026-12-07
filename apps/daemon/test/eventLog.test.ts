import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { RealtimeEventRecord } from "@kuro/core";
import { EventLog } from "../src/kernel/eventLog.ts";

function newLog(
  options: { now?: () => string; maxRetained?: number } = {},
): { log: EventLog; db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  return { log: new EventLog(db, options), db };
}

test("append assigns a monotonic seq and persists the payload verbatim", () => {
  const { log } = newLog({ now: () => "2024-01-01T00:00:00.000Z" });
  const first = log.append("thread-1", "thread.created", { title: "First" });
  const second = log.append("thread-1", "timeline.item_added", {
    itemId: "item-1",
    kind: "assistant_text",
  });
  const third = log.append(null, "workspace.diff_changed", {});

  assert.deepEqual(
    [first.seq, second.seq, third.seq],
    [1, 2, 3],
    "seq is strictly increasing",
  );
  assert.deepEqual(first, {
    seq: 1,
    threadId: "thread-1",
    type: "thread.created",
    payload: { title: "First" },
    createdAt: "2024-01-01T00:00:00.000Z",
  });
  assert.equal(third.threadId, null, "a Project-level event has no Thread");
  assert.equal(log.latestSeq(), 3);
  assert.equal(log.oldestSeq(), 1);
});

test("an empty log reports seq 0 and replays nothing", () => {
  const { log } = newLog();
  assert.equal(log.latestSeq(), 0);
  assert.equal(log.oldestSeq(), 0);
  assert.deepEqual(log.replay(0), { kind: "events", events: [] });
  // A client that reconnects with a non-zero cursor against an empty log still
  // gets an empty replay, not a gap.
  assert.deepEqual(log.replay(7), { kind: "events", events: [] });
});

test("replay returns exactly the events after the cursor, in seq order", () => {
  const { log } = newLog();
  for (const title of ["a", "b", "c", "d"]) {
    log.append("thread-1", "thread.updated", { title });
  }
  const replay = log.replay(2);
  assert.equal(replay.kind, "events");
  assert.deepEqual(
    replay.kind === "events" ? replay.events.map((event) => event.seq) : [],
    [3, 4],
  );
  // The cursor itself is exclusive.
  assert.deepEqual(
    log.replay(4).kind === "events"
      ? (log.replay(4) as { events: RealtimeEventRecord[] }).events
      : [],
    [],
  );
  // The bound applies to the oldest rows, so a live client catches up in pages.
  const page = log.replay(0, 2);
  assert.equal(page.kind === "events" ? page.events.length : -1, 2);
});

test("prune keeps the newest rows and a stale cursor becomes a replay gap", () => {
  const { log } = newLog();
  for (let index = 0; index < 10; index += 1) {
    log.append("thread-1", "timeline.item_added", { index });
  }
  assert.equal(log.prune(3), 7, "seven oldest rows are deleted");
  assert.equal(log.oldestSeq(), 8);
  assert.equal(log.latestSeq(), 10);

  // A cursor inside the retained window still replays normally.
  const partial = log.replay(8);
  assert.equal(partial.kind, "events");
  assert.deepEqual(
    partial.kind === "events" ? partial.events.map((event) => event.seq) : [],
    [9, 10],
  );

  // A cursor older than the retained window is a gap: the client must refresh.
  assert.deepEqual(log.replay(2), { kind: "gap", oldestSeq: 8, latestSeq: 10 });
  // A first connection (cursor 0) is never a gap.
  assert.equal(log.replay(0).kind, "events");
  // Pruning everything makes the log empty again, not a gap.
  assert.equal(log.prune(0), 3);
  assert.equal(log.latestSeq(), 0);
  assert.deepEqual(log.replay(9), { kind: "events", events: [] });
});

test("maxRetained bounds disk growth on every append", () => {
  const { log } = newLog({ maxRetained: 2 });
  log.append("thread-1", "thread.updated", { n: 1 });
  log.append("thread-1", "thread.updated", { n: 2 });
  log.append("thread-1", "thread.updated", { n: 3 });
  assert.equal(log.oldestSeq(), 2);
  assert.equal(log.latestSeq(), 3);
});

test("live subscribers see each event once and a throwing subscriber breaks nobody", () => {
  const { log } = newLog();
  const seen: RealtimeEventRecord[] = [];
  const unsubscribe = log.subscribe((event) => {
    seen.push(event);
  });
  const broken = log.subscribe(() => {
    throw new Error("broken client");
  });
  const alsoSeen: number[] = [];
  log.subscribe((event) => alsoSeen.push(event.seq));

  const appended = log.append("thread-1", "permission.requested", {
    requestId: "request-1",
  });
  assert.deepEqual(seen, [appended]);
  assert.deepEqual(alsoSeen, [appended.seq]);

  unsubscribe();
  broken();
  log.append("thread-1", "permission.decided", { requestId: "request-1" });
  assert.equal(seen.length, 1, "an unsubscribed listener stops receiving");
  assert.equal(alsoSeen.length, 2, "the other subscribers keep working");
  assert.equal(log.latestSeq(), 2, "a throwing listener never loses the row");
});

test("clear drops rows and subscribers", () => {
  const { log } = newLog();
  const seen: number[] = [];
  log.subscribe((event) => seen.push(event.seq));
  log.append("thread-1", "thread.created", {});
  log.clear();
  assert.equal(log.latestSeq(), 0);
  log.append("thread-1", "thread.created", {});
  assert.deepEqual(seen, [1], "a cleared bus holds no subscribers");
});
