import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  ThreadDetail,
  TimelineItemRecord,
  WorkspaceDiff,
  WorkspaceFileContent,
  WorkspaceFileTree,
} from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import type { HarnessAdapter } from "@kuro/core";
import {
  deleteRequest,
  getJson,
  gitCommit,
  makeGitRepository,
  makeTempDir,
  patchJson,
  postJson,
  registerControlToken,
  removeDir,
  runGit,
  waitFor,
} from "./helpers.ts";

/**
 * The unified control plane over real HTTP (`control-plane.md` §6.1).
 *
 * Every test boots a REAL Daemon on an ephemeral loopback port with a
 * deterministic `FakeHarnessAdapter`, then drives it exclusively through its
 * published API — no route handler is imported directly, so a regression in
 * routing, validation, or error mapping really fails here.
 */

interface Harness {
  root: string;
  repo: string;
  daemon: KuroDaemon;
  url: string;
  controlToken: string;
  projectId: string;
  cleanup: () => Promise<void>;
}

async function startHarness(
  t: { after: (fn: () => Promise<void> | void) => void },
  options: { adapters?: readonly HarnessAdapter[] } = {},
): Promise<Harness> {
  const root = await makeTempDir("control-plane-http");
  const repo = await makeGitRepository(root, "business-repo");
  const daemon = await createDaemon({
    stateDbPath: path.join(root, "state", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    allowedOrigins: ["http://127.0.0.1:1420"],
    adapters: options.adapters ?? [new FakeHarnessAdapter()],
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
    controlToken: daemon.controlToken,
    projectId: project.body.project.id,
    cleanup: async () => {
      await daemon.stop().catch(() => undefined);
      await removeDir(root);
    },
  };
}

async function createThread(
  harness: Harness,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const response = await postJson<{ thread: { id: string } }>(
    `${harness.url}/api/threads`,
    {
      projectId: harness.projectId,
      title: "Thread",
      workspaceMode: "worktree",
      permissionMode: "workspace-write",
      ...overrides,
    },
  );
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.thread.id;
}

async function detail(harness: Harness, threadId: string): Promise<ThreadDetail> {
  const response = await getJson<ThreadDetail>(
    `${harness.url}/api/threads/${threadId}`,
  );
  assert.equal(response.status, 200);
  return response.body;
}

async function waitForThread(
  harness: Harness,
  threadId: string,
  predicate: (detail: ThreadDetail) => boolean,
  label: string,
): Promise<ThreadDetail> {
  return waitFor(
    async () => {
      const current = await detail(harness, threadId);
      return predicate(current) ? current : null;
    },
    { label, timeoutMs: 20_000, intervalMs: 20 },
  );
}

/** A raw HTTP/1.1 request, so forbidden headers can actually be sent. */
async function rawRequest(port: number, request: string): Promise<string> {
  const socket = createConnection({ host: "127.0.0.1", port });
  let response = "";
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.on("data", (chunk: Buffer) => {
        response += chunk.toString("utf8");
      });
      socket.on("end", () => resolve());
      socket.once("close", () => resolve());
      socket.write(request);
    });
  } finally {
    socket.destroy();
  }
  return response;
}

function itemKind(
  items: readonly TimelineItemRecord[],
  kind: TimelineItemRecord["kind"],
): TimelineItemRecord[] {
  return items.filter((item) => item.kind === kind);
}

