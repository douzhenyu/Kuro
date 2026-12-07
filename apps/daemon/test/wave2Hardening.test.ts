import assert from "node:assert/strict";
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type {
  HarnessAdapter,
  ThreadDetail,
  WsServerFrame,
} from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { HarnessAdapterRegistry } from "../src/harness/registry.ts";
import { ControlSessionAuth } from "../src/kernel/auth.ts";
import { RuntimeStore } from "../src/kernel/db.ts";
import { EventLog } from "../src/kernel/eventLog.ts";
import { PermissionGateService } from "../src/runtime/permissionGate.ts";
import { runAgent } from "../src/runtime/runAgent.ts";
import { ThreadStore } from "../src/runtime/threadStore.ts";
import type { TurnRunner } from "../src/runtime/turnRunner.ts";
import { TerminalBridge } from "../src/transport/ws/terminalBridge.ts";
import { computeWorkspaceDiff } from "../src/workspace/diffService.ts";
import type { TerminalService } from "../src/workspace/terminalService.ts";
import {
  PrimaryCheckoutDirtyError,
  UnsafeSharedDirectoryError,
  WorktreeManager,
} from "../src/workspace/worktreeManager.ts";
import {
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
 * Wave 2 of the Codex audit fixes: checkout isolation, Git/symlink hardening,
 * Turn/Subtask concurrency, transactionality, and PTY ownership.
 *
 * Every test here fails on the pre-fix behaviour and drives the real seam (a
 * real Daemon over HTTP, a real repository, a real gate) instead of a mock.
 */

interface Harness {
  root: string;
  repo: string;
  daemon: KuroDaemon;
  url: string;
  projectId: string;
}

async function startHarness(
  t: { after: (fn: () => Promise<void> | void) => void },
  adapters: readonly HarnessAdapter[],
): Promise<Harness> {
  const root = await makeTempDir("wave2-hardening");
  const repo = await makeGitRepository(root, "business-repo");
  const daemon = await createDaemon({
    stateDbPath: path.join(root, "state", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    adapters,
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
    projectId: project.body.project.id,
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
      title: "Wave 2 thread",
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

function waitForThread(
  harness: Harness,
  threadId: string,
  predicate: (current: ThreadDetail) => ThreadDetail | null,
  label: string,
): Promise<ThreadDetail> {
  return waitFor(
    async () => predicate(await detail(harness, threadId)),
    { label, timeoutMs: 30_000, intervalMs: 20 },
  );
}

function controlSession(harness: Harness, threadId: string): string {
  return harness.daemon.auth.mint({
    threadId,
    projectId: harness.projectId,
    runId: `run-${threadId}`,
    allowedTools: ["read_context", "search_threads", "delegate", "ask_human"],
  }).token;
}

async function delegate(
  harness: Harness,
  threadId: string,
  tasks: readonly Record<string, unknown>[],
): Promise<{ batchId: string; subtaskIds: string[] }> {
  const response = await postJson<{ batchId: string; subtaskIds: string[] }>(
    `${harness.url}/control/delegate`,
    { tasks },
    { authorization: `Bearer ${controlSession(harness, threadId)}` },
  );
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

function notes(current: ThreadDetail): string[] {
  return current.items
    .filter((item) => item.kind === "system_note")
    .map((item) => String((item.payload as { message?: unknown }).message ?? ""));
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("fake agent aborted"));
    };
    if (signal?.aborted === true) {
      clearTimeout(timer);
      reject(new Error("fake agent aborted"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------------------
 * 1. A delivered worktree Thread never silently writes into the primary checkout
 * ------------------------------------------------------------------------- */

test("a delivered worktree Thread refuses workspace-write messages instead of writing into the project checkout", async (t) => {
  const adapter = new FakeHarnessAdapter({
    onRun: async (request) => {
      await writeFile(path.join(request.projectPath, "first.txt"), "one\n", "utf8");
    },
  });
  const harness = await startHarness(t, [adapter]);
  const threadId = await createThread(harness, { title: "Delivered" });

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Do the work",
  });
  await waitForThread(
    harness,
    threadId,
    (current) => (current.thread.state === "waiting" ? current : null),
    "the Turn to await acceptance",
  );

  const accepted = await postJson<{ thread: { worktreePath: null } }>(
    `${harness.url}/api/threads/${threadId}/accept`,
    { strategy: "keep_branch" },
  );
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.thread.worktreePath, null);

  // The Thread now has no checkout of its own: a `workspace-write` Turn would
  // silently edit `project.path`, which is exactly what must never happen.
  const rejected = await postJson<{ error: { code: string; message: string } }>(
    `${harness.url}/api/threads/${threadId}/messages`,
    { message: "Keep writing" },
  );
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error.code, "invalid_thread_state");
  assert.match(rejected.body.error.message, /already been delivered/);

  // Switching to read-only is the documented escape hatch.
  const patched = await patchJson<{ thread: { permissionMode: string } }>(
    `${harness.url}/api/threads/${threadId}/config`,
    { permissionMode: "read-only" },
  );
  assert.equal(patched.status, 200);
  assert.equal(patched.body.thread.permissionMode, "read-only");
  const allowed = await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Only read now",
  });
  assert.equal(allowed.status, 200);
  await waitForThread(
    harness,
    threadId,
    (current) => (current.thread.state !== "running" ? current : null),
    "the read-only Turn to settle",
  );
});

/* ---------------------------------------------------------------------------
 * 2. Acceptance snapshots uncommitted work and refuses a live writer
 * ------------------------------------------------------------------------- */

test("accepting a worktree Thread commits uncommitted edits before the checkout is removed", async (t) => {
  const harness = await startHarness(t, [new FakeHarnessAdapter()]);
  const threadId = await createThread(harness, { title: "Dirty accept" });
  const before = await detail(harness, threadId);
  const worktreePath = before.thread.worktreePath;
  assert.ok(worktreePath !== null);

  // An interrupted Turn's edits: never committed, never shown to a Turn.
  await writeFile(path.join(worktreePath, "late-edit.txt"), "late\n", "utf8");

  const accepted = await postJson<{ thread: { worktreePath: null } }>(
    `${harness.url}/api/threads/${threadId}/accept`,
    { strategy: "keep_branch" },
  );
  assert.equal(accepted.status, 200);
  assert.equal(await exists(worktreePath), false, "the checkout is reclaimed");

  // The branch DID receive the edit: `worktree remove --force` never wiped it.
  assert.equal(
    await runGit(harness.repo, ["show", `kuro/thread-${threadId}:late-edit.txt`]),
    "late",
  );
});

test("accepting a Thread while its Turn is still running is refused", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const adapter = new FakeHarnessAdapter({
    onRun: async () => {
      await gate;
    },
  });
  const harness = await startHarness(t, [adapter]);
  const threadId = await createThread(harness, { title: "Running accept" });

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Take your time",
  });
  await waitForThread(
    harness,
    threadId,
    (current) => (current.thread.state === "running" ? current : null),
    "the Turn to start",
  );

  const rejected = await postJson<{ error: { code: string } }>(
    `${harness.url}/api/threads/${threadId}/accept`,
    { strategy: "keep_branch" },
  );
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error.code, "invalid_thread_state");
  release();
});

