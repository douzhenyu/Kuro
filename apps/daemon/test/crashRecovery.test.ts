import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, readFile, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import type { MissionDetail } from "@kuro/core";
import {
  createDaemon,
  DaemonAlreadyRunningError,
  type KuroDaemon,
} from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { canonicalPath } from "../src/paths.ts";
import { RuntimeStore } from "../src/store.ts";
import {
  assertMissionSequence,
  getJson,
  makeGitRepository,
  makeTempDir,
  removeDir,
  runGit,
  waitFor,
} from "./helpers.ts";

const HOLD_STORE_FIXTURE = path.join(
  import.meta.dirname,
  "fixtures",
  "holdRuntimeStore.ts",
);

test("restarting the Daemon after an unexpected termination marks in-flight Mission, Task, and Worker Run interrupted", async (t) => {
  const root = await makeTempDir("crash-recovery");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");

  // Simulate the SQLite state left behind by a killed Daemon: a Mission mid
  // execution with a running Task and Worker Run, plus one already completed.
  const seed = new RuntimeStore({ path: stateDbPath });
  const inflight = seed.createMission({
    id: "mission-inflight",
    projectId: "project-1",
    objective: "Finish the interrupted work",
    mode: "solo",
    squadId: "squad-1",
    leaderAgentId: "solo-engineer",
  });
  seed.appendEvent({
    missionId: inflight.id,
    type: "mission.created",
    payload: { projectId: "project-1" },
  });
  seed.updateMissionState(inflight.id, "planning");
  seed.updateMissionState(inflight.id, "executing");
  const task = seed.createTask({
    id: "task-inflight",
    missionId: inflight.id,
    objective: inflight.objective,
  });
  seed.updateTaskState(task.id, "running");
  seed.createWorkerRun({
    id: "worker-run-inflight",
    missionId: inflight.id,
    taskId: task.id,
    agentId: "solo-engineer",
    harnessId: "claude",
  });

  const completed = seed.createMission({
    id: "mission-completed",
    projectId: "project-1",
    objective: "Already done",
    mode: "solo",
    squadId: "squad-1",
    leaderAgentId: "solo-engineer",
  });
  seed.updateMissionState(completed.id, "planning");
  seed.updateMissionState(completed.id, "executing");
  seed.updateMissionState(completed.id, "completed", {
    completedAt: new Date().toISOString(),
  });
  seed.close();

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();

  assert.deepEqual(daemon.recovery, {
    missions: 1,
    tasks: 1,
    workerRuns: 1,
  });

  const recovered = await getJson<MissionDetail>(
    `${url}/api/missions/${inflight.id}`,
  );
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.mission.state, "interrupted");
  assert.equal(recovered.body.mission.failureReason, "daemon_restart");
  assert.equal(recovered.body.tasks[0]?.state, "interrupted");
  assert.equal(recovered.body.workerRuns[0]?.state, "interrupted");
  assert.equal(recovered.body.workerRuns[0]?.failureReason, "daemon_restart");
  assert.ok(recovered.body.workerRuns[0]?.finishedAt);

  const recoveryEvent = recovered.body.events.at(-1);
  assert.equal(recoveryEvent?.type, "mission.interrupted");
  assert.equal(recoveryEvent?.payload.recovery, true);
  assert.equal(recoveryEvent?.payload.reason, "daemon_restart");
  assertMissionSequence(recovered.body.events);

  const untouched = await getJson<MissionDetail>(
    `${url}/api/missions/${completed.id}`,
  );
  assert.equal(untouched.body.mission.state, "completed");
  assert.equal(
    untouched.body.events.filter(
      (event) => event.type === "mission.interrupted",
    ).length,
    0,
  );
});

test("crash recovery is idempotent when the Daemon restarts again with no in-flight work", async (t) => {
  const root = await makeTempDir("crash-recovery-twice");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");

  const seed = new RuntimeStore({ path: stateDbPath });
  seed.createMission({
    id: "mission-inflight",
    projectId: "project-1",
    objective: "Interrupted once",
    mode: "solo",
    squadId: "squad-1",
    leaderAgentId: "solo-engineer",
  });
  seed.close();

  const first = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  assert.equal(first.recovery.missions, 1);
  const firstDetail = first.store.getMissionDetail("mission-inflight");
  const firstEventCount = firstDetail?.events.length;
  await first.stop();

  const second = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => second.stop());
  assert.deepEqual(second.recovery, { missions: 0, tasks: 0, workerRuns: 0 });
  assert.equal(
    second.store.getMissionDetail("mission-inflight")?.events.length,
    firstEventCount,
  );
});