test("health and harness discovery answer the published shape", async (t) => {
  const harness = await startHarness(t);

  const health = await getJson<{
    status: string;
    stateDbPath: string;
    latestSeq: number;
  }>(`${harness.url}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "ok");
  assert.equal(
    health.body.stateDbPath,
    path.join(harness.root, "state", "state.db"),
  );
  assert.equal(typeof health.body.latestSeq, "number");

  const harnesses = await getJson<{ harnesses: { id: string }[] }>(
    `${harness.url}/api/harnesses`,
  );
  assert.equal(harnesses.status, 200);
  assert.deepEqual(
    harnesses.body.harnesses.map((descriptor) => descriptor.id),
    ["claude", "codex", "opencode", "pi"],
  );
});

test("a non-loopback bind host is refused before any store or token exists", async () => {
  const root = await makeTempDir("control-plane-bind");
  try {
    await assert.rejects(
      () =>
        createDaemon({
          stateDbPath: path.join(root, "state", "state.db"),
          worktreesRoot: path.join(root, "worktrees"),
          host: "0.0.0.0",
          port: 0,
          harnessDiscovery: "none",
        }),
      /non-loopback/i,
    );
    // The failure happens BEFORE SQLite is opened: no store, no lock sidecar,
    // and no control-token file may be left behind.
    assert.equal(existsSync(path.join(root, "state", "state.db")), false);
    assert.equal(existsSync(path.join(root, "state", "state.db.kuro-lock")), false);
    assert.equal(existsSync(path.join(root, "state", "control.token")), false);
  } finally {
    await removeDir(root);
  }
});

test("a supervised Daemon keeps its token in memory and writes no control.token", async (t) => {
  const root = await makeTempDir("control-plane-ephemeral");
  const stateDbPath = path.join(root, "state", "state.db");
  const daemon = await createDaemon({
    stateDbPath,
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    harnessDiscovery: "none",
    controlToken: "supervisor-owned-token",
    publishControlToken: false,
  });
  t.after(async () => {
    await daemon.stop().catch(() => undefined);
    await removeDir(root);
  });
  const address = await daemon.start();
  registerControlToken(address.url, daemon.controlToken);

  assert.equal(daemon.publishesControlToken, false);
  assert.equal(
    existsSync(path.join(path.dirname(stateDbPath), "control.token")),
    false,
    "the supervisor already owns the token: nothing may be published",
  );

  // The in-memory token still authenticates the control plane.
  const projects = await getJson<{ projects: unknown[] }>(
    `${address.url}/api/projects`,
  );
  assert.equal(projects.status, 200);
  assert.deepEqual(projects.body.projects, []);

  const denied = await getJson<{ error: { code: string } }>(
    `${address.url}/api/projects`,
    { authorization: "Bearer not-the-token" },
  );
  assert.equal(denied.status, 401);
});

test("every /api route requires the control token while /health stays open", async (t) => {
  const harness = await startHarness(t);

  // Reads and writes alike are refused without the human control token.
  const projects = await getJson<{ error: { code: string } }>(
    `${harness.url}/api/projects`,
    { authorization: "" },
  );
  assert.equal(projects.status, 401);
  assert.equal(projects.body.error.code, "unauthorized");

  const threads = await postJson<{ error: { code: string } }>(
    `${harness.url}/api/threads`,
    {
      projectId: harness.projectId,
      workspaceMode: "worktree",
      permissionMode: "workspace-write",
    },
    { authorization: "" },
  );
  assert.equal(threads.status, 401);
  assert.equal(threads.body.error.code, "unauthorized");

  const wrong = await getJson<{ error: { code: string } }>(
    `${harness.url}/api/projects`,
    { authorization: "Bearer not-the-token" },
  );
  assert.equal(wrong.status, 401);

  // Liveness stays unauthenticated so a shell can probe a locked Daemon.
  const health = await getJson<{ status: string }>(`${harness.url}/health`, {
    authorization: "",
  });
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "ok");
});

test("Projects are created, listed, patched, and deleted; a duplicate or non-repo path is refused", async (t) => {
  const harness = await startHarness(t);

  // The same canonical path cannot register twice, even through an alias that
  // resolves deeper inside the same repository.
  const duplicate = await postJson<{ error: { code: string } }>(
    `${harness.url}/api/projects`,
    { name: "Alias", path: path.join(harness.repo, "src.ts") },
  );
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, "project_path_conflict");

  // A directory outside a Git work tree is refused before anything is stored.
  const plain = path.join(harness.root, "plain");
  await writeFile(path.join(harness.root, "plain-marker"), "x", "utf8");
  const notARepo = await postJson<{ error: { code: string } }>(
    `${harness.url}/api/projects`,
    { name: "Plain", path: plain },
  );
  assert.equal(notARepo.status, 400);
  assert.equal(notARepo.body.error.code, "project_not_repository");

  const listed = await getJson<{
    projects: { id: string; defaultHarness: string }[];
  }>(`${harness.url}/api/projects`);
  assert.equal(listed.body.projects.length, 1);
  assert.equal(listed.body.projects[0]?.id, harness.projectId);
  assert.equal(listed.body.projects[0]?.defaultHarness, "claude");

  const patched = await patchJson<{ project: { name: string; setupHook: string } }>(
    `${harness.url}/api/projects/${harness.projectId}`,
    { name: "Renamed", setupHook: "pnpm install" },
  );
  assert.equal(patched.status, 200);
  assert.equal(patched.body.project.name, "Renamed");
  assert.equal(patched.body.project.setupHook, "pnpm install");

  const removed = await deleteRequest(
    `${harness.url}/api/projects/${harness.projectId}`,
  );
  assert.equal(removed.status, 204);
  assert.equal(
    (await getJson<{ projects: unknown[] }>(`${harness.url}/api/projects`)).body
      .projects.length,
    0,
  );
});

test("a Thread streams assistant text and tool cards, and a queued follow-up runs after it", async (t) => {
  const adapter = new FakeHarnessAdapter({ delayMs: 20 });
  const harness = await startHarness(t, { adapters: [adapter] });
  const threadId = await createThread(harness, { title: "Streaming" });

  const first = await postJson<{ thread: { state: string } }>(
    `${harness.url}/api/threads/${threadId}/messages`,
    { message: "First request" },
  );
  assert.equal(first.status, 200);
  // `queue` never interrupts: the second message waits for the active turn.
  const second = await postJson<{ thread: { state: string } }>(
    `${harness.url}/api/threads/${threadId}/messages`,
    { message: "Second request", mode: "queue" },
  );
  assert.equal(second.status, 200);

  const settled = await waitForThread(
    harness,
    threadId,
    (current) =>
      itemKind(current.items, "assistant_text").length === 2 &&
      current.thread.state !== "running",
    "both queued turns to finish",
  );

  const users = itemKind(settled.items, "user_message");
  assert.deepEqual(
    users.map((item) => (item.payload as { text: string }).text),
    ["First request", "Second request"],
  );
  const texts = itemKind(settled.items, "assistant_text");
  assert.equal(
    texts.every((item) => (item.payload as { streaming: boolean }).streaming === false),
    true,
    "the streaming item is finalized",
  );
  assert.equal(
    texts.every((item) => (item.payload as { text: string }).text.length > 0),
    true,
  );
  const tools = itemKind(settled.items, "tool_call");
  assert.equal(tools.length >= 1, true, "tool calls become timeline cards");
  assert.equal(
    tools.every((item) => (item.payload as { status: string }).status === "done"),
    true,
  );
  // Token usage is accounted on the Thread.
  assert.equal(settled.thread.inputTokens > 0, true);
  assert.equal(settled.thread.outputTokens > 0, true);
});

test("interrupt aborts the active turn and leaves an interrupt note", async (t) => {
  const adapter = new FakeHarnessAdapter({ delayMs: 250 });
  const harness = await startHarness(t, { adapters: [adapter] });
  const threadId = await createThread(harness, { title: "Interruptible" });

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Run for a while",
  });
  await waitForThread(
    harness,
    threadId,
    (current) => current.thread.state === "running",
    "the turn to start",
  );

  const interrupted = await postJson<{ thread: { state: string } }>(
    `${harness.url}/api/threads/${threadId}/interrupt`,
    {},
  );
  assert.equal(interrupted.status, 200);

  const settled = await waitForThread(
    harness,
    threadId,
    (current) => current.thread.state === "idle",
    "the interrupted turn to settle",
  );
  const notes = itemKind(settled.items, "system_note");
  assert.equal(
    notes.some((item) => (item.payload as { message: string }).message === "Turn interrupted"),
    true,
  );
});

test("switching Harness clears the native session and hands the next turn off", async (t) => {
  const claude = new FakeHarnessAdapter({ id: "claude" });
  const codex = new FakeHarnessAdapter({ id: "codex" });
  const harness = await startHarness(t, { adapters: [claude, codex] });
  const threadId = await createThread(harness, { title: "Switchable" });

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "First turn on Claude",
  });
  const first = await waitForThread(
    harness,
    threadId,
    (current) =>
      current.thread.nativeSessionId !== null && current.thread.state !== "running",
    "the first turn to record a native session",
  );
  assert.equal(first.thread.nativeSessionId, "fake-claude-session-1");

  const switched = await patchJson<{
    thread: { harnessId: string; model: string; nativeSessionId: null };
  }>(
    `${harness.url}/api/threads/${threadId}/config`,
    { harnessId: "codex", model: "gpt-5" },
  );
  assert.equal(switched.status, 200);
  assert.equal(switched.body.thread.harnessId, "codex");
  assert.equal(switched.body.thread.model, "gpt-5");
  assert.equal(switched.body.thread.nativeSessionId, null);

  const afterSwitch = await detail(harness, threadId);
  assert.equal(
    itemKind(afterSwitch.items, "system_note").some((item) =>
      (item.payload as { message: string }).message.includes("Switched Harness"),
    ),
    true,
  );

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Continue on Codex",
  });
  await waitForThread(
    harness,
    threadId,
    (current) => current.thread.state !== "running" && codex.requests.length > 0,
    "the handed-off turn to run on Codex",
  );
  const handedOff = codex.requests[codex.requests.length - 1];
  assert.equal(handedOff?.continuity, undefined, "no native session is resumed");
  assert.match(handedOff?.contextPrompt ?? "", /# Handoff/);
  assert.match(handedOff?.contextPrompt ?? "", /Continue on Codex/);
});

test("a permission request pauses the run until a human decides", async (t) => {
  const outcomes: string[] = [];
  const adapter = new FakeHarnessAdapter({
    onRun: async (request) => {
      const gate = request.permissionGate;
      if (!gate) throw new Error("the Daemon must provide a permission gate");
      const outcome = await gate.authorize({
        kind: "network",
        action: "curl https://example.com/pricing",
        reason: "Read the public pricing page",
      });
      outcomes.push(outcome.decision);
    },
  });
  const harness = await startHarness(t, { adapters: [adapter] });
  const threadId = await createThread(harness, { title: "Approval" });

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Fetch the pricing page",
  });

  const pending = await waitFor(
    async () => {
      const response = await getJson<{ requests: { id: string; state: string }[] }>(
        `${harness.url}/api/permissions?threadId=${threadId}`,
      );
      return response.body.requests.find((request) => request.state === "pending") ?? null;
    },
    { label: "the permission request to be pending", timeoutMs: 20_000 },
  );

  // A pending request never changes the Thread's own state.
  const running = await detail(harness, threadId);
  assert.equal(running.thread.state, "running");

  const decided = await postJson<{ request: { state: string; decisionNote: string } }>(
    `${harness.url}/api/permissions/${pending.id}/decide`,
    { decision: "allow", note: "one-off web read" },
  );
  assert.equal(decided.status, 200);
  assert.equal(decided.body.request.state, "allowed");
  assert.equal(decided.body.request.decisionNote, "one-off web read");

  await waitForThread(
    harness,
    threadId,
    (current) =>
      current.thread.state !== "running" && outcomes.includes("allow"),
    "the run to resume after approval",
  );

  // A second decision is refused, and the timeline carries the approval card.
  const second = await postJson<{ error: { code: string } }>(
    `${harness.url}/api/permissions/${pending.id}/decide`,
    { decision: "deny" },
  );
  assert.equal(second.status, 404);
  assert.equal(second.body.error.code, "permission_request_not_pending");
  const settled = await detail(harness, threadId);
  const cards = itemKind(settled.items, "permission");
  assert.equal(cards.length, 1);
  assert.equal((cards[0]?.payload as { state: string }).state, "allowed");
});

test("a local Thread reverts one file and shows live diffs", async (t) => {
  const adapter = new FakeHarnessAdapter({
    onRun: async (request) => {
      await writeFile(path.join(request.projectPath, "notes.txt"), "generated\n", "utf8");
    },
  });
  const harness = await startHarness(t, { adapters: [adapter] });
  const threadId = await createThread(harness, {
    title: "Local workspace",
    workspaceMode: "local",
  });

  const created = await detail(harness, threadId);
  assert.equal(created.thread.workspaceMode, "local");
  assert.equal(created.thread.worktreePath, null);
  assert.equal(created.thread.branch, "main");

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Write a note",
  });
  await waitForThread(
    harness,
    threadId,
    (current) => current.thread.state !== "running",
    "the local turn to finish",
  );
  // A local Thread has no delivery boundary, so it never waits for acceptance.
  assert.equal((await detail(harness, threadId)).thread.state, "idle");

  const diff = await getJson<{ diff: WorkspaceDiff }>(
    `${harness.url}/api/threads/${threadId}/diff`,
  );
  assert.equal(diff.status, 200);
  assert.deepEqual(
    diff.body.diff.files.map((file) => file.path),
    ["notes.txt"],
  );
  assert.equal(diff.body.diff.files[0]?.status, "untracked");

  const reverted = await postJson<{ diff: WorkspaceDiff }>(
    `${harness.url}/api/threads/${threadId}/revert-file`,
    { path: "notes.txt" },
  );
  assert.equal(reverted.status, 200);
  assert.deepEqual(reverted.body.diff.files, []);
  await assert.rejects(readFile(path.join(harness.repo, "notes.txt")));
});

test("a worktree Turn captures a checkpoint that can be restored", async (t) => {
  const adapter = new FakeHarnessAdapter({
    onRun: async (request) => {
      await writeFile(
        path.join(request.projectPath, "feature.ts"),
        "export const feature = 1;\n",
        "utf8",
      );
    },
  });
  const harness = await startHarness(t, { adapters: [adapter] });
  const threadId = await createThread(harness, { title: "Checkpointed" });

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Add a feature",
  });
  const settled = await waitForThread(
    harness,
    threadId,
    (current) =>
      current.thread.state === "waiting" && current.checkpoints.length === 1,
    "the turn to capture a checkpoint",
  );
  assert.equal(settled.thread.waitingReason, "acceptance");
  assert.equal(settled.checkpoints[0]?.filesChanged, 1);
  assert.equal(itemKind(settled.items, "checkpoint").length, 1);

  const worktreePath = settled.thread.worktreePath;
  assert.ok(worktreePath !== null);
  await writeFile(path.join(worktreePath, "feature.ts"), "broken\n", "utf8");

  const checkpointId = settled.checkpoints[0]?.id ?? "";
  const restored = await postJson<{
    checkpoint: { id: string };
    diff: WorkspaceDiff;
  }>(
    `${harness.url}/api/threads/${threadId}/checkpoints/${checkpointId}/restore`,
    {},
  );
  assert.equal(restored.status, 200);
  assert.equal(restored.body.checkpoint.id, checkpointId);
  assert.equal(
    await readFile(path.join(worktreePath, "feature.ts"), "utf8"),
    "export const feature = 1;\n",
  );
  // The checkpoint is the restored state, so its own file is still the change
  // the Thread carries relative to the Project baseline.
  assert.deepEqual(
    restored.body.diff.files.map((file) => file.path),
    ["feature.ts"],
  );
});

test("accepting a worktree Thread merges it, and requires the control token", async (t) => {
  const adapter = new FakeHarnessAdapter({
    onRun: async (request) => {
      await writeFile(
        path.join(request.projectPath, "delivered.txt"),
        "delivered\n",
        "utf8",
      );
    },
  });
  const harness = await startHarness(t, { adapters: [adapter] });
  const threadId = await createThread(harness, { title: "Deliverable" });

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Deliver a file",
  });
  await waitForThread(
    harness,
    threadId,
    (current) => current.thread.state === "waiting",
    "the turn to await acceptance",
  );

  // An explicit empty header opts this request out of the harness's automatic
  // control token: delivery must fail without human authority.
  const unauthorized = await postJson<{ error: { code: string } }>(
    `${harness.url}/api/threads/${threadId}/accept`,
    { strategy: "merge" },
    { authorization: "" },
  );
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.body.error.code, "unauthorized");

  const accepted = await postJson<{ thread: { state: string; worktreePath: null } }>(
    `${harness.url}/api/threads/${threadId}/accept`,
    { strategy: "merge" },
    { authorization: `Bearer ${harness.controlToken}` },
  );
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.thread.state, "idle");
  assert.equal(accepted.body.thread.worktreePath, null);
  assert.equal(
    await readFile(path.join(harness.repo, "delivered.txt"), "utf8"),
    "delivered\n",
    "the merge reached the Project checkout",
  );
  assert.match(
    await runGit(harness.repo, ["log", "-1", "--pretty=%s"]),
    /accept kuro\/thread-/,
  );
});

test("keep_branch delivers the branch instead of merging it", async (t) => {
  const adapter = new FakeHarnessAdapter({
    onRun: async (request) => {
      await writeFile(path.join(request.projectPath, "branch-only.txt"), "kept\n", "utf8");
    },
  });
  const harness = await startHarness(t, { adapters: [adapter] });
  const threadId = await createThread(harness, { title: "Keep branch" });

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Prepare a branch",
  });
  await waitForThread(
    harness,
    threadId,
    (current) => current.thread.state === "waiting",
    "the turn to await acceptance",
  );

  const accepted = await postJson<{ thread: { branch: null; state: string } }>(
    `${harness.url}/api/threads/${threadId}/accept`,
    { strategy: "keep_branch" },
    { authorization: `Bearer ${harness.controlToken}` },
  );
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.thread.state, "idle");
  const branches = await runGit(harness.repo, ["branch", "--list"]);
  assert.match(branches, new RegExp(`kuro/thread-${threadId}`));
  await assert.rejects(readFile(path.join(harness.repo, "branch-only.txt")));
});

test("the control surface reads its own Thread, isolates search, and fences on delegate", async (t) => {
  const adapter = new FakeHarnessAdapter({
    eventsFor: (request) =>
      request.subtaskId === null
        ? undefined
        : [
            {
              type: "output",
              text: 'Sub-task finished.\n```json\n{"summary":"subtask summary","artifacts":[],"decisions":[],"rejected":[]}\n```\n',
            },
            { type: "completed", summary: "subtask summary" },
          ],
  });
  const harness = await startHarness(t, { adapters: [adapter] });
  const threadId = await createThread(harness, { title: "Delegating thread" });
  const otherProject = await makeGitRepository(harness.root, "other-repo");
  const otherProjectResponse = await postJson<{ project: { id: string } }>(
    `${harness.url}/api/projects`,
    { name: "Other", path: otherProject },
  );
  const otherThreadId = await createThread(harness, {
    title: "Unrelated thread",
    projectId: otherProjectResponse.body.project.id,
  });

  await postJson(`${harness.url}/api/threads/${otherThreadId}/messages`, {
    message: "secret-pineapple content lives only here",
  });
  await waitForThread(
    harness,
    otherThreadId,
    (current) => current.thread.state !== "running",
    "the other Project's turn to finish",
  );

  const session = harness.daemon.auth.mint({
    threadId,
    projectId: harness.projectId,
    runId: "run-control",
    allowedTools: ["read_context", "search_threads", "delegate", "ask_human"],
  });
  const authHeader = { authorization: `Bearer ${session.token}` };

  // read_context: this Thread, by id.
  const readThread = await postJson<{ content: string; kind: string }>(
    `${harness.url}/control/read-context`,
    { target: `thread:${threadId}` },
    authHeader,
  );
  assert.equal(readThread.status, 200);
  assert.equal(readThread.body.kind, "thread");
  assert.match(readThread.body.content, /# Thread: Delegating thread/);

  // read_context: a file from the Thread's checkout, and a refused escape.
  const worktreePath = (await detail(harness, threadId)).thread.worktreePath;
  assert.ok(worktreePath !== null);
  await writeFile(path.join(worktreePath, "README.md"), "# Thread readme\n", "utf8");
  const readFileResult = await postJson<{ content: string; truncated: boolean }>(
    `${harness.url}/control/read-context`,
    { target: "README.md" },
    authHeader,
  );
  assert.equal(readFileResult.status, 200);
  assert.match(readFileResult.body.content, /Thread readme/);
  assert.equal(readFileResult.body.truncated, false);

  const escape = await postJson<{ error: { code: string } }>(
    `${harness.url}/control/read-context`,
    { target: "../../etc/passwd" },
    authHeader,
  );
  assert.equal(escape.status, 403);
  assert.equal(escape.body.error.code, "control_scope_violation");
  const gitDir = await postJson<{ error: { code: string } }>(
    `${harness.url}/control/read-context`,
    { target: ".git/config" },
    authHeader,
  );
  assert.equal(gitDir.status, 403);
  const missing = await postJson<{ error: { code: string } }>(
    `${harness.url}/control/read-context`,
    { target: "nope.txt" },
    authHeader,
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "context_target_not_found");

  // search_threads is Project-isolated.
  const ownSearch = await postJson<{ hits: { threadId: string }[] }>(
    `${harness.url}/control/search-threads`,
    { query: "Delegating" },
    authHeader,
  );
  assert.equal(ownSearch.status, 200);
  assert.deepEqual(
    ownSearch.body.hits.map((hit) => hit.threadId),
    [threadId],
  );
  const crossProject = await postJson<{ hits: unknown[] }>(
    `${harness.url}/control/search-threads`,
    { query: "secret-pineapple" },
    authHeader,
  );
  assert.deepEqual(crossProject.body.hits, []);

  // delegate: immediate dispatch, parallel sub-worktrees, then a fenced session.
  const delegated = await postJson<{
    batchId: string;
    subtaskIds: string[];
    status: string;
  }>(
    `${harness.url}/control/delegate`,
    {
      idempotencyKey: "batch-key",
      tasks: [
        { agentLabel: "Researcher", objective: "Investigate A" },
        { agentLabel: "Implementer", objective: "Implement B" },
      ],
    },
    authHeader,
  );
  assert.equal(delegated.status, 200);
  assert.equal(delegated.body.status, "dispatched");
  assert.equal(delegated.body.subtaskIds.length, 2);

  const fenced = await postJson<{ error: { code: string } }>(
    `${harness.url}/control/search-threads`,
    { query: "anything" },
    authHeader,
  );
  assert.equal(fenced.status, 409);
  assert.equal(fenced.body.error.code, "session_fenced");

  // A NEW session replaying the same idempotency key never dispatches twice.
  const replaySession = harness.daemon.auth.mint({
    threadId,
    projectId: harness.projectId,
    runId: "run-replay",
    allowedTools: ["delegate"],
  });
  const replay = await postJson<{ batchId: string; subtaskIds: string[] }>(
    `${harness.url}/control/delegate`,
    {
      idempotencyKey: "batch-key",
      tasks: [{ agentLabel: "Researcher", objective: "Investigate A" }],
    },
    { authorization: `Bearer ${replaySession.token}` },
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.body.batchId, delegated.body.batchId);
  assert.deepEqual(
    [...replay.body.subtaskIds].sort(),
    [...delegated.body.subtaskIds].sort(),
  );

  const completed = await waitForThread(
    harness,
    threadId,
    (current) =>
      current.subtasks.length === 2 &&
      current.subtasks.every((subtask) => subtask.state === "done"),
    "both sub-tasks to finish",
  );
  assert.equal(
    completed.subtasks.every((subtask) => subtask.outcome?.summary === "subtask summary"),
    true,
  );

  // Each writable sub-task really ran in its own checkout.
  const subtaskPaths = adapter.requests
    .filter((request) => request.subtaskId !== null)
    .map((request) => request.projectPath);
  assert.equal(subtaskPaths.length >= 2, true);
  assert.equal(new Set(subtaskPaths).size, subtaskPaths.length);

  // The batch wakes the Thread with a follow-up turn.
  const woken = await waitForThread(
    harness,
    threadId,
    (current) =>
      itemKind(current.items, "system_note").some((item) =>
        (item.payload as { message: string }).message.includes("finished"),
      ),
    "the batch summary to reach the timeline",
  );
  assert.equal(woken.subtasks.length, 2);
});

test("ask_human pauses the Thread on the Agent's own question", async (t) => {
  const harness = await startHarness(t);
  const threadId = await createThread(harness, { title: "Asking" });
  const session = harness.daemon.auth.mint({
    threadId,
    projectId: harness.projectId,
    runId: "run-ask",
    allowedTools: ["ask_human"],
  });

  const asked = await postJson<{ status: string }>(
    `${harness.url}/control/ask-human`,
    { question: "Which database should the migration target?" },
    { authorization: `Bearer ${session.token}` },
  );
  assert.equal(asked.status, 200);
  assert.equal(asked.body.status, "waiting_for_human");

  const waiting = await detail(harness, threadId);
  assert.equal(waiting.thread.state, "waiting");
  assert.equal(waiting.thread.waitingReason, "input");
  assert.equal(
    waiting.thread.waitingPrompt,
    "Which database should the migration target?",
  );
  assert.equal(
    itemKind(waiting.items, "assistant_text").some((item) =>
      (item.payload as { text: string }).text.includes("Which database"),
    ),
    true,
  );

  const fenced = await postJson<{ error: { code: string } }>(
    `${harness.url}/control/ask-human`,
    { question: "Again?" },
    { authorization: `Bearer ${session.token}` },
  );
  assert.equal(fenced.status, 409);
  assert.equal(fenced.body.error.code, "session_fenced");
});

test("the MCP endpoint serves only the granted tools for its own Thread", async (t) => {
  const harness = await startHarness(t);
  const threadId = await createThread(harness, { title: "MCP thread" });
  const otherThreadId = await createThread(harness, { title: "Other MCP thread" });
  const session = harness.daemon.auth.mint({
    threadId,
    projectId: harness.projectId,
    runId: "run-mcp",
    allowedTools: ["read_context"],
  });

  const client = new Client({ name: "kuro-test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${harness.url}/mcp/control/${threadId}`),
    { requestInit: { headers: { authorization: `Bearer ${session.token}` } } },
  );
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name),
      ["read_context"],
      "an ungranted tool is not even discoverable",
    );
    const result = (await client.callTool({
      name: "read_context",
      arguments: { target: `thread:${threadId}` },
    })) as { content?: { type: string; text?: string }[] };
    const text = (result.content ?? [])
      .map((entry) => entry.text ?? "")
      .join("");
    assert.match(text, /# Thread: MCP thread/);
  } finally {
    await client.close();
  }

  // A session is scoped to ONE Thread.
  const foreign = await fetch(
    `${harness.url}/mcp/control/${otherThreadId}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    },
  );
  assert.equal(foreign.status, 403);
  // And an unknown token is refused, not silently scoped.
  const anonymous = await fetch(`${harness.url}/mcp/control/${threadId}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(anonymous.status, 401);
});

