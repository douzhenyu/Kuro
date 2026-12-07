import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import type { WsClientFrame, WsServerFrame } from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  registerControlToken,
  removeDir,
  waitFor,
} from "./helpers.ts";

/**
 * The single realtime gateway (`control-plane.md` §6.2).
 *
 * Every test uses a real `ws` client against a real Daemon listener, so the
 * handshake, the cursor replay, and the PTY frame multiplexing are all exercised
 * over an actual socket instead of a mocked one.
 */

type FrameType = WsServerFrame["type"];
type FrameOf<T extends FrameType> = Extract<WsServerFrame, { type: T }>;

/** Buffers server frames so no assertion can race an arriving message. */
class FrameBuffer {
  readonly received: WsServerFrame[] = [];
  private readonly consumed = new Map<string, number>();

  constructor(ws: WebSocket) {
    ws.on("message", (data: unknown) => {
      this.received.push(JSON.parse(String(data)) as WsServerFrame);
    });
  }

  async take<T extends FrameType>(
    type: T,
    label: string,
    predicate: (frame: FrameOf<T>) => boolean = () => true,
    timeoutMs = 15_000,
  ): Promise<FrameOf<T>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const matches = this.received.filter(
        (frame): frame is FrameOf<T> => frame.type === type,
      );
      const used = this.consumed.get(type) ?? 0;
      const next = matches.slice(used).find(predicate);
      if (next !== undefined) {
        this.consumed.set(type, used + matches.slice(used).indexOf(next) + 1);
        return next;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(
      `Timed out waiting for ${label}; received: ${this.received
        .map((frame) => frame.type)
        .join(", ")}`,
    );
  }

  types(): string[] {
    return this.received.map((frame) => frame.type);
  }
}

function openSocket(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ socket: WebSocket; frames: FrameBuffer }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    // Attach the frame buffer BEFORE `"open"` fires so the server's immediate
    // `hello` frame can never arrive before the listener is registered.
    const frames = new FrameBuffer(socket);
    socket.once("open", () => resolve({ socket, frames }));
    socket.once("unexpected-response", (_request, response) => {
      reject(new Error(`HTTP ${response.statusCode}`));
    });
    socket.once("error", (error) => reject(error));
  });
}

function send(socket: WebSocket, frame: WsClientFrame): void {
  socket.send(JSON.stringify(frame));
}

function closed(socket: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    socket.once("close", () => resolve());
  });
}

interface Harness {
  root: string;
  repo: string;
  daemon: KuroDaemon;
  url: string;
  port: number;
  wsUrl: string;
  projectId: string;
}