test("a second Daemon cannot steal an active runtime store or interrupt its in-flight work", async (t) => {
  const root = await makeTempDir("crash-owner-active");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");

  const first = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => first.stop());

  const mission = first.store.createMission({
    id: "mission-live",
    projectId: "project-live",
    objective: "Keep running while another Daemon boots",
    mode: "solo",
    squadId: "squad-live",
    leaderAgentId: "solo-engineer",
  });
  first.store.appendEvent({
    missionId: mission.id,
    type: "mission.created",
    payload: { projectId: mission.projectId },
  });
  first.store.updateMissionState(mission.id, "planning");
  first.store.updateMissionState(mission.id, "executing");
  const task = first.store.createTask({
    id: "task-live",
    missionId: mission.id,
    objective: mission.objective,
  });
  first.store.updateTaskState(task.id, "running");
  first.store.createWorkerRun({
    id: "worker-run-live",
    missionId: mission.id,
    taskId: task.id,
    agentId: "solo-engineer",
    harnessId: "claude",
  });

  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof DaemonAlreadyRunningError &&
      error.stateDbPath === canonicalPath(stateDbPath),
  );

  const untouched = first.store.getMissionDetail(mission.id);
  assert.ok(untouched);
  assert.equal(untouched.mission.state, "executing");
  assert.equal(untouched.tasks[0]?.state, "running");
  assert.equal(untouched.workerRuns[0]?.state, "running");
  assert.equal(
    untouched.events.filter((event) => event.type === "mission.interrupted")
      .length,
    0,
    "the active Daemon's work must not be marked interrupted",
  );

  // Closing the store releases SQLite's inode lock, and the next boot performs
  // real crash recovery.
  await first.stop();

  const second = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => second.stop());
  assert.deepEqual(second.recovery, {
    missions: 1,
    tasks: 1,
    workerRuns: 1,
  });
  assert.equal(second.store.getMission(mission.id)?.state, "interrupted");
});