/* ---------------------------------------------------------------------------
 * 3. Primary-checkout delivery: fail closed and abort a conflicted merge
 * ------------------------------------------------------------------------- */

test("a conflicting merge into the primary checkout is aborted instead of left half-merged", async (t) => {
  const root = await makeTempDir("wave2-accept-conflict");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root);
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  const worktree = await manager.provisionThreadWorktree({
    threadId: "thread-conflict",
    projectPath: repo,
  });

  await writeFile(path.join(worktree.worktreePath, "README.md"), "# Thread side\n", "utf8");
  await runGit(worktree.worktreePath, ["add", "--all"]);
  await gitCommit(worktree.worktreePath, "thread side");
  await writeFile(path.join(repo, "README.md"), "# Human side\n", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitCommit(repo, "human side");
  const primaryHead = await runGit(repo, ["rev-parse", "HEAD"]);

  await assert.rejects(
    manager.acceptWorktree({
      threadWorktreePath: worktree.worktreePath,
      projectPath: repo,
      branch: worktree.branch,
      strategy: "merge",
    }),
  );

  // No `UU`/`AA` entry, no MERGE_HEAD: the user's checkout is untouched.
  assert.equal(await runGit(repo, ["status", "--porcelain"]), "");
  assert.equal(await runGit(repo, ["rev-parse", "HEAD"]), primaryHead);
  assert.equal(
    await runGit(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).catch(() => ""),
    "",
    "no merge is left in progress",
  );
  assert.equal(
    await readFile(path.join(worktree.worktreePath, "README.md"), "utf8"),
    "# Thread side\n",
    "the Thread checkout is untouched and can still be delivered",
  );

  // An UNTRACKED collision is dirty too: a swallowed status would have merged.
  await writeFile(path.join(repo, "untracked.txt"), "dirty\n", "utf8");
  await assert.rejects(
    manager.acceptWorktree({
      threadWorktreePath: worktree.worktreePath,
      projectPath: repo,
      branch: worktree.branch,
      strategy: "merge",
    }),
    PrimaryCheckoutDirtyError,
  );
});