async function startHarness(
  t: {
    after: (fn: () => Promise<void> | void) => void;
  },
  options: { replayBacklogLimit?: number } = {},
): Promise<Harness> {
  const root = await makeTempDir("control-plane-ws");
  const repo = await makeGitRepository(root, "business-repo");
  const daemon = await createDaemon({
    stateDbPath: path.join(root, "state", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    allowedOrigins: ["http://127.0.0.1:1420"],
    adapters: [new FakeHarnessAdapter()],
    ...(options.replayBacklogLimit !== undefined
      ? { replayBacklogLimit: options.replayBacklogLimit }
      : {}),
  });
  const address = await daemon.start();
  registerControlToken(address.url, daemon.controlToken);
  t.after(async () => {
    await daemon.stop().catch(() => undefined);
    await removeDir(root);
  });

  const project = await postJson<{ project: { id: string } }>(
    `${address.url}/api/projects`,
    { name: "Business Repo", path: repo },
  );
  assert.equal(project.status, 201);

  return {
    root,
    repo,
    daemon,
    url: address.url,
    port: address.port,
    wsUrl: `ws://127.0.0.1:${address.port}/ws`,
    projectId: project.body.project.id,
  };
}

async function createThread(harness: Harness, title: string): Promise<string> {
  const response = await postJson<{ thread: { id: string } }>(
    `${harness.url}/api/threads`,
    {
      projectId: harness.projectId,
      title,
      workspaceMode: "worktree",
      permissionMode: "workspace-write",
    },
  );
  assert.equal(response.status, 201);
  return response.body.thread.id;
}

test("/ws refuses a missing or wrong control token and a foreign origin", async (t) => {
  const harness = await startHarness(t);

  await assert.rejects(openSocket(harness.wsUrl), /HTTP 401/);
  await assert.rejects(openSocket(`${harness.wsUrl}?token=not-the-token`), /HTTP 401/);
  await assert.rejects(
    openSocket(`${harness.wsUrl}?token=${harness.daemon.controlToken}`, {
      origin: "http://evil.example.com",
    }),
    /HTTP 403/,
  );
  // An untrusted browser origin is refused even with the right token.
  await assert.rejects(
    openSocket(`ws://127.0.0.1:${harness.port}/not-the-ws-path?token=${harness.daemon.controlToken}`),
    /HTTP 404/,
  );

  // The token may also arrive as a bearer header.
  const { socket } = await openSocket(harness.wsUrl, {
    authorization: `Bearer ${harness.daemon.controlToken}`,
  });
  socket.close();
  await closed(socket);
});

test("/ws greets, streams live events, and answers ping", async (t) => {
  const harness = await startHarness(t);
  const { socket, frames } = await openSocket(`${harness.wsUrl}?token=${harness.daemon.controlToken}`);
  t.after(() => {
    socket.close();
  });

  const hello = await frames.take("hello", "the hello frame");
  assert.equal(typeof hello.latestSeq, "number");
  send(socket, { type: "subscribe", afterSeq: hello.latestSeq });

  send(socket, { type: "ping", ts: 1234 });
  const pong = await frames.take("pong", "the pong frame");
  assert.equal(pong.ts, 1234);

  const threadId = await createThread(harness, "Live thread");
  const created = await frames.take(
    "event",
    "the thread.created event",
    (frame) => frame.eventType === "thread.created",
  );
  assert.equal(created.threadId, threadId);
  assert.equal(
    (created.payload as { thread: { id: string } }).thread.id,
    threadId,
  );

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Stream something",
  });

  const added = await frames.take(
    "event",
    "the timeline.item_added event",
    (frame) => frame.eventType === "timeline.item_added",
  );
  assert.equal(added.threadId, threadId);
  const delta = await frames.take(
    "event",
    "the timeline.item_delta event",
    (frame) => frame.eventType === "timeline.item_delta",
  );
  assert.equal(typeof (delta.payload as { delta: string }).delta, "string");
  const updated = await frames.take(
    "event",
    "the assistant_text timeline.item_updated event",
    (frame) =>
      frame.eventType === "timeline.item_updated" &&
      frame.payload.kind === "assistant_text",
  );
  assert.equal(
    (updated.payload as { payload: { streaming: boolean } }).payload.streaming,
    false,
  );

  // Every event carries a strictly increasing cursor.
  const seqs = frames.received
    .filter((frame) => frame.type === "event")
    .map((frame) => frame.seq);
  for (let index = 1; index < seqs.length; index += 1) {
    assert.equal((seqs[index] as number) > (seqs[index - 1] as number), true);
  }
});