test("concurrent Daemon starts against one runtime store produce exactly one winner", async (t) => {
  const root = await makeTempDir("crash-owner-race");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");

  // In-flight work already exists in the shared runtime store. Only the lock
  // winner may recover it; the loser must fail before touching a single row.
  const seed = new RuntimeStore({ path: stateDbPath });
  seed.createMission({
    id: "mission-race",
    projectId: "project-race",
    objective: "Survive concurrent Daemon starts",
    mode: "solo",
    squadId: "squad-race",
    leaderAgentId: "solo-engineer",
  });
  seed.close();

  const results = await Promise.allSettled([
    createDaemon({
      homeRepoPath,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    createDaemon({
      homeRepoPath,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
  ]);

  const fulfilled = results.filter(
    (result): result is PromiseFulfilledResult<KuroDaemon> =>
      result.status === "fulfilled",
  );
  const rejected = results.filter(
    (result): result is PromiseRejectedResult =>
      result.status === "rejected",
  );
  assert.equal(fulfilled.length, 1, "exactly one Daemon may own the runtime store");
  assert.equal(rejected.length, 1);
  assert.ok(
    rejected[0]?.reason instanceof DaemonAlreadyRunningError,
    "the loser must be blocked by DaemonAlreadyRunningError",
  );

  const winner = fulfilled[0]?.value;
  assert.ok(winner);
  t.after(() => winner.stop());

  const detail = winner.store.getMissionDetail("mission-race");
  assert.ok(detail);
  assert.equal(detail.mission.state, "interrupted");
  assert.equal(
    detail.events.filter((event) => event.type === "mission.interrupted")
      .length,
    1,
    "the losing Daemon must never run recovery against the shared store",
  );
});

test("the same runtime store reached through a symlink alias is rejected as already running", async (t) => {
  const root = await makeTempDir("crash-owner-symlink");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDirectory = path.join(root, ".kuro");
  const stateDbPath = path.join(stateDirectory, "state.db");

  const first = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => first.stop());

  const aliasDirectory = path.join(root, "state-alias");
  await symlink(stateDirectory, aliasDirectory, "dir");

  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath: path.join(aliasDirectory, "state.db"),
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof DaemonAlreadyRunningError &&
      error.stateDbPath === canonicalPath(stateDbPath),
  );
});

test("a SIGKILLed Daemon releases runtime ownership immediately and the next boot recovers its in-flight work", async (t) => {
  const root = await makeTempDir("crash-owner-sigkill");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const readyMarker = path.join(root, "child-ready.json");

  const child = spawn(
    process.execPath,
    [HOLD_STORE_FIXTURE, stateDbPath, readyMarker],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });

  let childStderr = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    childStderr = `${childStderr}${chunk.toString()}`;
  });
  const childExited = once(child, "exit");

  const ready = await Promise.race([
    waitFor(
      async () => {
        try {
          return JSON.parse(await readFile(readyMarker, "utf8")) as {
            missionId: string;
          };
        } catch {
          return null;
        }
      },
      { label: "the child Daemon to own the runtime store", timeoutMs: 30_000 },
    ),
    childExited.then(() => {
      throw new Error(
        `the child Daemon exited before taking ownership: ${childStderr}`,
      );
    }),
  ]);

  // While the child process holds the store, a second Daemon anywhere on the
  // machine is blocked by SQLite's kernel-level inode lock.
  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    DaemonAlreadyRunningError,
  );

  // SIGKILL leaves no chance for cleanup handlers: the OS kernel must release
  // the lock and leave no stale lock file behind.
  child.kill("SIGKILL");
  await childExited;

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());

  assert.deepEqual(daemon.recovery, {
    missions: 1,
    tasks: 1,
    workerRuns: 1,
  });

  const detail = daemon.store.getMissionDetail(ready.missionId);
  assert.ok(detail);
  assert.equal(detail.mission.state, "interrupted");
  assert.equal(detail.mission.failureReason, "daemon_restart");
  assert.equal(detail.tasks[0]?.state, "interrupted");
  assert.equal(detail.workerRuns[0]?.state, "interrupted");
  assert.equal(detail.workerRuns[0]?.failureReason, "daemon_restart");
  assert.ok(detail.workerRuns[0]?.finishedAt);
});

test("a bind failure after ownership acquisition releases the runtime store", async (t) => {
  const root = await makeTempDir("crash-owner-bind-failure");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");

  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => blocker.close());
  const address = blocker.address();
  assert.ok(address && typeof address !== "string");

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    host: "127.0.0.1",
    port: address.port,
    adapters: [new FakeHarnessAdapter()],
  });

  await assert.rejects(daemon.start());

  const next = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => next.stop());
  assert.equal(next.paths.stateDbPath, stateDbPath);
  await access(stateDbPath);
});

test("a Daemon boot reclaims the worktree and branch of an interrupted Worker Run with no ChangeSet", async (t) => {
  const root = await makeTempDir("crash-reclaim-worktree");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root, "business-repo");

  const first = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  const { project } = await first.homeRepo.registerProject({
    name: "Reclaim Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  const mission = first.store.createMission({
    id: "mission-reclaim",
    projectId: project.id,
    objective: "Interrupted writable attempt",
    mode: "squad",
    squadId: project.squad,
    leaderAgentId: project.leader,
  });
  first.store.updateMissionState(mission.id, "planning");
  first.store.updateMissionState(mission.id, "executing");
  const task = first.store.createTask({
    id: "task-reclaim",
    missionId: mission.id,
    objective: mission.objective,
  });
  first.store.updateTaskState(task.id, "running");
  const workerRun = first.store.createWorkerRun({
    id: "worker-run-reclaim",
    missionId: mission.id,
    taskId: task.id,
    agentId: "coder",
    harnessId: "codex",
    permissionMode: "workspace-write",
  });
  const provision = await first.worktrees.provision({
    repoPath: businessRepo,
    missionId: mission.id,
    workerRunId: workerRun.id,
  });
  first.store.setWorkerRunWorkspace(workerRun.id, {
    worktreePath: provision.worktreePath,
    branch: provision.branch,
  });
  await first.stop();

  // The killed Daemon left both the checkout and the branch behind.
  await access(provision.worktreePath);
  assert.ok(
    (await runGit(businessRepo, ["branch", "--format=%(refname:short)"]))
      .split("\n")
      .includes(provision.branch),
  );

  const second = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => second.stop());

  assert.deepEqual(second.recovery, {
    missions: 1,
    tasks: 1,
    workerRuns: 1,
  });
  const recovered = second.store.getWorkerRun(workerRun.id);
  assert.equal(recovered?.state, "interrupted");
  assert.equal(recovered?.worktreePath, provision.worktreePath);
  assert.equal(
    await access(provision.worktreePath).then(() => true).catch(() => false),
    false,
    "the abandoned checkout must be removed",
  );
  assert.equal(
    (await runGit(businessRepo, ["branch", "--format=%(refname:short)"]))
      .split("\n")
      .includes(provision.branch),
    false,
    "the abandoned branch must be deleted",
  );
});