/* ---------------------------------------------------------------------------
 * 4. Untracked diff: no symlink follow, bounded read
 * ------------------------------------------------------------------------- */

test("untracked diffs never follow a symlink out of the checkout and bound a huge file", async (t) => {
  const root = await makeTempDir("wave2-diff-hardening");
  const outside = await makeTempDir("wave2-diff-outside");
  t.after(async () => {
    await removeDir(root);
    await removeDir(outside);
  });
  const repo = await makeGitRepository(root);
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  const worktree = await manager.provisionThreadWorktree({
    threadId: "thread-diff-hardening",
    projectPath: repo,
  });

  const secret = path.join(outside, "secret.txt");
  await writeFile(secret, "TOP-SECRET-HOST-FILE\n", "utf8");
  await symlink(secret, path.join(worktree.worktreePath, "escape.txt"));

  // 200_000 bytes: well past the 64 KB patch cap.
  const huge = "0123456789\n".repeat(20_000);
  await writeFile(path.join(worktree.worktreePath, "huge.txt"), huge, "utf8");

  const diff = await computeWorkspaceDiff({
    cwd: worktree.worktreePath,
    baseCommit: worktree.baseCommit,
  });

  const link = diff.files.find((file) => file.path === "escape.txt");
  assert.ok(link, "the symlink is listed as an untracked entry");
  assert.equal(link.status, "untracked");
  assert.equal(link.additions, 1);
  assert.match(link.patch, /\+symlink -> /);
  assert.match(link.patch, /secret\.txt/);
  assert.equal(
    link.patch.includes("TOP-SECRET-HOST-FILE"),
    false,
    "the link target's content is never read",
  );

  const big = diff.files.find((file) => file.path === "huge.txt");
  assert.ok(big, "the large file is listed");
  assert.match(big.patch, /\[kuro: diff truncated at 64 KB\]/);
  assert.equal(big.patch.length < 70 * 1024, true, "the patch is bounded, not 200 KB");
  assert.equal(big.additions > 5_000 && big.additions < 7_000, true);
});

/* ---------------------------------------------------------------------------
 * 5. RunAgent: an already-aborted signal never launches a Harness
 * ------------------------------------------------------------------------- */

test("an already-aborted signal never mints a session or launches the Harness", async (t) => {
  const store = new RuntimeStore({ path: ":memory:" });
  t.after(() => store.close());
  const db = store.rawDb();
  const eventLog = new EventLog(db);
  const adapter = new FakeHarnessAdapter({ id: "claude" });
  const controller = new AbortController();
  controller.abort();

  const result = await runAgent(
    {
      adapters: new HarnessAdapterRegistry([adapter]),
      permissions: new PermissionGateService({ db, eventLog }),
      auth: new ControlSessionAuth(),
      apiBaseUrl: () => null,
      binDir: path.resolve(import.meta.dirname, "..", "src", "transport", "bin"),
    },
    {
      threadId: "thread-aborted",
      turnId: "turn-aborted",
      subtaskId: null,
      projectId: "project-aborted",
      worktreePath: path.dirname(import.meta.dirname),
      runId: "turn-aborted-a1",
      agentId: "thread-thread-aborted",
      agentRole: "Thread Agent",
      agentInstructions: "test",
      harnessId: "claude",
      permissionMode: "read-only",
      objective: "never runs",
      prompt: "never runs",
      nativeSessionId: null,
      allowedTools: [],
      signal: controller.signal,
    },
  );

  assert.equal(adapter.requests.length, 0, "the Harness was never started");
  assert.equal(result.failure, null, "an abort is not a failure");
  assert.equal(result.sessionId, null);
  assert.equal(result.fenced, false);
});

/* ---------------------------------------------------------------------------
 * 6. A retried Run gets a fresh permission gate
 * ------------------------------------------------------------------------- */

test("a retried Run with the same RunId is not denied by a released gate", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const service = new PermissionGateService({
    db,
    eventLog: new EventLog(db),
    timeoutMs: 5_000,
  });
  const request = {
    kind: "network" as const,
    action: "https://example.com/publish",
    reason: "publish outside the worktree",
  };
  const gateInput = {
    threadId: "thread-gate",
    turnId: "turn-gate",
    runId: "turn-gate-a1",
    permissionMode: "workspace-write" as const,
    worktreePath: path.join("tmp", "checkout"),
  };

  const first = service.createGate(gateInput);
  const firstOutcome = first.authorize(request);
  const firstPending = await waitFor(
    async () => service.listPending("thread-gate")[0],
    { label: "the first request to pause", timeoutMs: 5_000 },
  );
  service.decide(firstPending.id, { decision: "allow" });
  const firstResult = await firstOutcome;
  assert.equal(firstResult.decision, "allow");
  first.release?.();

  // The retry deliberately reuses the SAME `runId`: only the gate instance owns
  // its release state, so a fresh gate must still be able to authorize.
  const second = service.createGate(gateInput);
  const secondOutcome = second.authorize(request);
  const secondPending = await waitFor(
    async () => service.listPending("thread-gate")[0],
    { label: "the retry request to pause", timeoutMs: 5_000 },
  );
  service.decide(secondPending.id, { decision: "allow" });
  const secondResult = await secondOutcome;
  assert.equal(secondResult.decision, "allow");
  assert.notEqual(secondResult.note, "The Run has already finished");
});

