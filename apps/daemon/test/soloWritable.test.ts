import assert from "node:assert/strict";
import { chmod, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type {
  HarnessPermissionGate,
  HarnessRunRequest,
  MissionDetail,
  MissionRecord,
  ProjectBinding,
} from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
import { RuntimeStore } from "../src/store.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  repositoryFingerprint,
  runGit,
  waitFor,
} from "./helpers.ts";

/**
 * Writable Solo Worker Runs (ADR-0014).
 *
 * A `workspace-write` Solo Agent runs the same kind of attempt a delegated
 * Worker Run does: an isolated worktree, the Daemon's PermissionGate, a
 * wall-clock bound, structured Friction on failure, and a commit-bounded
 * ChangeSet. It must also release that gate — a prompt bearer token that
 * outlives its run is live authority nobody asked for.
 */

const SOLO_AGENT_ID = "solo-writer";

type RunScript = (
  request: HarnessRunRequest,
  context: { signal: AbortSignal | undefined },
) => void | Promise<void>;

/**
 * Hangs until the attempt is aborted. The signal may ALREADY be aborted when the
 * adapter starts (the Daemon can be killed between registering the Worker Run
 * and invoking it), so that case must reject immediately instead of waiting.
 */
function hangUntilAborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(resolve, 10_000);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}

async function setup(
  t: TestContext,
  options: {
    onRun: RunScript;
    defaultWorkerTimeoutMs?: number;
    setupHook?: string;
  },
) {
  const root = await makeTempDir("solo-writable");
  const businessRepo = await makeGitRepository(root, "solo-repo");
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    externalSkillsDirs: [],
    evolutionReflection: false,
    ...(options.defaultWorkerTimeoutMs !== undefined
      ? { defaultWorkerTimeoutMs: options.defaultWorkerTimeoutMs }
      : {}),
    adapters: [
      new FakeHarnessAdapter({ id: "claude", onRun: options.onRun }),
      new FakeHarnessAdapter({ id: "codex" }),
      new FakeHarnessAdapter({ id: "opencode" }),
      new FakeHarnessAdapter({ id: "pi" }),
    ],
  });
  t.after(async () => {
    await daemon.stop();
    await removeDir(root);
  });
  const { url } = await daemon.start();

  await postJson(`${url}/api/agents`, {
    id: SOLO_AGENT_ID,
    name: "Solo Writer",
    role: "Delivers the Mission objective in an isolated worktree",
    harness: "claude",
    permissionMode: "workspace-write",
    locked: false,
    skills: [],
    args: [],
    worktreePreference: "auto",
    instructions: "Write the requested file inside the worktree.",
  });
  const project = await postJson<ProjectBinding & { mode: string }>(
    `${url}/api/projects`,
    {
      name: "Solo Project",
      path: businessRepo,
      agentId: SOLO_AGENT_ID,
      ...(options.setupHook ? { setupHook: options.setupHook } : {}),
    },
  );
  assert.equal(project.body.mode, "solo");

  return {
    daemon,
    url,
    root,
    businessRepo,
    startMission: async (objective = "Create NOTES.md") => {
      const started = await postJson<{ mission: MissionRecord }>(
        `${url}/api/missions`,
        { projectId: project.body.id, objective },
      );
      assert.equal(started.status, 202);
      return started.body.mission;
    },
  };
}

async function waitForMissionState(
  url: string,
  missionId: string,
  states: readonly MissionRecord["state"][],
  timeoutMs = 20_000,
): Promise<MissionDetail> {
  return waitFor(
    async () => {
      const detail = await getJson<MissionDetail>(
        `${url}/api/missions/${missionId}`,
      );
      return states.includes(detail.body.mission.state) ? detail.body : null;
    },
    { label: `Mission ${missionId} to reach ${states.join("/")}`, timeoutMs },
  );
}

async function branches(repo: string): Promise<string[]> {
  return (await runGit(repo, ["branch", "--format=%(refname:short)"]))
    .split("\n")
    .filter((line) => line.length > 0);
}

