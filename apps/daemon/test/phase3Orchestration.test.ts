import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type {
  HarnessAdapter,
  HarnessRunRequest,
  RealtimeEventRecord,
  SubtaskRecord,
  ThreadDetail,
  TimelineItemRecord,
} from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  patchJson,
  postJson,
  registerControlToken,
  removeDir,
  waitFor,
} from "./helpers.ts";

/**
 * Phase 3 Task 3.1: cross-Harness mid-thread handoff and in-thread `delegate`
 * orchestration hardening (`control-plane.md` §1.1.5, §4, §9.2).
 *
 * Every test boots a REAL Daemon over HTTP with deterministic fake Harnesses and
 * drives it only through its published API, so a regression in the context
 * builder, the delegator's serialization, or the cancellation lifecycle really
 * fails here instead of passing a unit seam.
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
  const root = await makeTempDir("phase3-orchestration");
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
      title: "Orchestrated thread",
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

function kind(
  items: readonly TimelineItemRecord[],
  itemKind: TimelineItemRecord["kind"],
): TimelineItemRecord[] {
  return items.filter((item) => item.kind === itemKind);
}

function notes(detailValue: ThreadDetail): string[] {
  return kind(detailValue.items, "system_note").map(
    (item) => (item.payload as { message: string }).message,
  );
}

async function sendMessageAndSettle(
  harness: Harness,
  threadId: string,
  message: string,
  expectedAssistantTurns: number,
): Promise<ThreadDetail> {
  const response = await postJson(`${harness.url}/api/threads/${threadId}/messages`, {
    message,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return waitFor(
    async () => {
      const current = await detail(harness, threadId);
      const finished = kind(current.items, "assistant_text").filter(
        (item) => (item.payload as { streaming: boolean }).streaming === false,
      );
      return current.thread.state !== "running" &&
        finished.length >= expectedAssistantTurns
        ? current
        : null;
    },
    { label: `turn "${message}" to settle`, timeoutMs: 20_000, intervalMs: 20 },
  );
}

/** Mints the control session a Harness would receive for one Thread. */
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

function replayEvents(harness: Harness): RealtimeEventRecord[] {
  const replay = harness.daemon.eventLog.replay(0, 100_000);
  assert.equal(replay.kind, "events");
  return replay.kind === "events" ? replay.events : [];
}