/* ---------------------------------------------------------------------------
 * 6. A fenced Turn stops its Harness and is NEVER reported as interrupted
 * ------------------------------------------------------------------------- */

test("ask_human stops the parent Harness and settles the Turn as fenced, not interrupted", async (t) => {
  let abortedAfterAsk: boolean | null = null;
  const adapter = new FakeHarnessAdapter({
    onRun: async (request, context) => {
      if (request.subtaskId !== null) return;
      const baseUrl = request.controlEnv?.["KURO_API_URL"];
      const token = request.controlEnv?.["KURO_SESSION_TOKEN"];
      assert.ok(baseUrl !== undefined && token !== undefined);
      const response = await fetch(`${baseUrl}/control/ask-human`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ question: "Which database?" }),
      });
      assert.equal(response.status, 200);
      // The fence fired while the Harness was still running: its process is
      // signaled instead of being allowed to keep writing while the Thread waits.
      abortedAfterAsk = context.signal?.aborted === true;
    },
  });
  const harness = await startHarness(t, [adapter]);
  const threadId = await createThread(harness, { title: "Asking" });

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Ask me first",
  });
  const settled = await waitForThread(
    harness,
    threadId,
    (current) => {
      const turns = harness.daemon.threads.listTurns(threadId);
      return current.thread.state === "waiting" &&
        turns.length === 1 &&
        turns[0]?.state !== "running"
        ? current
        : null;
    },
    "the question to pause the Thread",
  );

  assert.equal(abortedAfterAsk, true, "the fenced Harness was stopped promptly");
  assert.equal(settled.thread.waitingReason, "input");
  assert.equal(settled.thread.waitingPrompt, "Which database?");
  assert.equal(
    harness.daemon.threads.listTurns(threadId)[0]?.state,
    "completed",
    "a fence is a completed Turn, not an interruption",
  );
  assert.equal(
    notes(settled).some((message) => message.includes("Turn interrupted")),
    false,
  );
});

test("a delegate fence stops the parent Harness instead of racing its sub-tasks", async (t) => {
  let abortedAfterDelegate: boolean | null = null;
  let delegated = false;
  const adapter = new FakeHarnessAdapter({
    id: "claude",
    onRun: async (request, context) => {
      if (request.subtaskId !== null || delegated) return;
      delegated = true;
      const baseUrl = request.controlEnv?.["KURO_API_URL"];
      const token = request.controlEnv?.["KURO_SESSION_TOKEN"];
      assert.ok(baseUrl !== undefined && token !== undefined);
      const response = await fetch(`${baseUrl}/control/delegate`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          tasks: [{ agentLabel: "Helper", objective: "Read only", permissionMode: "read-only" }],
        }),
      });
      assert.equal(response.status, 200);
      abortedAfterDelegate = context.signal?.aborted === true;
    },
  });
  const harness = await startHarness(t, [adapter]);
  const threadId = await createThread(harness, { title: "Delegating" });

  await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message: "Delegate this",
  });
  const settled = await waitForThread(
    harness,
    threadId,
    (current) => {
      const turns = harness.daemon.threads.listTurns(threadId);
      return current.subtasks.length === 1 &&
        current.subtasks[0]?.state === "done" &&
        turns[0]?.state === "completed" &&
        current.thread.state !== "running"
        ? current
        : null;
    },
    "the batch to finish after its parent Harness was stopped",
  );

  assert.equal(abortedAfterDelegate, true, "the fenced Harness was stopped promptly");
  assert.equal(harness.daemon.threads.listTurns(threadId)[0]?.state, "completed");
  assert.equal(
    notes(settled).some((message) => message.includes("Turn interrupted")),
    false,
  );
});

/* ---------------------------------------------------------------------------
 * 7. `writeScope` is enforced before a sub-worktree is merged back
 * ------------------------------------------------------------------------- */