test("reconnecting with afterSeq replays only what the client missed", async (t) => {
  const harness = await startHarness(t);
  const { socket: first, frames: firstFrames } = await openSocket(`${harness.wsUrl}?token=${harness.daemon.controlToken}`);
  const hello = await firstFrames.take("hello", "the hello frame");
  send(first, { type: "subscribe", afterSeq: hello.latestSeq });

  await createThread(harness, "Before disconnect");
  await waitFor(
    async () => (firstFrames.received.some((frame) => frame.type === "event") ? true : null),
    { label: "the first event to arrive" },
  );
  const cursor = firstFrames.received
    .filter((frame) => frame.type === "event")
    .map((frame) => frame.seq)
    .pop();
  assert.equal(typeof cursor, "number");
  first.close();
  await closed(first);

  // Something happens while the client is away.
  const missedThreadId = await createThread(harness, "While disconnected");

  const { socket: second, frames: secondFrames } = await openSocket(`${harness.wsUrl}?token=${harness.daemon.controlToken}`);
  t.after(() => {
    second.close();
  });
  await secondFrames.take("hello", "the second hello frame");
  send(second, { type: "subscribe", afterSeq: cursor });

  const replayed = await secondFrames.take(
    "event",
    "the replayed thread.created event",
    (frame) => frame.threadId === missedThreadId,
  );
  assert.equal((replayed.seq as number) > (cursor as number), true);
  assert.equal(
    secondFrames.received.filter((frame) => frame.type === "event").every(
      (frame) => frame.type !== "event" || frame.seq > (cursor as number),
    ),
    true,
    "no event is replayed twice",
  );
  assert.equal(
    secondFrames.received
      .filter((frame) => frame.type === "event")
      .some(
        (frame) =>
          frame.type === "event" &&
          frame.threadId === missedThreadId &&
          frame.eventType === "thread.created",
      ),
    true,
  );
});

test("a backlog larger than one 500-row page is replayed with zero dropped events", async (t) => {
  const harness = await startHarness(t);
  const start = harness.daemon.eventLog.latestSeq();
  const count = 750;
  for (let index = 0; index < count; index += 1) {
    harness.daemon.eventLog.append(null, "thread.updated", { marker: index });
  }

  const { socket, frames } = await openSocket(
    `${harness.wsUrl}?token=${harness.daemon.controlToken}`,
  );
  t.after(() => {
    socket.close();
  });
  await frames.take("hello", "the hello frame");
  send(socket, { type: "subscribe", afterSeq: start });

  await waitFor(
    async () =>
      frames.received.filter((frame) => frame.type === "event").length >= count
        ? true
        : null,
    { label: `all ${count} replayed events`, timeoutMs: 30_000 },
  );

  const seqs = frames.received
    .filter((frame) => frame.type === "event")
    .map((frame) => frame.seq as number);
  assert.equal(seqs.length, count, "every missed event must arrive");
  assert.equal(seqs[0], start + 1);
  assert.equal(seqs.at(-1), start + count);
  for (let index = 0; index < seqs.length; index += 1) {
    assert.equal(seqs[index], start + index + 1, "the replay is gapless and ordered");
  }
  // A complete replay needs no explicit gap: the client state is whole.
  assert.equal(
    frames.received.some((frame) => frame.type === "replay_gap"),
    false,
  );
});

test("a backlog beyond the configured replay cap answers replay_gap instead of truncating silently", async (t) => {
  const harness = await startHarness(t, { replayBacklogLimit: 100 });
  const start = harness.daemon.eventLog.latestSeq();
  for (let index = 0; index < 250; index += 1) {
    harness.daemon.eventLog.append(null, "thread.updated", { marker: index });
  }
  const latest = harness.daemon.eventLog.latestSeq();

  const { socket, frames } = await openSocket(
    `${harness.wsUrl}?token=${harness.daemon.controlToken}`,
  );
  t.after(() => {
    socket.close();
  });
  await frames.take("hello", "the hello frame");
  send(socket, { type: "subscribe", afterSeq: start });

  const gap = await frames.take("replay_gap", "the replay_gap frame");
  assert.equal(gap.oldestSeq, start + 1);
  assert.equal(gap.latestSeq, latest);
});