test("non-loopback Host and untrusted Origin headers are refused", async (t) => {
  const harness = await startHarness(t);
  const port = Number.parseInt(new URL(harness.url).port, 10);

  const badHost = await rawRequest(
    port,
    "GET /health HTTP/1.1\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n",
  );
  assert.match(badHost, /^HTTP\/1\.1 403/);
  assert.match(badHost, /forbidden_host/);

  const badOrigin = await rawRequest(
    port,
    `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://evil.example.com\r\nConnection: close\r\n\r\n`,
  );
  assert.match(badOrigin, /^HTTP\/1\.1 403/);
  assert.match(badOrigin, /forbidden_origin/);

  const trusted = await rawRequest(
    port,
    `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:1420\r\nConnection: close\r\n\r\n`,
  );
  assert.match(trusted, /^HTTP\/1\.1 200/);
  assert.match(trusted, /access-control-allow-origin: http:\/\/127\.0\.0\.1:1420/i);
});

test("deleting a Thread removes its timeline and releases its worktree", async (t) => {
  const harness = await startHarness(t);
  const threadId = await createThread(harness, { title: "Disposable" });
  const created = await detail(harness, threadId);
  const worktreePath = created.thread.worktreePath;
  assert.ok(worktreePath !== null);

  const removed = await deleteRequest(`${harness.url}/api/threads/${threadId}`);
  assert.equal(removed.status, 204);
  const gone = await getJson<{ error: { code: string } }>(
    `${harness.url}/api/threads/${threadId}`,
  );
  assert.equal(gone.status, 404);
  assert.equal(gone.body.error.code, "thread_not_found");
  assert.equal(
    await readFile(path.join(worktreePath, "README.md"), "utf8").then(
      () => true,
      () => false,
    ),
    false,
    "the worktree directory is gone",
  );
});

