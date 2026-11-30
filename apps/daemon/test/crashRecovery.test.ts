import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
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
import { RuntimeStore } from "../src/store.ts";
import {
  assertMissionSequence,
  getJson,
  makeTempDir,
  removeDir,
} from "./helpers.ts";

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
  const root = await makeTempDir("crash-lock-active");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const lockPath = `${stateDbPath}.lock`;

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
  await access(lockPath);

  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof DaemonAlreadyRunningError && error.pid === process.pid,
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

  // Stopping releases the lock, and the next boot performs real crash recovery.
  await first.stop();
  await assert.rejects(access(lockPath), /ENOENT/);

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

test("a stale lockfile from a dead PID is reclaimed and in-flight work is recovered", async (t) => {
  const root = await makeTempDir("crash-lock-stale");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const lockPath = `${stateDbPath}.lock`;

  const exited = spawn(process.execPath, ["-e", "process.exit(0)"], {
    stdio: "ignore",
  });
  const deadPid = exited.pid;
  assert.ok(deadPid);
  await once(exited, "exit");

  const seed = new RuntimeStore({ path: stateDbPath });
  seed.createMission({
    id: "mission-stale-lock",
    projectId: "project-1",
    objective: "Recover me",
    mode: "solo",
    squadId: "squad-1",
    leaderAgentId: "solo-engineer",
  });
  seed.close();

  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(
    lockPath,
    JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString() }),
    "utf8",
  );

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());

  assert.deepEqual(daemon.recovery, {
    missions: 1,
    tasks: 0,
    workerRuns: 0,
  });
  assert.equal(
    daemon.store.getMission("mission-stale-lock")?.state,
    "interrupted",
  );
  const reclaimed = JSON.parse(await readFile(lockPath, "utf8")) as {
    pid: number;
    startedAt: string;
  };
  assert.equal(reclaimed.pid, process.pid);
  assert.match(reclaimed.startedAt, /^\d{4}-\d{2}-\d{2}T/);

  await daemon.stop();
  await assert.rejects(access(lockPath), /ENOENT/);
});

test("a corrupt lockfile is treated as stale and reclaimed", async (t) => {
  const root = await makeTempDir("crash-lock-corrupt");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const lockPath = `${stateDbPath}.lock`;

  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, "this is not json", "utf8");

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());

  const owner = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number };
  assert.equal(owner.pid, process.pid);
});

test("concurrent Daemon starts against one runtime store produce exactly one winner", async (t) => {
  const root = await makeTempDir("crash-lock-race");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const lockPath = `${stateDbPath}.lock`;

  // In-flight work already exists in the shared runtime store. Only the lock
  // winner may recover it; the loser must fail before opening SQLite.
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

  await winner.stop();
  await assert.rejects(access(lockPath), /ENOENT/);
});

test("the same runtime store reached through a symlink alias is rejected as already running", async (t) => {
  const root = await makeTempDir("crash-lock-symlink");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDirectory = path.join(root, ".kuro");
  await mkdir(stateDirectory, { recursive: true });

  const aliasDirectory = path.join(root, "state-alias");
  await symlink(stateDirectory, aliasDirectory, "dir");

  const first = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(stateDirectory, "state.db"),
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => first.stop());

  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath: path.join(aliasDirectory, "state.db"),
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof DaemonAlreadyRunningError && error.pid === process.pid,
  );

  await access(`${path.join(stateDirectory, "state.db")}.lock`);
});

test("a bind failure after lock acquisition releases the Daemon lock", async (t) => {
  const root = await makeTempDir("crash-lock-bind-failure");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const lockPath = `${stateDbPath}.lock`;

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
  await assert.rejects(
    access(lockPath),
    /ENOENT/,
    "a failed bind must release runtime ownership",
  );
});
