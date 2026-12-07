import assert from "node:assert/strict";
import test from "node:test";
import {
  REALTIME_EVENT_TYPES,
  wsClientFrameSchema,
  wsServerFrameSchema,
} from "@kuro/core";

test("the client frame union accepts subscribe, ping, and every PTY frame", () => {
  const frames = [
    { type: "subscribe" },
    { type: "subscribe", afterSeq: 0 },
    { type: "subscribe", afterSeq: 42 },
    { type: "ping", ts: 1_700_000_000_000 },
    { type: "terminal.open", terminalId: "t1", threadId: "th1", cols: 120, rows: 32 },
    { type: "terminal.input", terminalId: "t1", data: "ls\r" },
    { type: "terminal.resize", terminalId: "t1", cols: 80, rows: 24 },
    { type: "terminal.close", terminalId: "t1" },
  ];
  for (const frame of frames) {
    const parsed = wsClientFrameSchema.safeParse(frame);
    assert.equal(parsed.success, true, JSON.stringify(frame));
  }
});

test("the client frame union rejects negative cursors, zero-size terminals, and unknown types", () => {
  const invalid = [
    { type: "subscribe", afterSeq: -1 },
    { type: "subscribe", afterSeq: 1.5 },
    { type: "hello", latestSeq: 3 },
    { type: "terminal.open", terminalId: "t1", threadId: "th1", cols: 0, rows: 32 },
    { type: "terminal.open", terminalId: "t1", threadId: "th1", cols: 120, rows: -2 },
    { type: "terminal.open", terminalId: "t1", cols: 120, rows: 32 },
    { type: "terminal.resize", terminalId: "t1", cols: "80", rows: 24 },
    { type: "terminal.close" },
    { type: "nope" },
  ];
  for (const frame of invalid) {
    assert.equal(wsClientFrameSchema.safeParse(frame).success, false, JSON.stringify(frame));
  }
});

test("the server frame union accepts event, replay_gap, and terminal lifecycle frames", () => {
  const frames = [
    { type: "hello", latestSeq: 0 },
    {
      type: "event",
      seq: 7,
      threadId: "th1",
      eventType: "timeline.item_added",
      payload: { kind: "assistant_text" },
      createdAt: "2026-12-06T10:00:00.000Z",
    },
    {
      type: "event",
      seq: 8,
      threadId: null,
      eventType: "workspace.diff_changed",
      payload: {},
      createdAt: "2026-12-06T10:00:01.000Z",
    },
    { type: "replay_gap", oldestSeq: 3, latestSeq: 99 },
    { type: "pong", ts: 1_700_000_000_000 },
    { type: "error", code: "unauthorized", message: "Missing control token" },
    { type: "terminal.opened", terminalId: "t1", cwd: "/tmp/repo", shell: "/bin/zsh" },
    { type: "terminal.output", terminalId: "t1", data: "hi\r\n" },
    { type: "terminal.exited", terminalId: "t1", exitCode: 0 },
    { type: "terminal.exited", terminalId: "t1", exitCode: null },
  ];
  for (const frame of frames) {
    assert.equal(wsServerFrameSchema.safeParse(frame).success, true, JSON.stringify(frame));
  }
});

test("the server frame union rejects an unknown event type and a malformed replay_gap", () => {
  const invalid = [
    {
      type: "event",
      seq: 1,
      threadId: "th1",
      eventType: "thread.exploded",
      payload: {},
      createdAt: "2026-12-06T10:00:00.000Z",
    },
    { type: "event", seq: 1, threadId: "th1", payload: {}, createdAt: "2026-12-06T10:00:00.000Z" },
    { type: "replay_gap", oldestSeq: 5 },
    { type: "replay_gap", oldestSeq: 1.2, latestSeq: 9 },
    { type: "hello", latestSeq: -1 },
    { type: "terminal.exited", terminalId: "t1", exitCode: "0" },
    { type: "subscribe", afterSeq: 1 },
  ];
  for (const frame of invalid) {
    assert.equal(wsServerFrameSchema.safeParse(frame).success, false, JSON.stringify(frame));
  }
});

test("every realtime event type is accepted by the event frame", () => {
  for (const eventType of REALTIME_EVENT_TYPES) {
    const frame = {
      type: "event",
      seq: 0,
      threadId: "th1",
      eventType,
      payload: {},
      createdAt: "2026-12-06T10:00:00.000Z",
    };
    assert.equal(wsServerFrameSchema.safeParse(frame).success, true, eventType);
  }
  assert.equal(REALTIME_EVENT_TYPES.length, 11);
});