test("a Project reports its branches and a Thread can start from one", async (t) => {
  const harness = await startHarness(t);

  const listed = await getJson<{ current: string; branches: string[] }>(
    `${harness.url}/api/projects/${harness.projectId}/branches`,
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.body.current, "main");
  assert.deepEqual(listed.body.branches, ["main"]);

  // A branch whose commit main does not have, so the base is observable.
  await runGit(harness.repo, ["checkout", "-b", "feature/pricing"]);
  await writeFile(
    path.join(harness.repo, "pricing.ts"),
    "export const price = 99;\n",
    "utf8",
  );
  await runGit(harness.repo, ["add", "--all"]);
  await gitCommit(harness.repo, "feat: pricing");
  const featureCommit = await runGit(harness.repo, ["rev-parse", "HEAD"]);
  await runGit(harness.repo, ["checkout", "main"]);

  const after = await getJson<{ current: string; branches: string[] }>(
    `${harness.url}/api/projects/${harness.projectId}/branches`,
  );
  assert.equal(after.body.current, "main");
  assert.deepEqual(after.body.branches, ["main", "feature/pricing"]);

  const threadId = await createThread(harness, {
    title: "From a feature branch",
    baseBranch: "feature/pricing",
  });
  const created = await detail(harness, threadId);
  assert.equal(created.thread.baseCommit, featureCommit);
  assert.ok(created.thread.worktreePath !== null);
  assert.equal(
    await readFile(path.join(created.thread.worktreePath, "pricing.ts"), "utf8"),
    "export const price = 99;\n",
    "the checkout starts from the requested branch",
  );

  // A branch that does not exist, and a Git-flag value, both fail before any
  // checkout is created.
  const unknown = await postJson<{ error: { code: string } }>(
    `${harness.url}/api/threads`,
    { projectId: harness.projectId, baseBranch: "nope/missing" },
  );
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.code, "invalid_branch");

  const flagged = await postJson<{ error: { code: string } }>(
    `${harness.url}/api/threads`,
    { projectId: harness.projectId, baseBranch: "-force" },
  );
  assert.equal(flagged.status, 400);
  assert.equal(flagged.body.error.code, "validation_error");
});