test("a cursor older than the pruned window answers replay_gap", async (t) => {
  const harness = await startHarness(t);
  await createThread(harness, "One");
  await createThread(harness, "Two");
  await createThread(harness, "Three");
  const latestSeq = harness.daemon.eventLog.latestSeq();
  assert.equal(latestSeq >= 3, true);

  // Keep only the newest row, then ask from a cursor before the retained window.
  harness.daemon.eventLog.prune(1);
  const oldestSeq = harness.daemon.eventLog.oldestSeq();
  assert.equal(oldestSeq, latestSeq);

  const { socket, frames } = await openSocket(`${harness.wsUrl}?token=${harness.daemon.controlToken}`);
  t.after(() => {
    socket.close();
  });
  await frames.take("hello", "the hello frame");
  send(socket, { type: "subscribe", afterSeq: 1 });

  const gap = await frames.take("replay_gap", "the replay_gap frame");
  assert.equal(gap.oldestSeq, oldestSeq);
  assert.equal(gap.latestSeq, latestSeq);

  // The live cursor still works after a gap: a new event is forwarded.
  const threadId = await createThread(harness, "After gap");
  const live = await frames.take(
    "event",
    "a live event after the gap",
    (frame) => frame.threadId === threadId,
  );
  assert.equal(live.seq > latestSeq, true);
});

test("an invalid client frame is refused without dropping the socket", async (t) => {
  const harness = await startHarness(t);
  const { socket, frames } = await openSocket(`${harness.wsUrl}?token=${harness.daemon.controlToken}`);
  t.after(() => {
    socket.close();
  });
  await frames.take("hello", "the hello frame");

  socket.send("not json at all");
  const error = await frames.take("error", "the invalid_frame error");
  assert.equal(error.code, "invalid_frame");

  socket.send(JSON.stringify({ type: "terminal.input" }));
  await frames.take("error", "the second invalid_frame error");

  // The socket is still usable.
  send(socket, { type: "ping", ts: 99 });
  assert.equal((await frames.take("pong", "the pong frame")).ts, 99);
});

test("the terminal frames open, stream, and close a PTY on the Thread checkout", async (t) => {
  const harness = await startHarness(t);
  const threadId = await createThread(harness, "Terminal thread");
  const details = await getJson<{
    thread: { worktreePath: string | null };
  }>(`${harness.url}/api/threads/${threadId}`);
  assert.equal(details.status, 200);

  const { socket, frames } = await openSocket(`${harness.wsUrl}?token=${harness.daemon.controlToken}`);
  t.after(() => {
    socket.close();
  });
  await frames.take("hello", "the hello frame");

  send(socket, {
    type: "terminal.open",
    terminalId: "terminal-1",
    threadId,
    cols: 100,
    rows: 30,
  });
  const opened = await frames.take("terminal.opened", "the terminal.opened frame");
  assert.equal(opened.terminalId, "terminal-1");
  assert.equal(opened.cwd, details.body.thread.worktreePath);
  assert.equal(opened.shell.length > 0, true);

  send(socket, {
    type: "terminal.input",
    terminalId: "terminal-1",
    data: "echo kuro-ws-ok\n",
  });

  let output = "";
  await waitFor(
    async () => {
      for (const frame of frames.received) {
        if (frame.type === "terminal.output") output += frame.data;
      }
      return output.includes("kuro-ws-ok") ? true : null;
    },
    { label: "the terminal to echo the marker", timeoutMs: 20_000 },
  );

  send(socket, { type: "terminal.close", terminalId: "terminal-1" });
  const exited = await frames.take("terminal.exited", "the terminal.exited frame");
  assert.equal(exited.terminalId, "terminal-1");
  assert.equal(exited.exitCode === null || typeof exited.exitCode === "number", true);
});

test("a socket that closes takes its terminals with it", async (t) => {
  const harness = await startHarness(t);
  const threadId = await createThread(harness, "Orphan terminal thread");
  const { socket, frames } = await openSocket(`${harness.wsUrl}?token=${harness.daemon.controlToken}`);
  await frames.take("hello", "the hello frame");
  send(socket, {
    type: "terminal.open",
    terminalId: "terminal-owned",
    threadId,
    cols: 90,
    rows: 20,
  });
  await frames.take("terminal.opened", "the terminal.opened frame");
  assert.equal(harness.daemon.terminals.list(threadId).length, 1);

  socket.close();
  await closed(socket);
  await waitFor(
    async () => (harness.daemon.terminals.list(threadId).length === 0 ? true : null),
    { label: "the terminal to be reclaimed with its socket", timeoutMs: 15_000 },
  );
});