/** Rejects after `ms`; the timer never keeps the test process alive. */
function failAfter(ms: number, message: string): Promise<never> {
  return new Promise((_resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
}

/** A cancellable sleep, so a fake sub-agent really releases on abort. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("fake sub-agent aborted"));
    };
    if (signal?.aborted === true) {
      clearTimeout(timer);
      reject(new Error("fake sub-agent aborted"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/* ---------------------------------------------------------------------------
 * 1. Cross-Harness mid-thread handoff
 * ------------------------------------------------------------------------- */

test("a Harness switch hands off the transcript, sub-tasks, and worktree changes", async (t) => {
  const claude = new FakeHarnessAdapter({ id: "claude" });
  const codex = new FakeHarnessAdapter({ id: "codex" });
  const harness = await startHarness(t, [claude, codex]);
  const threadId = await createThread(harness, {
    title: "Switchable",
    harnessId: "claude",
  });

  // Four turns = eight canonical timeline turns, so MORE than the six-turn tail
  // exists and the oldest ones can only reach the new session as a summary.
  for (const [index, message] of [
    "Request-1",
    "Request-2",
    "Request-3",
    "Request-4",
  ].entries()) {
    await sendMessageAndSettle(harness, threadId, message, index + 1);
  }

  // A sub-task this Thread already delegated, with everything it reported.
  const [subtask] = harness.daemon.threads.createSubtasks([
    {
      batchId: "batch-handoff",
      threadId,
      agentLabel: "Researcher",
      harnessId: "codex",
      objective: "Map the pricing flow",
      writeScope: ["docs/pricing.md"],
      runVerify: false,
    },
  ]);
  assert.ok(subtask !== undefined);
  harness.daemon.threads.updateSubtask(subtask.id, {
    state: "done",
    outcome: {
      summary: "Mapped the pricing flow.",
      artifacts: ["docs/pricing.md"],
      decisions: ["Kept the existing schema"],
      rejected: [],
      verification: "pnpm test",
      commit: "deadbee",
    },
    finishedAt: new Date().toISOString(),
  });

  // A file the earlier turns left in the Thread checkout, so the new session
  // learns the repository state and not just the conversation.
  const beforeSwitch = await detail(harness, threadId);
  const worktreePath = beforeSwitch.thread.worktreePath;
  assert.ok(worktreePath !== null);
  await writeFile(
    path.join(worktreePath, "carried-over.ts"),
    "export const carried = 1;\n",
    "utf8",
  );

  const switched = await patchJson<{ thread: { harnessId: string } }>(
    `${harness.url}/api/threads/${threadId}/config`,
    { harnessId: "codex" },
  );
  assert.equal(switched.status, 200);
  assert.equal(switched.body.thread.harnessId, "codex");
  assert.equal(
    notes(await detail(harness, threadId)).some((message) =>
      message.includes("Switched Harness from claude to codex"),
    ),
    true,
    "a Thread with turns explains the handoff",
  );

  await sendMessageAndSettle(harness, threadId, "Continue on Codex", 5);

  const request = codex.requests[codex.requests.length - 1];
  assert.ok(request !== undefined);
  const prompt = request.contextPrompt ?? "";
  // A switched Thread never resumes the previous Harness's session.
  assert.equal(request.continuity, undefined);
  assert.match(prompt, /# Handoff/);
  assert.match(prompt, /## Recent turns/);
  assert.match(prompt, /Request-4/);
  // Older-than-the-tail turns arrive compacted, not verbatim.
  assert.match(prompt, /### Earlier conversation/);
  assert.match(prompt, /Request-1/);
  assert.match(prompt, /### Delegated subtasks/);
  assert.match(prompt, /Researcher \[codex\] done: Mapped the pricing flow\./);
  assert.match(prompt, /Kept the existing schema/);
  assert.match(prompt, /docs\/pricing\.md/);
  assert.match(prompt, /### Modified workspace files/);
  assert.match(prompt, /carried-over\.ts/);
  assert.match(prompt, /# Current request\nContinue on Codex/);

  // A Thread that never ran a Turn has nothing to hand off, so no note claims it.
  const untouched = await createThread(harness, {
    title: "Never ran",
    harnessId: "claude",
  });
  const quiet = await patchJson<{ thread: { harnessId: string } }>(
    `${harness.url}/api/threads/${untouched}/config`,
    { harnessId: "codex" },
  );
  assert.equal(quiet.body.thread.harnessId, "codex");
  assert.deepEqual(notes(await detail(harness, untouched)), []);
});

/* ---------------------------------------------------------------------------
 * 2. Native resume failure fallback
 * ------------------------------------------------------------------------- */

test("a failed native resume emits a note and retries with a full handoff", async (t) => {
  const claude = new FakeHarnessAdapter({ id: "claude", resumeFailureOnce: true });
  const harness = await startHarness(t, [claude]);
  const threadId = await createThread(harness, { title: "Resume", harnessId: "claude" });

  await sendMessageAndSettle(harness, threadId, "First request", 1);
  const firstTurn = await detail(harness, threadId);
  assert.equal(firstTurn.thread.nativeSessionId, "fake-claude-session-1");

  await sendMessageAndSettle(harness, threadId, "Second request", 2);

  assert.equal(claude.requests.length, 3, "the failed resume was retried once");
  const resumeAttempt = claude.requests[1];
  const retry = claude.requests[2];
  assert.ok(resumeAttempt !== undefined && retry !== undefined);
  assert.equal(resumeAttempt.continuity?.mode, "native_resume");
  assert.equal(retry.continuity, undefined);
  // Each attempt owns a DISTINCT runId, so the retry gets a fresh permission
  // gate instead of reusing the one the failed resume already released.
  const resumeRunId = resumeAttempt.controlEnv?.["KURO_RUN_ID"];
  const retryRunId = retry.controlEnv?.["KURO_RUN_ID"];
  assert.match(String(resumeRunId), /-a1$/);
  assert.match(String(retryRunId), /-a2$/);
  assert.notEqual(resumeRunId, retryRunId);
  assert.match(retry.contextPrompt ?? "", /# Handoff/);
  assert.match(retry.contextPrompt ?? "", /First request/);
  assert.match(retry.contextPrompt ?? "", /# Current request\nSecond request/);

  const settled = await detail(harness, threadId);
  assert.equal(
    notes(settled).some((message) =>
      message.includes("Native session resume failed on claude"),
    ),
    true,
    "the timeline explains why the session was rebuilt",
  );
  assert.equal(settled.thread.state !== "running", true);
});

/* ---------------------------------------------------------------------------
 * 3. Parallel writable sub-worktrees, serial merge
 * ------------------------------------------------------------------------- */

test("parallel writable sub-tasks branch from the Thread head and merge serially", async (t) => {
  interface SubRun {
    label: string;
    projectPath: string;
    inherited: string | null;
    startedAt: number;
    endedAt: number;
  }
  const subRuns: SubRun[] = [];
  // A rendezvous instead of a sleep: the two workers can only pass it together,
  // so a serialized fan-out fails loudly instead of racing a fixed delay.
  let arrived = 0;
  let releaseRendezvous = (): void => undefined;
  const rendezvous = new Promise<void>((resolve) => {
    releaseRendezvous = resolve;
  });
  const arriveTogether = (): Promise<void> => {
    arrived += 1;
    if (arrived >= 2) releaseRendezvous();
    return rendezvous;
  };
  const adapter = new FakeHarnessAdapter({
    id: "claude",
    onRun: async (request: HarnessRunRequest) => {
      if (request.subtaskId === null) {
        await writeFile(
          path.join(request.projectPath, "turn-one.ts"),
          "export const turnOne = 1;\n",
          "utf8",
        );
        return;
      }
      const startedAt = Date.now();
      await Promise.race([
        arriveTogether(),
        failAfter(10_000, "the writable sub-tasks never ran concurrently"),
      ]);
      // The file Turn 1 wrote must already be visible in this checkout.
      const inherited = await readFile(
        path.join(request.projectPath, "turn-one.ts"),
        "utf8",
      ).catch(() => null);
      await writeFile(
        path.join(request.projectPath, `${request.agentRole}.ts`),
        `export const agent = ${JSON.stringify(request.agentRole)};\n`,
        "utf8",
      );
      subRuns.push({
        label: request.agentRole,
        projectPath: request.projectPath,
        inherited,
        startedAt,
        endedAt: Date.now(),
      });
    },
    eventsFor: (request) =>
      request.subtaskId === null
        ? undefined
        : [
            {
              type: "output",
              text: 'Wrote the file.\n```json\n{"summary":"wrote a file","artifacts":["x.ts"],"decisions":["kept it small"],"rejected":[],"verification":"npx tsc"}\n```\n',
            },
            { type: "completed", summary: "wrote a file" },
          ],
  });
  const harness = await startHarness(t, [adapter]);
  const threadId = await createThread(harness, { title: "Fanout", harnessId: "claude" });

  // Turn 1 leaves an edit the sub-agents must inherit.
  await sendMessageAndSettle(harness, threadId, "Create the base file", 1);
  const prepared = await detail(harness, threadId);
  const worktreePath = prepared.thread.worktreePath;
  assert.ok(worktreePath !== null);
  assert.equal(
    await readFile(path.join(worktreePath, "turn-one.ts"), "utf8"),
    "export const turnOne = 1;\n",
  );
  const beforeDelegateSeq = harness.daemon.eventLog.latestSeq();

  const batch = await delegate(harness, threadId, [
    {
      agentLabel: "Writer-A",
      objective: "Write A",
      writeScope: ["Writer-A.ts"],
      permissionMode: "workspace-write",
    },
    {
      agentLabel: "Writer-B",
      objective: "Write B",
      writeScope: ["Writer-B.ts"],
      permissionMode: "workspace-write",
    },
  ]);

  const finished = await waitFor(
    async () => {
      const current = await detail(harness, threadId);
      const batchSubtasks = current.subtasks.filter(
        (subtask) => subtask.batchId === batch.batchId,
      );
      return batchSubtasks.length === 2 &&
        batchSubtasks.every((subtask) => subtask.state === "done")
        ? current
        : null;
    },
    { label: "both sub-tasks to merge", timeoutMs: 30_000, intervalMs: 25 },
  );

  // Both sub-worktrees saw Turn 1's file, in their OWN checkouts.
  assert.equal(subRuns.length, 2);
  assert.deepEqual(
    subRuns.map((run) => run.label).sort(),
    ["Writer-A", "Writer-B"],
  );
  assert.equal(
    subRuns.every((run) => run.inherited === "export const turnOne = 1;\n"),
    true,
    "every sub-worktree branched from the Thread's current head",
  );
  assert.equal(new Set(subRuns.map((run) => run.projectPath)).size, 2);
  assert.notEqual(subRuns[0]?.projectPath, worktreePath);

  // They really ran at the same time, and neither hit `.git/index.lock`.
  const [first, second] = subRuns;
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(
    first.startedAt <= second.endedAt && second.startedAt <= first.endedAt,
    true,
    "the two workers overlapped",
  );

  // The serial merge landed both changes on the Thread branch.
  assert.equal(
    await readFile(path.join(worktreePath, "Writer-A.ts"), "utf8"),
    'export const agent = "Writer-A";\n',
  );
  assert.equal(
    await readFile(path.join(worktreePath, "Writer-B.ts"), "utf8"),
    'export const agent = "Writer-B";\n',
  );
  assert.deepEqual(
    finished.subtasks.map((subtask) => subtask.state),
    ["done", "done"],
  );
  assert.deepEqual(
    finished.subtasks.map((subtask) => subtask.outcome?.summary),
    ["wrote a file", "wrote a file"],
  );

  const events = replayEvents(harness).filter(
    (event) => event.seq > beforeDelegateSeq && event.threadId === threadId,
  );
  assert.equal(
    events.filter((event) => event.type === "workspace.diff_changed").length >= 2,
    true,
    "every merge announces the workspace change",
  );

  // A `subtask.updated` event carries the whole record, not just a patch.
  const subtaskEvents = events.filter((event) => event.type === "subtask.updated");
  assert.equal(subtaskEvents.length >= 4, true);
  for (const event of subtaskEvents) {
    const record = event.payload["subtask"];
    assert.equal(typeof record, "object");
    assert.equal(record !== null, true);
    assert.equal(typeof (record as SubtaskRecord).id, "string");
    assert.equal(typeof (record as SubtaskRecord).batchId, "string");
    assert.equal((record as SubtaskRecord).batchId, batch.batchId);
  }
  const doneEvent = subtaskEvents.find((event) => event.payload["state"] === "done");
  assert.ok(doneEvent !== undefined);
  const doneRecord = doneEvent.payload["subtask"] as SubtaskRecord;
  assert.equal(doneRecord.state, "done");
  assert.equal(doneRecord.outcome?.summary, "wrote a file");
  assert.deepEqual(doneRecord.outcome?.artifacts, ["x.ts"]);
  assert.deepEqual(doneRecord.outcome?.decisions, ["kept it small"]);

  // The batch wakes the Thread with a follow-up Turn instead of going silent.
  // `wakeFromSubtasks` appends the summary note before `executeTurn` creates
  // Turn 2 (after `await gitHead(cwd)`), so wait for both the note and Turn 2.
  await waitFor(
    async () => {
      const current = await detail(harness, threadId);
      const hasNote = notes(current).some((message) =>
        message.includes(`Batch ${batch.batchId} finished`),
      );
      return hasNote && harness.daemon.threads.listTurns(threadId).length >= 2
        ? current
        : null;
    },
    { label: "the batch summary note and follow-up Turn", timeoutMs: 20_000, intervalMs: 25 },
  );
  assert.equal(harness.daemon.threads.listTurns(threadId).length >= 2, true);
});

/* ---------------------------------------------------------------------------
 * 4. Interrupt during an active delegate batch
 * ------------------------------------------------------------------------- */

test("interrupting a Thread cancels a live delegate batch without a phantom Turn", async (t) => {
  let slow = true;
  const adapter = new FakeHarnessAdapter({
    id: "claude",
    onRun: async (request: HarnessRunRequest, context) => {
      if (request.subtaskId === null) return;
      if (!slow) return;
      await delay(3_000, context.signal);
    },
  });
  const harness = await startHarness(t, [adapter]);
  const threadId = await createThread(harness, { title: "Interruptible", harnessId: "claude" });

  const firstBatch = await delegate(harness, threadId, [
    { agentLabel: "Slow-A", objective: "Wait A", permissionMode: "read-only" },
    { agentLabel: "Slow-B", objective: "Wait B", permissionMode: "read-only" },
    { agentLabel: "Slow-C", objective: "Wait C", permissionMode: "read-only" },
  ]);

  await waitFor(
    async () => {
      const current = await detail(harness, threadId);
      return current.subtasks.some((subtask) => subtask.state === "running")
        ? current
        : null;
    },
    { label: "the first sub-task to run", timeoutMs: 20_000, intervalMs: 20 },
  );
  assert.equal((await detail(harness, threadId)).thread.state, "running");

  const interrupted = await postJson<{ thread: { state: string } }>(
    `${harness.url}/api/threads/${threadId}/interrupt`,
    {},
  );
  assert.equal(interrupted.status, 200);
  assert.equal(interrupted.body.thread.state, "idle");

  const cancelled = await waitFor(
    async () => {
      const current = await detail(harness, threadId);
      const batchSubtasks = current.subtasks.filter(
        (subtask) => subtask.batchId === firstBatch.batchId,
      );
      return batchSubtasks.every((subtask) => subtask.state === "cancelled")
        ? current
        : null;
    },
    { label: "every sub-task to be cancelled", timeoutMs: 20_000, intervalMs: 20 },
  );
  assert.equal(cancelled.thread.state, "idle");
  assert.equal(
    cancelled.subtasks.every((subtask) => subtask.state !== "failed"),
    true,
    "an interrupt is a cancellation, never a failure",
  );
  assert.equal(
    notes(cancelled).some((message) => message.includes("Delegated subtasks interrupted")),
    true,
  );

  // No phantom follow-up Turn: the batch was cancelled, so it owes the Thread
  // nothing — no note, no Turn, no session.
  assert.equal(harness.daemon.threads.listTurns(threadId).length, 0);
  assert.equal(
    notes(cancelled).some((message) => message.includes("finished")),
    false,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(harness.daemon.threads.listTurns(threadId).length, 0);

  // The very next batch on the SAME Thread runs completely cleanly.
  slow = false;
  const secondBatch = await delegate(harness, threadId, [
    { agentLabel: "Fast-A", objective: "Do A", permissionMode: "read-only" },
    { agentLabel: "Fast-B", objective: "Do B", permissionMode: "read-only" },
  ]);
  assert.notEqual(secondBatch.batchId, firstBatch.batchId);
  const secondDone = await waitFor(
    async () => {
      const current = await detail(harness, threadId);
      const batchSubtasks = current.subtasks.filter(
        (subtask) => subtask.batchId === secondBatch.batchId,
      );
      return batchSubtasks.length === 2 &&
        batchSubtasks.every((subtask) => subtask.state === "done")
        ? current
        : null;
    },
    { label: "the second batch to succeed", timeoutMs: 30_000, intervalMs: 25 },
  );
  assert.equal(
    secondDone.subtasks.filter((subtask) => subtask.batchId === firstBatch.batchId)
      .every((subtask) => subtask.state === "cancelled"),
    true,
    "the interruption never poisons the next batch",
  );
});

/* ---------------------------------------------------------------------------
 * 5. Single-subtask cancellation over HTTP
 * ------------------------------------------------------------------------- */

test("one sub-task can be cancelled over HTTP without touching its batch", async (t) => {
  const adapter = new FakeHarnessAdapter({
    id: "claude",
    onRun: async (request: HarnessRunRequest, context) => {
      if (request.subtaskId === null) return;
      await delay(3_000, context.signal);
    },
  });
  const harness = await startHarness(t, [adapter]);
  const threadId = await createThread(harness, { title: "Per-subtask", harnessId: "claude" });

  const batch = await delegate(harness, threadId, [
    { agentLabel: "A", objective: "One", permissionMode: "read-only" },
    { agentLabel: "B", objective: "Two", permissionMode: "read-only" },
    { agentLabel: "C", objective: "Three", permissionMode: "read-only" },
  ]);

  const started = await waitFor(
    async () => {
      const current = await detail(harness, threadId);
      const batchSubtasks = current.subtasks.filter(
        (subtask) => subtask.batchId === batch.batchId,
      );
      const running = batchSubtasks.find((subtask) => subtask.state === "running");
      const queued = batchSubtasks.find((subtask) => subtask.state === "queued");
      return running !== undefined && queued !== undefined ? { running, queued } : null;
    },
    { label: "a running and a queued sub-task", timeoutMs: 20_000, intervalMs: 20 },
  );

  // A queued sub-task is settled immediately.
  const cancelledQueued = await postJson<{ subtask: { state: string } }>(
    `${harness.url}/api/threads/${threadId}/subtasks/${started.queued.id}/cancel`,
    {},
  );
  assert.equal(cancelledQueued.status, 200);
  assert.equal(cancelledQueued.body.subtask.state, "cancelled");

  // The call is idempotent.
  const again = await postJson<{ subtask: { state: string } }>(
    `${harness.url}/api/threads/${threadId}/subtasks/${started.queued.id}/cancel`,
    {},
  );
  assert.equal(again.status, 200);
  assert.equal(again.body.subtask.state, "cancelled");

  // A running sub-task is aborted and recorded as cancelled, never failed.
  const cancelledRunning = await postJson<{ subtask: { state: string; id: string } }>(
    `${harness.url}/api/threads/${threadId}/subtasks/${started.running.id}/cancel`,
    {},
  );
  assert.equal(cancelledRunning.status, 200);
  assert.equal(cancelledRunning.body.subtask.state, "cancelled");
  assert.equal(cancelledRunning.body.subtask.id, started.running.id);

  // An unknown sub-task, and one addressed through a foreign Thread, both 404.
  const unknown = await postJson<{ error: { code: string } }>(
    `${harness.url}/api/threads/${threadId}/subtasks/subtask-that-does-not-exist/cancel`,
    {},
  );
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, "subtask_not_found");

  const otherThreadId = await createThread(harness, { title: "Other", harnessId: "claude" });
  const foreign = await postJson<{ error: { code: string } }>(
    `${harness.url}/api/threads/${otherThreadId}/subtasks/${started.queued.id}/cancel`,
    {},
  );
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.error.code, "subtask_not_found");

  // The rest of the batch still owns the Thread's lifecycle.
  await postJson(`${harness.url}/api/threads/${threadId}/interrupt`, {});
  const settled = await waitFor(
    async () => {
      const current = await detail(harness, threadId);
      const batchSubtasks = current.subtasks.filter(
        (subtask) => subtask.batchId === batch.batchId,
      );
      return batchSubtasks.every(
        (subtask) => subtask.state !== "queued" && subtask.state !== "running",
      )
        ? current
        : null;
    },
    { label: "the rest of the batch to wind down", timeoutMs: 20_000, intervalMs: 20 },
  );
  assert.equal(
    settled.subtasks.every(
      (subtask) =>
        subtask.state === "cancelled" || subtask.state === "done",
    ),
    true,
  );
});