test("the first message titles a placeholder Thread only once", async (t) => {
  const harness = await startHarness(t);

  const threadId = await createThread(harness, { title: "Thread" });
  const sent = await postJson<{ thread: { title: string } }>(
    `${harness.url}/api/threads/${threadId}/messages`,
    { message: "  Refactor   the billing engine\nand add tests  " },
  );
  assert.equal(sent.status, 200);
  assert.equal(sent.body.thread.title, "Refactor the billing engine");

  // A later message never renames the Thread.
  const second = await postJson<{ thread: { title: string } }>(
    `${harness.url}/api/threads/${threadId}/messages`,
    { message: "Also rename everything" },
  );
  assert.equal(second.body.thread.title, "Refactor the billing engine");

  // A title the human chose is never overwritten.
  const named = await createThread(harness, { title: "Chosen name" });
  const namedSend = await postJson<{ thread: { title: string } }>(
    `${harness.url}/api/threads/${named}/messages`,
    { message: "This must not become the title" },
  );
  assert.equal(namedSend.body.thread.title, "Chosen name");

  // A long first line is truncated to a single readable line.
  const longThread = await createThread(harness, { title: "Untitled thread" });
  const longMessage = "x".repeat(120);
  const longSend = await postJson<{ thread: { title: string } }>(
    `${harness.url}/api/threads/${longThread}/messages`,
    { message: longMessage },
  );
  assert.equal(longSend.body.thread.title.length, 72);
  assert.equal(longSend.body.thread.title.endsWith("\u2026"), true);

  await waitForThread(
    harness,
    threadId,
    (current) => current.thread.state !== "running",
    "the auto-titled turn to settle",
  );
});