test("a sub-worktree that writes outside its writeScope is refused and marked failed", async (t) => {
  const adapter = new FakeHarnessAdapter({
    id: "claude",
    onRun: async (request) => {
      if (request.subtaskId === null) return;
      const file = request.agentRole === "Scoped-A" ? "Allowed.ts" : "OutOfScope.ts";
      await writeFile(
        path.join(request.projectPath, file),
        `export const agent = ${JSON.stringify(request.agentRole)};\n`,
        "utf8",
      );
    },
    eventsFor: (request) =>
      request.subtaskId === null
        ? undefined
        : [
            {
              type: "output",
              text: 'Done.\n```json\n{"summary":"wrote a file","artifacts":[],"decisions":[],"rejected":[]}\n```\n',
            },
            { type: "completed", summary: "wrote a file" },
          ],
  });
  const harness = await startHarness(t, [adapter]);
  const threadId = await createThread(harness, { title: "Scoped" });

  const batch = await delegate(harness, threadId, [
    {
      agentLabel: "Scoped-A",
      objective: "Write A",
      writeScope: ["Allowed.ts"],
      permissionMode: "workspace-write",
    },
    {
      agentLabel: "Scoped-B",
      objective: "Write B",
      writeScope: ["Expected.ts"],
      permissionMode: "workspace-write",
    },
  ]);

  const finished = await waitForThread(
    harness,
    threadId,
    (current) => {
      const batchSubtasks = current.subtasks.filter(
        (subtask) => subtask.batchId === batch.batchId,
      );
      return batchSubtasks.length === 2 &&
        batchSubtasks.every(
          (subtask) => subtask.state === "done" || subtask.state === "failed",
        )
        ? current
        : null;
    },
    "both sub-tasks to settle",
  );

  const scopedA = finished.subtasks.find((subtask) => subtask.agentLabel === "Scoped-A");
  const scopedB = finished.subtasks.find((subtask) => subtask.agentLabel === "Scoped-B");
  assert.ok(scopedA !== undefined && scopedB !== undefined);
  assert.equal(scopedA.state, "done");
  assert.equal(scopedB.state, "failed");
  assert.match(scopedB.error ?? "", /Write scope violation: OutOfScope\.ts/);

  const worktreePath = finished.thread.worktreePath;
  assert.ok(worktreePath !== null);
  assert.equal(
    await readFile(path.join(worktreePath, "Allowed.ts"), "utf8"),
    'export const agent = "Scoped-A";\n',
    "the in-scope sub-task still merged",
  );
  assert.equal(
    await exists(path.join(worktreePath, "OutOfScope.ts")),
    false,
    "the out-of-scope file never reached the Thread branch",
  );
});

/* ---------------------------------------------------------------------------
 * 8. Cancelling every sub-task individually returns the Thread to idle
 * ------------------------------------------------------------------------- */

test("cancelling every sub-task one by one returns the parent Thread from running to idle", async (t) => {
  const adapter = new FakeHarnessAdapter({
    id: "claude",
    onRun: async (request, context) => {
      if (request.subtaskId === null) return;
      await delay(10_000, context.signal);
    },
  });
  const harness = await startHarness(t, [adapter]);
  const threadId = await createThread(harness, { title: "Cancel each" });

  const batch = await delegate(harness, threadId, [
    { agentLabel: "A", objective: "One", permissionMode: "read-only" },
    { agentLabel: "B", objective: "Two", permissionMode: "read-only" },
  ]);

  const started = await waitForThread(
    harness,
    threadId,
    (current) => {
      const batchSubtasks = current.subtasks.filter(
        (subtask) => subtask.batchId === batch.batchId,
      );
      const running = batchSubtasks.find((subtask) => subtask.state === "running");
      const queued = batchSubtasks.find((subtask) => subtask.state === "queued");
      return running !== undefined && queued !== undefined
        ? current
        : null;
    },
    "a running and a queued sub-task",
  );
  assert.equal(started.thread.state, "running");

  const batchSubtasks = started.subtasks.filter(
    (subtask) => subtask.batchId === batch.batchId,
  );
  for (const subtask of batchSubtasks) {
    const cancelled = await postJson<{ subtask: { state: string } }>(
      `${harness.url}/api/threads/${threadId}/subtasks/${subtask.id}/cancel`,
      {},
    );
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.subtask.state, "cancelled");
  }

  const settled = await waitForThread(
    harness,
    threadId,
    (current) => (current.thread.state === "idle" ? current : null),
    "the Thread to leave `running` after every sub-task was cancelled",
  );
  assert.equal(
    settled.subtasks
      .filter((subtask) => subtask.batchId === batch.batchId)
      .every((subtask) => subtask.state === "cancelled"),
    true,
  );
  assert.equal(
    notes(settled).some((message) =>
      message.includes("All delegated sub-tasks were cancelled"),
    ),
    true,
  );
  assert.equal(
    settled.thread.state,
    "idle",
    "no Thread is left `running` with no worker left to finish it",
  );
});

