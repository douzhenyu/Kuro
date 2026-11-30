import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type {
  HarnessStreamEvent,
  MissionDetail,
  MissionRecord,
} from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { DaemonShuttingDownError } from "../src/missionRunner.ts";
import { RuntimeStore } from "../src/store.ts";
import {
  assertMissionSequence,
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  readMissionSse,
  removeDir,
  repositoryFingerprint,
  waitFor,
} from "./helpers.ts";

async function setup(
  t: TestContext,
  options: { events?: HarnessStreamEvent[]; adapters?: FakeHarnessAdapter[] } = {},
) {
  const root = await makeTempDir("mission");
  t.after(() => removeDir(root));
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters:
      options.adapters ??
      [new FakeHarnessAdapter({ events: options.events, delayMs: 15 })],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  const businessRepo = await makeGitRepository(root);
  const before = await repositoryFingerprint(businessRepo);
  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Mission Project",
    path: businessRepo,
  });
  assert.equal(project.status, 201);
  return {
    daemon,
    url,
    businessRepo,
    businessBefore: before,
    projectId: project.body.id,
  };
}

test("running a single-turn Solo Mission transitions created -> planning -> executing -> completed, streams SSE, and persists events", async (t) => {
  const { daemon, url, businessRepo, businessBefore, projectId } =
    await setup(t);

  const started = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions`,
    { projectId, objective: "Add a health check endpoint" },
  );
  assert.equal(started.status, 202);
  assert.equal(started.body.mission.state, "created");
  assert.equal(started.body.mission.mode, "solo");
  assert.equal(started.body.mission.leaderAgentId, "solo-engineer");

  const missionId = started.body.mission.id;
  const stream = await readMissionSse(
    `${url}/api/missions/${missionId}/events`,
  );
  assert.equal(stream.status, 200);
  assert.match(stream.contentType ?? "", /text\/event-stream/);

  const streamedTypes = stream.events.map((event) => event.type);
  for (const expected of [
    "mission.created",
    "mission.state_changed",
    "task.created",
    "worker_run.started",
    "harness.output",
    "harness.tool",
    "harness.token_usage",
    "worker_run.completed",
    "mission.completed",
  ]) {
    assert.ok(
      streamedTypes.includes(expected as never),
      `SSE must stream ${expected}`,
    );
  }
  assertMissionSequence(stream.events);

  const transitions = stream.events
    .filter((event) => event.type === "mission.state_changed")
    .map((event) => `${event.payload.from}->${event.payload.to}`);
  assert.deepEqual(transitions, [
    "created->planning",
    "planning->executing",
    "executing->completed",
  ]);
  assert.equal(
    stream.events.at(-1)?.type,
    "mission.completed",
    "the side-channel closes after the terminal Mission event",
  );

  const detail = await getJson<MissionDetail>(
    `${url}/api/missions/${missionId}`,
  );
  assert.equal(detail.status, 200);
  assert.equal(detail.body.mission.state, "completed");
  assert.ok(detail.body.mission.completedAt);
  assert.equal(detail.body.mission.failureReason, null);
  assert.equal(detail.body.tasks.length, 1);
  assert.equal(detail.body.tasks[0]?.state, "completed");
  assert.equal(detail.body.workerRuns.length, 1);
  assert.equal(detail.body.workerRuns[0]?.state, "completed");
  assert.equal(detail.body.workerRuns[0]?.agentId, "solo-engineer");
  assert.equal(detail.body.workerRuns[0]?.harnessId, "claude");
  assert.ok(detail.body.workerRuns[0]?.finishedAt);

  assert.equal(detail.body.events.length, stream.events.length);
  assertMissionSequence(detail.body.events);
  assert.deepEqual(
    detail.body.events.map((event) => event.sequence),
    stream.events.map((event) => event.sequence),
    "streamed events are exactly the persisted events",
  );

  // Reconnecting replays the authoritative persisted stream.
  const replay = await readMissionSse(
    `${url}/api/missions/${missionId}/events?after=0`,
  );
  assert.deepEqual(
    replay.events.map((event) => event.sequence),
    detail.body.events.map((event) => event.sequence),
  );

  // A Mission must never write to the target business repository.
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
  assert.ok(await daemon.homeRepo.headCommit());
});

test("a failing Harness Run marks the Worker Run, Task, and Mission failed with persisted evidence", async (t) => {
  const { url, businessRepo, businessBefore, projectId } = await setup(t, {
    events: [
      { type: "output", text: "Trying the change.\n" },
      { type: "failed", reason: "compile error in src.ts" },
    ],
  });

  const started = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions`,
    { projectId, objective: "Break the build" },
  );
  assert.equal(started.status, 202);
  const missionId = started.body.mission.id;

  const detail = await waitFor(
    async () => {
      const response = await getJson<MissionDetail>(
        `${url}/api/missions/${missionId}`,
      );
      const state = response.body.mission.state;
      return state === "failed" || state === "completed"
        ? response.body
        : null;
    },
    { label: "terminal Mission state" },
  );

  assert.equal(detail.mission.state, "failed");
  assert.equal(detail.mission.failureReason, "compile error in src.ts");
  assert.equal(detail.tasks[0]?.state, "failed");
  assert.equal(detail.workerRuns[0]?.state, "failed");
  assert.equal(
    detail.workerRuns[0]?.failureReason,
    "compile error in src.ts",
  );

  const types = detail.events.map((event) => event.type);
  assert.ok(types.includes("worker_run.failed"));
  assert.ok(types.includes("mission.failed"));
  assertMissionSequence(detail.events);
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

/**
 * Fails only the `completed` Mission transition with a real SQLite trigger, so
 * the real `RuntimeStore` transaction — not a mocked method — rolls back after
 * the Task and Worker Run rows inside it were already updated.
 */
function installCompletionFailureTrigger(stateDbPath: string): void {
  // Opening and closing a store creates the real schema the trigger attaches to.
  new RuntimeStore({ path: stateDbPath }).close();
  const sqlite = new DatabaseSync(stateDbPath);
  try {
    sqlite.exec(`
      CREATE TRIGGER fail_mission_complete
      BEFORE UPDATE ON missions
      WHEN NEW.state = 'completed'
      BEGIN
        SELECT RAISE(ABORT, 'simulated commit failure');
      END;
    `);
  } finally {
    sqlite.close();
  }
}

test("a completion transaction that rolls back still fails Mission, Task, and Worker Run", async (t) => {
  const root = await makeTempDir("mission-rollback");
  t.after(() => removeDir(root));
  const stateDbPath = path.join(root, ".kuro", "state.db");
  installCompletionFailureTrigger(stateDbPath);

  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter({ delayMs: 15 })],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  const businessRepo = await makeGitRepository(root);
  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Rollback Project",
    path: businessRepo,
  });
  assert.equal(project.status, 201);
  const projectId = project.body.id;

  const started = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions`,
    { projectId, objective: "Complete then lose the commit" },
  );
  assert.equal(started.status, 202);
  const missionId = started.body.mission.id;

  const detail = await waitFor(
    async () => {
      const response = await getJson<MissionDetail>(
        `${url}/api/missions/${missionId}`,
      );
      const state = response.body.mission.state;
      return state === "failed" || state === "completed"
        ? response.body
        : null;
    },
    { label: "failed Mission after a rolled-back completion" },
  );

  assert.equal(detail.mission.state, "failed");
  assert.match(detail.mission.failureReason ?? "", /simulated commit failure/);
  assert.equal(
    detail.tasks[0]?.state,
    "failed",
    "a Task the rollback returned to pending must still be failed",
  );
  assert.equal(
    detail.workerRuns[0]?.state,
    "failed",
    "a Worker Run the rollback returned to running must still be failed",
  );

  const types = detail.events.map((event) => event.type);
  assert.ok(types.includes("worker_run.failed"));
  assert.ok(types.includes("task.state_changed"));
  assert.ok(types.includes("mission.failed"));
  assertMissionSequence(detail.events);
});

test("a Mission fails cleanly when the Agent's Harness has no installed adapter", async (t) => {
  const { url, projectId } = await setup(t, { adapters: [] });

  const started = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions`,
    { projectId, objective: "Use an unavailable Harness" },
  );
  assert.equal(started.status, 202);

  const detail = await waitFor(
    async () => {
      const response = await getJson<MissionDetail>(
        `${url}/api/missions/${started.body.mission.id}`,
      );
      return response.body.mission.state === "failed"
        ? response.body
        : null;
    },
    { label: "failed Mission" },
  );

  assert.match(
    detail.mission.failureReason ?? "",
    /Harness is not installed or has no adapter: claude/,
  );
  assert.equal(detail.tasks[0]?.state, "failed");
  assert.equal(detail.workerRuns.length, 0);
});