test("a writable Solo delivery is commit-bounded and releases its PermissionGate", async (t) => {
  let capturedGate: HarnessPermissionGate | null = null;
  const { daemon, url, businessRepo, startMission } = await setup(t, {
    onRun: async (request) => {
      capturedGate = request.permissionGate ?? null;
      assert.equal(request.permissionMode, "workspace-write");
      await writeFile(path.join(request.projectPath, "NOTES.md"), "notes\n", "utf8");
    },
  });
  const before = await repositoryFingerprint(businessRepo);
  const mission = await startMission();

  const detail = await waitForMissionState(url, mission.id, ["completed", "failed"]);
  assert.equal(detail.mission.state, "completed", detail.mission.failureReason ?? "");
  assert.equal(detail.changeSets.length, 1);
  const changeSet = detail.changeSets[0];
  assert.ok(changeSet);
  assert.deepEqual(changeSet.changedFiles, ["NOTES.md"]);
  // A real commit in the Project's object database, and the delivery branch kept.
  assert.equal(await runGit(businessRepo, ["cat-file", "-t", changeSet.headCommit]), "commit");
  assert.ok((await branches(businessRepo)).includes(changeSet.branch));
  // The primary checkout was never touched.
  const after = await repositoryFingerprint(businessRepo);
  assert.equal(after.head, before.head);
  assert.equal(after.status, "");

  // The gate is RELEASED once the attempt settles: a late authorization is
  // refused instead of creating a pending request nobody can answer.
  assert.ok(capturedGate, "the writable Solo run must receive a permission gate");
  const gate = capturedGate as HarnessPermissionGate;
  const late = await gate.authorize({
    kind: "command",
    action: "git push origin main",
    reason: "late request",
  });
  assert.equal(late.decision, "deny");
  assert.match(late.note ?? "", /already finished/);
  assert.deepEqual(detail.permissionRequests, []);
  // The published prompt endpoint is gone too: no route, no token.
  const promptServer = gate.promptServer;
  assert.ok(promptServer);
  const response = await fetch(promptServer.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(promptServer.headers ?? {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.ok(
    [401, 403, 404].includes(response.status),
    `a released prompt endpoint must refuse the call, got ${response.status}`,
  );
  assert.equal(daemon.store.getMission(mission.id)?.state, "completed");
});

test("a denied permission fails the writable Solo attempt and records Friction", async (t) => {
  const { daemon, url, businessRepo, startMission } = await setup(t, {
    onRun: async (request) => {
      const outcome = await request.permissionGate?.authorize({
        kind: "command",
        action: "git push origin main",
        reason: "publish the change",
      });
      // The Daemon aborts the run on a denial regardless of what the adapter
      // does, so throwing here is honest evidence rather than a silent success.
      throw new Error(`permission ${outcome?.decision ?? "missing"}`);
    },
  });
  const mission = await startMission("Push the change");

  const pending = await waitFor(
    async () => {
      const response = await getJson<{ requests: { id: string; state: string }[] }>(
        `${url}/api/missions/${mission.id}/permission-requests`,
      );
      const request = response.body.requests.find((entry) => entry.state === "pending");
      return request ?? null;
    },
    { label: "a pending permission request", timeoutMs: 20_000 },
  );
  // The human control endpoint is authenticated (ADR-0012): a request without
  // the Daemon's token can never answer an authorization question.
  const unauthorized = await postJson(
    `${url}/api/missions/${mission.id}/permission-requests/${pending.id}/decision`,
    { decision: "deny" },
  );
  assert.equal(unauthorized.status, 401);
  const decided = await postJson<{ request: { state: string } }>(
    `${url}/api/missions/${mission.id}/permission-requests/${pending.id}/decision`,
    { decision: "deny", note: "not in this Mission" },
    { authorization: `Bearer ${daemon.controlToken}` },
  );
  assert.equal(decided.status, 200);
  assert.equal(decided.body.request.state, "denied");

  const detail = await waitForMissionState(url, mission.id, ["failed", "completed"]);
  assert.equal(detail.mission.state, "failed");
  assert.equal(detail.changeSets.length, 0);
  // EXACTLY ONE Friction row, classified as the denial. The gate writes the
  // `permission_denied` row atomically with the decision, so a generic
  // `worker_failed` row here would be a duplicate that loses the reason.
  assert.equal(detail.friction.length, 1, JSON.stringify(detail.friction));
  assert.equal(detail.friction[0]?.kind, "permission_denied");
  assert.match(detail.friction[0]?.message ?? "", /Permission denied/);
  // The denial is linked to the request it came from, not to a fresh one.
  assert.equal(detail.permissionRequests.length, 1);
  assert.equal(detail.permissionRequests[0]?.state, "denied");
  assert.equal(detail.permissionRequests[0]?.id, pending.id);
  // A failed writable attempt leaves no deliverable branch behind.
  assert.deepEqual(
    (await branches(businessRepo)).filter((branch) => branch.startsWith("kuro/")),
    [],
  );
});

test("a failed commit fails the Mission and its delivery is never adopted", async (t) => {
  const { daemon, url, root, businessRepo, startMission } = await setup(t, {
    onRun: async (request) => {
      await writeFile(path.join(request.projectPath, "NOTES.md"), "notes\n", "utf8");
      // Make every Git write inside the checkout fail, so capturing the delivery
      // cannot succeed, while its registration in the main repository stays
      // intact and removable.
      await chmod(path.join(request.projectPath, ".git"), 0o000);
    },
  });
  const before = await repositoryFingerprint(businessRepo);
  const mission = await startMission();

  const detail = await waitForMissionState(url, mission.id, ["failed", "completed"]);
  assert.equal(detail.mission.state, "failed");
  assert.equal(detail.changeSets.length, 0);
  assert.equal(detail.friction.length, 1, JSON.stringify(detail.friction));
  assert.equal(detail.friction[0]?.kind, "worker_failed");
  assert.equal(detail.workerRuns[0]?.state, "failed");
  const after = await repositoryFingerprint(businessRepo);
  assert.equal(after.head, before.head);
  assert.equal(after.status, "");

  // A deliberately corrupted checkout cannot always be removed in-process, so
  // the durable guarantee is the boot sweep: nothing unfinished survives a
  // restart as a deliverable branch or checkout.
  await daemon.stop();
  const restarted = await createDaemon({
    homeRepoPath: daemon.paths.homeRepoPath,
    stateDbPath: daemon.paths.stateDbPath,
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    externalSkillsDirs: [],
    evolutionReflection: false,
    adapters: [new FakeHarnessAdapter({ id: "claude" })],
  });
  t.after(() => restarted.stop());
  assert.deepEqual(
    (await branches(businessRepo)).filter((branch) => branch.startsWith("kuro/")),
    [],
    "boot recovery must reclaim the abandoned delivery branch",
  );
});

test("a writable Solo attempt is bounded by the shared wall-clock timeout", async (t) => {
  const { url, businessRepo, startMission } = await setup(t, {
    defaultWorkerTimeoutMs: 150,
    onRun: async (request, context) => {
      // Never finishes: the Daemon's deadline must stop it.
      await hangUntilAborted(context.signal);
      await writeFile(path.join(request.projectPath, "NOTES.md"), "late\n", "utf8");
    },
  });
  const mission = await startMission();

  const detail = await waitForMissionState(url, mission.id, ["failed", "completed"], 30_000);
  assert.equal(detail.mission.state, "failed");
  assert.match(detail.mission.failureReason ?? "", /timed out after 150ms/i);
  const run = detail.workerRuns[0];
  assert.equal(run?.state, "timed_out");
  assert.equal(run?.permissionMode, "workspace-write");
  assert.equal(detail.friction.length, 1, JSON.stringify(detail.friction));
  assert.equal(detail.friction[0]?.kind, "worker_timed_out");
  assert.deepEqual(
    (await branches(businessRepo)).filter((branch) => branch.startsWith("kuro/")),
    [],
  );
});

test("a Solo attempt whose Mission is interrupted records worker Friction", async (t) => {
  const { daemon, url, startMission } = await setup(t, {
    onRun: async (_request, context) => {
      await hangUntilAborted(context.signal);
    },
  });
  const mission = await startMission();
  // Wait until the attempt is really running before the Daemon starts draining.
  await waitFor(
    async () => {
      const detail = await getJson<MissionDetail>(`${url}/api/missions/${mission.id}`);
      return detail.body.workerRuns.some((run) => run.state === "running")
        ? true
        : null;
    },
    { label: "the writable Solo attempt to start", timeoutMs: 20_000 },
  );

  const stateDbPath = daemon.paths.stateDbPath;
  await daemon.stop();
  // The Daemon released (and closed) its runtime store; a fresh reader proves
  // the interrupted attempt was settled durably, not just in memory.
  const reopened = new RuntimeStore({ path: stateDbPath });
  try {
    const detail = reopened.getMissionDetail(mission.id);
    assert.ok(detail);
    assert.equal(detail.mission.state, "failed");
    assert.equal(detail.workerRuns[0]?.state, "interrupted");
    assert.ok(
      detail.friction.some((record) => record.kind === "worker_interrupted"),
      JSON.stringify(detail.friction),
    );
  } finally {
    reopened.close();
  }
});

test("a writable Solo attempt runs in a managed worktree, never in the Project checkout", async (t) => {
  const root = await makeTempDir("solo-managed-worktree");
  t.after(() => removeDir(root));
  const businessRepo = await makeGitRepository(root, "solo-repo");
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    externalSkillsDirs: [],
    evolutionReflection: false,
    adapters: [new FakeHarnessAdapter({ id: "claude" })],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  await postJson(`${url}/api/agents`, {
    id: SOLO_AGENT_ID,
    name: "Solo Writer",
    role: "Writer",
    harness: "claude",
    permissionMode: "workspace-write",
    locked: false,
    skills: [],
    args: [],
    worktreePreference: "auto",
    instructions: "Write.",
  });
  const project = await postJson<ProjectBinding & { mode: string }>(
    `${url}/api/projects`,
    { name: "Solo Project", path: businessRepo, agentId: SOLO_AGENT_ID },
  );
  const started = await postJson<{ mission: MissionRecord }>(`${url}/api/missions`, {
    projectId: project.body.id,
    objective: "Write",
  });
  const detail = await waitForMissionState(url, started.body.mission.id, [
    "failed",
    "completed",
  ]);
  const run = detail.workerRuns[0];
  assert.ok(run);
  assert.equal(run.permissionMode, "workspace-write");
  // The attempt ran in a Daemon-managed checkout, so the Project's own checkout
  // never even contained the file (even after the checkout was released).
  assert.ok(run.worktreePath, "a writable Solo run must have a worktree");
  assert.match(run.worktreePath, /worktrees/);
  await assert.rejects(stat(path.join(businessRepo, "NOTES.md")));
});

test("the deadline starts BEFORE the worktree setup hook", async (t) => {
  // A hook that takes longer than defaultWorkerTimeoutMs must fail the attempt:
  // starting the timer after the hook would let a slow hook silently escape the
  // bound (a delegated Worker Run is bounded from the moment it is admitted).
  const { url, businessRepo, startMission } = await setup(t, {
    defaultWorkerTimeoutMs: 200,
    setupHook: "node -e \"setTimeout(() => {}, 5000)\"",
    onRun: async () => {
      throw new Error("the Harness must never run when the hook exceeds the deadline");
    },
  });
  const mission = await startMission();

  const detail = await waitForMissionState(url, mission.id, ["failed", "completed"], 30_000);
  assert.equal(detail.mission.state, "failed");
  assert.match(
    detail.mission.failureReason ?? "",
    /timed out after 200ms/i,
    `expected the deadline to stop the setup hook, got: ${detail.mission.failureReason}`,
  );
  assert.ok(
    detail.friction.some((record) =>
      ["worktree_setup_failed", "worker_timed_out"].includes(record.kind),
    ),
    JSON.stringify(detail.friction),
  );
  assert.equal(detail.changeSets.length, 0);
  // Nothing from the aborted attempt survives as a deliverable.
  assert.deepEqual(
    (await branches(businessRepo)).filter((branch) => branch.startsWith("kuro/")),
    [],
  );
});

test("a no-op attempt discards its empty branch and completes without a ChangeSet", async (t) => {
  const { url, businessRepo, startMission } = await setup(t, {
    onRun: async () => {
      // Writes nothing: the commit step yields null.
    },
  });
  const before = await repositoryFingerprint(businessRepo);
  const mission = await startMission("Change nothing");

  const detail = await waitForMissionState(url, mission.id, ["failed", "completed"]);
  assert.equal(detail.mission.state, "completed", detail.mission.failureReason ?? "");
  assert.equal(detail.changeSets.length, 0);
  // The empty delivery branch is discarded, never kept as a deliverable.
  assert.deepEqual(
    (await branches(businessRepo)).filter((branch) => branch.startsWith("kuro/")),
    [],
  );
  const after = await repositoryFingerprint(businessRepo);
  assert.equal(after.head, before.head);
  assert.equal(after.status, "");
});