/* ---------------------------------------------------------------------------
 * 9. PTY ownership is per socket, capped, and never clobbered
 * ------------------------------------------------------------------------- */

class FakeTerminals {
  readonly sessions = new Map<string, string[]>();
  openCount = 0;

  open(
    input: { terminalId: string; threadId: string; cwd: string },
    _callbacks: unknown,
  ): { terminalId: string; threadId: string; cwd: string; shell: string } {
    this.openCount += 1;
    this.sessions.set(input.terminalId, []);
    return {
      terminalId: input.terminalId,
      threadId: input.threadId,
      cwd: input.cwd,
      shell: "fake-sh",
    };
  }

  has(terminalId: string): boolean {
    return this.sessions.has(terminalId);
  }

  write(terminalId: string, data: string): boolean {
    const writes = this.sessions.get(terminalId);
    if (writes === undefined) return false;
    writes.push(data);
    return true;
  }

  resize(terminalId: string): boolean {
    return this.sessions.has(terminalId);
  }

  close(terminalId: string): boolean {
    return this.sessions.delete(terminalId);
  }
}

test("a socket can only drive and close the terminals it opened itself", () => {
  const terminals = new FakeTerminals();
  const sentA: WsServerFrame[] = [];
  const sentB: WsServerFrame[] = [];

  const makeBridge = (sent: WsServerFrame[]): TerminalBridge =>
    new TerminalBridge({
      terminals: terminals as unknown as TerminalService,
      turnRunner: {
        resolveThreadCwd: () => path.join("tmp", "checkout"),
      } as unknown as TurnRunner,
      send: (frame) => sent.push(frame),
    });

  const owner = makeBridge(sentA);
  const stranger = makeBridge(sentB);

  owner.handle({
    type: "terminal.open",
    terminalId: "terminal-shared",
    threadId: "thread-1",
    cols: 100,
    rows: 30,
  });
  assert.equal(sentA.some((frame) => frame.type === "terminal.opened"), true);

  // A second socket cannot type into, resize, or close the owner's terminal.
  stranger.handle({ type: "terminal.input", terminalId: "terminal-shared", data: "rm -rf /\n" });
  stranger.handle({ type: "terminal.resize", terminalId: "terminal-shared", cols: 10, rows: 10 });
  stranger.handle({ type: "terminal.close", terminalId: "terminal-shared" });
  const errors = sentB.filter((frame) => frame.type === "error");
  assert.equal(errors.length, 3);
  for (const error of errors) {
    assert.equal(error.type === "error" ? error.code : "", "terminal_not_owned");
  }
  assert.equal(terminals.has("terminal-shared"), true);
  assert.deepEqual(terminals.sessions.get("terminal-shared"), []);
  assert.equal(terminals.openCount, 1, "the owner's session was never clobbered");

  // Opening the same id on another socket is refused instead of replacing it.
  stranger.handle({
    type: "terminal.open",
    terminalId: "terminal-shared",
    threadId: "thread-1",
    cols: 80,
    rows: 24,
  });
  assert.equal(terminals.openCount, 1);
  const duplicate = sentB.find((frame) => frame.type === "error");
  assert.equal(duplicate?.type === "error" ? duplicate.code : "", "terminal_not_owned");

  // The owner still owns it.
  owner.handle({ type: "terminal.input", terminalId: "terminal-shared", data: "pwd\n" });
  assert.deepEqual(terminals.sessions.get("terminal-shared"), ["pwd\n"]);
  owner.handle({ type: "terminal.close", terminalId: "terminal-shared" });
  assert.equal(terminals.has("terminal-shared"), false);
});

test("a socket may own at most sixteen terminals", () => {
  const terminals = new FakeTerminals();
  const frames: WsServerFrame[] = [];
  const bridge = new TerminalBridge({
    terminals: terminals as unknown as TerminalService,
    turnRunner: {
      resolveThreadCwd: () => path.join("tmp", "checkout"),
    } as unknown as TurnRunner,
    send: (frame) => frames.push(frame),
  });

  for (let index = 0; index < 16; index += 1) {
    bridge.handle({
      type: "terminal.open",
      terminalId: `terminal-${index}`,
      threadId: "thread-1",
      cols: 80,
      rows: 24,
    });
  }
  assert.equal(frames.filter((frame) => frame.type === "terminal.opened").length, 16);

  bridge.handle({
    type: "terminal.open",
    terminalId: "terminal-over-cap",
    threadId: "thread-1",
    cols: 80,
    rows: 24,
  });
  assert.equal(terminals.has("terminal-over-cap"), false);
  const error = frames.filter((frame) => frame.type === "error").at(-1);
  assert.equal(error?.type === "error" ? error.code : "", "terminal_limit_reached");
});