test("a crash during the setup hook still lets the next boot reclaim the checkout, its Git registration, and the branch", async (t) => {
  const root = await makeTempDir("crash-during-setup");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const worktreesRoot = path.join(root, "worktrees");
  const businessRepo = await makeGitRepository(root, "business-repo");
  const markerPath = path.join(root, "hook-ran");
  const hookPidPath = path.join(root, "hook.pid");
  const readyPath = path.join(root, "ready.json");
  const fixture = path.join(
    import.meta.dirname,
    "fixtures",
    "provisionUntilSetupHook.ts",
  );

  const child = spawn(
    process.execPath,
    [
      fixture,
      homeRepoPath,
      stateDbPath,
      worktreesRoot,
      businessRepo,
      markerPath,
      hookPidPath,
      readyPath,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let childStderr = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    childStderr = `${childStderr}${chunk.toString()}`;
  });
  const childExited = once(child, "exit");

  let message = "";
  const ready = await Promise.race([
    waitFor(
      async () => {
        try {
          return JSON.parse(await readFile(readyPath, "utf8")) as {
            workerRunId: string;
            worktreePath: string;
            branch: string;
          };
        } catch {
          return null;
        }
      },
      { label: "the child Daemon to crash mid-setup", timeoutMs: 30_000 },
    ),
    childExited.then(() => {
      throw new Error(`the child exited before readiness: ${childStderr}`);
    }),
  ]).catch((error: unknown) => {
    message = error instanceof Error ? error.message : String(error);
    return null;
  });
  assert.ok(ready, message);

  const hookPid = Number.parseInt((await readFile(hookPidPath, "utf8")).trim(), 10);
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    try {
      process.kill(hookPid, "SIGKILL");
    } catch {
      // The hook already exited.
    }
  });
  assert.ok(Number.isInteger(hookPid) && hookPid > 0);

  // Git really created the checkout and the branch BEFORE the crash: the hook
  // is still blocked, and the registration is visible in the repository.
  await access(ready.worktreePath);
  const branchesBefore = (
    await runGit(businessRepo, ["branch", "--format=%(refname:short)"])
  )
    .split("\n")
    .filter((line) => line.length > 0);
  assert.ok(branchesBefore.includes(ready.branch));
  assert.match(
    await runGit(businessRepo, ["worktree", "list", "--porcelain"]),
    new RegExp(ready.worktreePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );

  // Simulate an abrupt crash in the middle of the setup hook.
  child.kill("SIGKILL");
  await childExited;

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    worktreesRoot,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());

  assert.deepEqual(daemon.recovery, {
    missions: 1,
    tasks: 1,
    workerRuns: 1,
  });
  assert.equal(daemon.store.getWorkerRun(ready.workerRunId)?.state, "interrupted");
  assert.equal(
    daemon.store.getChangeSetByWorkerRun(ready.workerRunId),
    null,
    "a crash mid-setup never produced a ChangeSet",
  );
  assert.equal(
    await access(ready.worktreePath).then(() => true).catch(() => false),
    false,
    "the interrupted checkout must be removed",
  );
  assert.equal(
    (
      await runGit(businessRepo, ["branch", "--format=%(refname:short)"])
    )
      .split("\n")
      .includes(ready.branch),
    false,
    "the undelivered branch must be deleted",
  );
  assert.doesNotMatch(
    await runGit(businessRepo, ["worktree", "list", "--porcelain"]),
    new RegExp(ready.worktreePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    "the Git worktree registration must be gone",
  );
});