test("Mission requests are Zod-validated and unknown Projects are rejected", async (t) => {
  const { url, projectId } = await setup(t);

  const invalid = await postJson<{ error: { code: string } }>(
    `${url}/api/missions`,
    { projectId, objective: "   " },
  );
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, "validation_error");

  const missing = await postJson<{ error: { code: string } }>(
    `${url}/api/missions`,
    { projectId: "unknown-project", objective: "Do something" },
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "project_not_found");

  const missions = await getJson<{ missions: unknown[] }>(
    `${url}/api/missions?projectId=${projectId}`,
  );
  assert.equal(missions.status, 200);
  assert.deepEqual(missions.body.missions, []);
});

test("Mission admission closes before the Daemon drains in-flight work", async (t) => {
  const { daemon, url, projectId } = await setup(t);

  // Shutdown begins by closing admission: no new Mission may register a Worker
  // Run while the Daemon is draining the ones it already owns.
  daemon.runner.beginShutdown();

  await assert.rejects(
    daemon.runner.start({ projectId, objective: "Too late" }),
    DaemonShuttingDownError,
  );

  const rejected = await postJson<{ error: { code: string } }>(
    `${url}/api/missions`,
    { projectId, objective: "Too late" },
  );
  assert.equal(rejected.status, 503);
  assert.equal(rejected.body.error.code, "daemon_shutting_down");

  // The drain keeps the same answer: admission never reopens, not even after
  // `stop()` has finished closing the runtime store.
  await daemon.stop();
  await assert.rejects(
    daemon.runner.start({ projectId, objective: "After stop" }),
    DaemonShuttingDownError,
  );
});