/* ---------------------------------------------------------------------------
 * 10. Recovery and deletion keep the timeline in sync
 * ------------------------------------------------------------------------- */

function newThreadStore(): {
  store: RuntimeStore;
  threads: ThreadStore;
} {
  const store = new RuntimeStore({ path: ":memory:" });
  return { store, threads: new ThreadStore(store.rawDb()) };
}

function makeThread(threads: ThreadStore, title: string): string {
  const thread = threads.createThread({
    projectId: "project-1",
    title,
    workspaceMode: "worktree",
    worktreePath: path.join("tmp", "worktrees", title),
    branch: `kuro/thread-${title}`,
    baseCommit: "0".repeat(40),
    harnessId: "claude",
    permissionMode: "workspace-write",
  });
  return thread.id;
}

test("recoverInterrupted marks stale subtask timeline cards cancelled too", (t) => {
  const { store, threads } = newThreadStore();
  t.after(() => store.close());
  const threadId = makeThread(threads, "recovery");
  threads.updateThread(threadId, { state: "running" });
  const [subtask] = threads.createSubtasks([
    {
      batchId: "batch-recovery",
      threadId,
      agentLabel: "Worker",
      harnessId: "claude",
      objective: "Never finishes",
      writeScope: [],
      runVerify: false,
    },
  ]);
  assert.ok(subtask !== undefined);
  const card = threads.appendItem({
    threadId,
    kind: "subtask",
    payload: {
      subtaskId: subtask.id,
      agentLabel: "Worker",
      harnessId: "claude",
      objective: "Never finishes",
      state: "running",
      batchId: "batch-recovery",
      writeScope: [],
      summary: null,
      commit: null,
      artifacts: [],
      decisions: [],
      verification: null,
      error: null,
    },
  });

  const recovered = threads.recoverInterrupted();
  assert.equal(recovered.subtasks, 1);
  assert.equal(threads.getSubtask(subtask.id)?.state, "cancelled");
  const updated = threads.getItem(card.id);
  assert.equal((updated?.payload as { state?: string }).state, "cancelled");
  assert.equal(
    typeof (updated?.payload as { error?: unknown }).error,
    "string",
    "the card explains why it will never run",
  );
});