test("the HTTP inspector browses and reads one Thread checkout", async (t) => {
  const harness = await startHarness(t);
  const threadId = await createThread(harness, { title: "Browsable" });
  const created = await detail(harness, threadId);
  assert.ok(created.thread.worktreePath !== null);
  await writeFile(
    path.join(created.thread.worktreePath, "node_modules-marker.txt"),
    "kept\n",
    "utf8",
  );

  const tree = await getJson<{ tree: WorkspaceFileTree }>(
    `${harness.url}/api/threads/${threadId}/files`,
  );
  assert.equal(tree.status, 200);
  assert.equal(tree.body.tree.truncated, false);
  const paths = tree.body.tree.entries.map((entry) => entry.path);
  assert.equal(paths.includes("README.md"), true);
  assert.equal(paths.includes("src.ts"), true);
  assert.equal(paths.includes("node_modules-marker.txt"), true);
  assert.equal(
    paths.some((entry) => entry === ".git" || entry.startsWith(".git/")),
    false,
    "Git state is never browsable",
  );

  const read = await getJson<{ file: WorkspaceFileContent }>(
    `${harness.url}/api/threads/${threadId}/file?path=${encodeURIComponent("README.md")}`,
  );
  assert.equal(read.status, 200);
  assert.equal(read.body.file.path, "README.md");
  assert.equal(read.body.file.content, "# Business repo\n");
  assert.equal(read.body.file.binary, false);

  const missingQuery = await getJson<{ error: { code: string } }>(
    `${harness.url}/api/threads/${threadId}/file`,
  );
  assert.equal(missingQuery.status, 400);
  assert.equal(missingQuery.body.error.code, "validation_error");

  const escape = await getJson<{ error: { code: string } }>(
    `${harness.url}/api/threads/${threadId}/file?path=${encodeURIComponent("../secret")}`,
  );
  assert.equal(escape.status, 400);
  assert.equal(escape.body.error.code, "invalid_workspace_path");

  const gitConfig = await getJson<{ error: { code: string } }>(
    `${harness.url}/api/threads/${threadId}/file?path=${encodeURIComponent(".git/config")}`,
  );
  assert.equal(gitConfig.status, 400);
  assert.equal(gitConfig.body.error.code, "invalid_workspace_path");

  const missingFile = await getJson<{ error: { code: string } }>(
    `${harness.url}/api/threads/${threadId}/file?path=${encodeURIComponent("nope.txt")}`,
  );
  assert.equal(missingFile.status, 404);
  assert.equal(missingFile.body.error.code, "workspace_file_not_found");

  const unknownThread = await getJson<{ error: { code: string } }>(
    `${harness.url}/api/threads/thread-that-does-not-exist/files`,
  );
  assert.equal(unknownThread.status, 404);
  assert.equal(unknownThread.body.error.code, "thread_not_found");
});
