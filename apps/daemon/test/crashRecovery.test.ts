import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { MissionDetail } from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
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