test("deleteThread removes every row of one Thread in one transaction", (t) => {
  const { store, threads } = newThreadStore();
  t.after(() => store.close());
  const db = store.rawDb();
  // The sibling services' tables, in the minimal shape `deleteThread` touches.
  db.exec("CREATE TABLE checkpoints (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL)");
  db.exec("CREATE TABLE permission_requests (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL)");

  const doomed = makeThread(threads, "doomed");
  const kept = makeThread(threads, "kept");
  threads.createTurn({
    threadId: doomed,
    harnessId: "claude",
    userPrompt: "work",
    baseCommit: "0".repeat(40),
  });
  threads.appendItem({
    threadId: doomed,
    kind: "system_note",
    payload: { level: "info", message: "hi" },
  });
  threads.createSubtasks([
    {
      batchId: "batch-delete",
      threadId: doomed,
      agentLabel: "Worker",
      harnessId: "claude",
      objective: "work",
      writeScope: [],
      runVerify: false,
    },
  ]);
  db.prepare("INSERT INTO checkpoints (id, thread_id) VALUES (?, ?)").run("cp-1", doomed);
  db.prepare("INSERT INTO permission_requests (id, thread_id) VALUES (?, ?)").run(
    "perm-1",
    doomed,
  );
  // A row of another Thread proves the deletes are Thread-scoped.
  threads.appendItem({
    threadId: kept,
    kind: "system_note",
    payload: { level: "info", message: "kept" },
  });

  threads.deleteThread(doomed);

  for (const table of ["timeline_items", "turns", "subtasks", "checkpoints", "permission_requests"]) {
    const remaining = db
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE thread_id = ?`)
      .get(doomed) as { n: number };
    assert.equal(Number(remaining.n), 0, `${table} still holds rows of the deleted Thread`);
  }
  assert.equal(threads.getThread(doomed), null);
  assert.equal(threads.listItems(kept).length, 1, "another Thread's transcript survives");
  assert.equal(threads.listSubtasks(kept).length, 0);
});

/* ---------------------------------------------------------------------------
 * 11. Provisioning cleanup + shared-directory hardening
 * ------------------------------------------------------------------------- */

test("a failing or timed-out setup hook leaves no worktree and no branch behind", async (t) => {
  const root = await makeTempDir("wave2-setup-hook");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root);
  await mkdir(path.join(repo, "node_modules"), { recursive: true });
  const manager = new WorktreeManager({
    root: path.join(root, "worktrees"),
    setupHookTimeoutMs: 300,
  });

  const failed = await manager
    .provisionThreadWorktree({
      threadId: "thread-hook-fail",
      projectPath: repo,
      sharedDirectories: ["node_modules"],
      setupHook: "exit 7",
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  assert.ok(failed instanceof Error);
  assert.match(failed.message, /exit 7/);
  assert.equal(
    await exists(path.join(root, "worktrees", "thread-hook-fail")),
    false,
    "the half-provisioned checkout is reclaimed",
  );
  assert.equal(
    await runGit(repo, ["branch", "--list", "kuro/thread-thread-hook-fail"]),
    "",
    "the branch is deleted too",
  );
  assert.equal(
    (await runGit(repo, ["worktree", "list", "--porcelain"])).includes("thread-hook-fail"),
    false,
  );

  // A hook that hangs is killed as a PROCESS GROUP, not just its top shell.
  const pidFile = path.join(root, "hook.pid");
  const timedOut = await manager
    .provisionThreadWorktree({
      threadId: "thread-hook-slow",
      projectPath: repo,
      setupHook: `echo $$ > ${JSON.stringify(pidFile)}; sleep 30`,
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  assert.ok(timedOut instanceof Error);
  assert.match(timedOut.message, /timed out/);
  assert.equal(await exists(path.join(root, "worktrees", "thread-hook-slow")), false);
  assert.equal(
    await runGit(repo, ["branch", "--list", "kuro/thread-thread-hook-slow"]),
    "",
  );

  const pid = Number.parseInt(await readFile(pidFile, "utf8"), 10);
  assert.equal(Number.isInteger(pid) && pid > 0, true);
  await waitFor(
    async () => {
      try {
        process.kill(pid, 0);
        return null;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH" ? true : null;
      }
    },
    { label: "the setup hook's process group to be gone", timeoutMs: 15_000, intervalMs: 25 },
  );
});

test("a shared directory whose ancestor is a symlink is refused, and a safe one is linked and excluded", async (t) => {
  const root = await makeTempDir("wave2-shared-dirs");
  const outside = await makeTempDir("wave2-shared-outside");
  t.after(async () => {
    await removeDir(root);
    await removeDir(outside);
  });
  const repo = await makeGitRepository(root);
  await mkdir(path.join(repo, "node_modules", "dep"), { recursive: true });
  await writeFile(
    path.join(repo, "node_modules", "dep", "index.js"),
    "module.exports = 1;\n",
    "utf8",
  );
  await mkdir(path.join(outside, "deps"), { recursive: true });
  await writeFile(path.join(outside, "deps", "secret.txt"), "outside\n", "utf8");
  await symlink(outside, path.join(repo, "vendor"), "dir");

  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });

  // `vendor/deps` would be linked THROUGH the `vendor` symlink, outside the repo.
  const refused = await manager
    .provisionThreadWorktree({
      threadId: "thread-shared-escape",
      projectPath: repo,
      sharedDirectories: ["vendor/deps"],
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  assert.ok(refused instanceof UnsafeSharedDirectoryError);
  assert.equal(await exists(path.join(root, "worktrees", "thread-shared-escape")), false);
  assert.equal(
    await runGit(repo, ["branch", "--list", "kuro/thread-thread-shared-escape"]),
    "",
  );

  // A safe directory is linked, readable, and does not dirty the checkout.
  const worktree = await manager.provisionThreadWorktree({
    threadId: "thread-shared-safe",
    projectPath: repo,
    sharedDirectories: ["node_modules"],
  });
  const linked = await lstat(path.join(worktree.worktreePath, "node_modules"));
  assert.equal(linked.isSymbolicLink(), true);
  assert.equal(
    await readFile(
      path.join(worktree.worktreePath, "node_modules", "dep", "index.js"),
      "utf8",
    ),
    "module.exports = 1;\n",
  );
  assert.equal(
    await runGit(worktree.worktreePath, ["status", "--porcelain"]),
    "",
    "the shared directory is excluded from the Thread checkout",
  );
  // Idempotent: a second provisioning of another Thread does not duplicate the
  // shared exclude entries.
  const second = await manager.provisionThreadWorktree({
    threadId: "thread-shared-safe-2",
    projectPath: repo,
    sharedDirectories: ["node_modules"],
  });
  const exclude = await readFile(
    path.join(repo, ".git", "info", "exclude"),
    "utf8",
  );
  assert.equal(
    exclude.split("\n").filter((line) => line.trim() === "/node_modules").length,
    1,
    "the shared exclude list holds the entry exactly once",
  );
  assert.equal(
    await runGit(second.worktreePath, ["status", "--porcelain"]),
    "",
  );
});
