import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type {
  ContextSnapshotRecord,
  HandoffPacketRecord,
  MissionPinRecord,
  MissionRecord,
  MissionTurnRecord,
  MissionTurnResult,
} from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  repositoryFingerprint,
  waitFor,
} from "./helpers.ts";

interface Setup {
  daemon: Awaited<ReturnType<typeof createDaemon>>;
  url: string;
  projectId: string;
  businessRepo: string;
  claude: FakeHarnessAdapter;
  codex: FakeHarnessAdapter;
}

async function setup(t: TestContext): Promise<Setup> {
  const root = await makeTempDir("continuity");
  t.after(() => removeDir(root));
  const claude = new FakeHarnessAdapter({
    id: "claude",
    sessionId: "claude-session-1",
  });
  const codex = new FakeHarnessAdapter({ id: "codex" });
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [claude, codex],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  const businessRepo = await makeGitRepository(root);
  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Continuity Project",
    path: businessRepo,
  });
  assert.equal(project.status, 201);
  return {
    daemon,
    url,
    projectId: project.body.id,
    businessRepo,
    claude,
    codex,
  };
}

async function startCompletedMission(
  url: string,
  projectId: string,
  objective = "Add a health check endpoint",
): Promise<MissionRecord> {
  const started = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions`,
    { projectId, objective },
  );
  assert.equal(started.status, 202);
  return waitFor(
    async () => {
      const detail = await getJson<{ mission: MissionRecord }>(
        `${url}/api/missions/${started.body.mission.id}`,
      );
      return detail.body.mission.state === "completed" ||
        detail.body.mission.state === "failed"
        ? detail.body.mission
        : null;
    },
    { label: "completed Mission" },
  );
}

async function followUp(
  url: string,
  missionId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: MissionTurnResult }> {
  return postJson<MissionTurnResult>(
    `${url}/api/missions/${missionId}/turns`,
    body,
  );
}

test("a same-Harness follow-up resumes the native session while the Daemon persists the full canonical transcript and Context Snapshots", async (t) => {
  const { daemon, url, projectId, businessRepo, claude } = await setup(t);
  const before = await repositoryFingerprint(businessRepo);
  const habitsBefore = (await daemon.homeRepo.listHabits()).map(
    (habit) => habit.id,
  );

  const mission = await startCompletedMission(url, projectId);
  assert.equal(mission.state, "completed");

  const result = await followUp(url, mission.id, {
    message: "Also cover the empty payload path.",
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.resumeMode, "native_resume");
  assert.equal(result.body.fallback, false);
  assert.equal(result.body.failure, null);
  assert.equal(result.body.handoffPacket, null);

  assert.equal(claude.requests.length, 2);
  assert.equal(claude.requests[0]?.continuity?.mode, "fresh");
  const resumed = claude.requests[1];
  assert.ok(resumed);
  assert.equal(resumed.continuity?.mode, "native_resume");
  assert.equal(resumed.continuity?.nativeSessionId, "claude-session-1");
  assert.match(resumed.contextPrompt ?? "", /## Recent canonical turns/);
  assert.match(resumed.contextPrompt ?? "", /## Current request/);

  const turns = await getJson<{ turns: MissionTurnRecord[] }>(
    `${url}/api/missions/${mission.id}/turns`,
  );
  assert.equal(turns.status, 200);
  assert.deepEqual(
    turns.body.turns.map((turn) => turn.role),
    ["user", "assistant", "user", "assistant"],
  );
  assert.deepEqual(
    turns.body.turns.map((turn) => turn.turnIndex),
    [1, 2, 3, 4],
  );
  assert.equal(turns.body.turns[0]?.content, "Add a health check endpoint");
  assert.equal(turns.body.turns[1]?.nativeSessionId, "claude-session-1");
  assert.equal(turns.body.turns[3]?.resumeMode, "native_resume");

  const snapshots = await getJson<{ snapshots: ContextSnapshotRecord[] }>(
    `${url}/api/missions/${mission.id}/context-snapshots`,
  );
  assert.equal(snapshots.status, 200);
  assert.deepEqual(
    snapshots.body.snapshots.map((snapshot) => snapshot.scope),
    ["worker_run", "leader_turn"],
  );

  const workerSnapshot = snapshots.body.snapshots[0];
  assert.ok(workerSnapshot);
  assert.equal(workerSnapshot.homeCommit, await daemon.homeRepo.headCommit());
  assert.ok(workerSnapshot.includedRuleIds.length > 0);
  assert.ok(Array.isArray(workerSnapshot.excludedRuleIds));
  assert.deepEqual(workerSnapshot.skillVersions, {});
  assert.ok(workerSnapshot.tokenEstimate > 0);
  assert.match(workerSnapshot.contentHash, /^[0-9a-f]{16}$/);
  assert.match(workerSnapshot.staticPrefixHash, /^[0-9a-f]{16}$/);
  assert.match(
    workerSnapshot.prompt,
    /# Agent role: Implements focused changes end-to-end/,
  );
  assert.equal(workerSnapshot.workerRunId !== null, true);
  assert.equal(workerSnapshot.turnId, turns.body.turns[0]?.id);

  const leaderSnapshot = snapshots.body.snapshots[1];
  assert.ok(leaderSnapshot);
  assert.equal(leaderSnapshot.turnId, turns.body.turns[2]?.id);
  assert.equal(leaderSnapshot.workerRunId, null);
  // Identical Agent role and Habits => identical cache-friendly static prefix,
  // even though the volatile suffix grew between the two turns.
  assert.equal(leaderSnapshot.staticPrefixHash, workerSnapshot.staticPrefixHash);
  assert.notEqual(leaderSnapshot.contentHash, workerSnapshot.contentHash);

  const byId = await getJson<{ snapshot: ContextSnapshotRecord }>(
    `${url}/api/missions/${mission.id}/context-snapshots/${leaderSnapshot.id}`,
  );
  assert.equal(byId.status, 200);
  assert.equal(byId.body.snapshot.contentHash, leaderSnapshot.contentHash);

  // Context compilation never mutates the Home Repo or the business repository.
  assert.deepEqual(
    (await daemon.homeRepo.listHabits()).map((habit) => habit.id),
    habitsBefore,
  );
  assert.deepEqual(await repositoryFingerprint(businessRepo), before);
});

test("switching Harnesses mid-Mission injects a Handoff Packet with the Mission Brief and every Pin", async (t) => {
  const { daemon, url, projectId, businessRepo, claude, codex } = await setup(t);
  const before = await repositoryFingerprint(businessRepo);
  const mission = await startCompletedMission(url, projectId);

  const pinned = await followUp(url, mission.id, {
    message:
      "Never touch the legacy auth module; always add a regression test before changing it.",
  });
  assert.equal(pinned.status, 200);
  assert.equal(pinned.body.resumeMode, "native_resume");

  const pins = await getJson<{ pins: MissionPinRecord[] }>(
    `${url}/api/missions/${mission.id}/pins`,
  );
  assert.equal(pins.status, 200);
  assert.equal(pins.body.pins.length, 1);
  assert.equal(pins.body.pins[0]?.origin, "auto");
  assert.match(pins.body.pins[0]?.text ?? "", /Never touch the legacy auth module/);
  assert.equal(
    pins.body.pins[0]?.sourceTurnId,
    pinned.body.turn.id,
    "a silently extracted Pin records the turn it came from",
  );

  const switched = await followUp(url, mission.id, {
    message: "Now implement the handler on the new runtime.",
    harnessId: "codex",
  });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.resumeMode, "handoff");
  assert.equal(switched.body.fallback, false);

  const packet = switched.body.handoffPacket;
  assert.ok(packet);
  assert.equal(packet.reason, "harness_switch");
  assert.equal(packet.fromHarness, "claude");
  assert.equal(packet.toHarness, "codex");
  assert.equal(packet.pins.length, 1);
  assert.equal(packet.pins[0]?.text, pins.body.pins[0]?.text);
  assert.equal(packet.brief.goal, "Add a health check endpoint");
  assert.ok(packet.includedHabitIds.length > 0);
  assert.match(packet.prompt, /## Handoff Packet/);
  assert.match(packet.prompt, /Never touch the legacy auth module/);
  assert.match(packet.prompt, /Goal: Add a health check endpoint/);
  assert.equal(packet.totalTokens, switched.body.contextSnapshot.tokenEstimate);

  const codexRequest = codex.requests.at(-1);
  assert.ok(codexRequest);
  assert.equal(codexRequest.continuity?.mode, "handoff");
  assert.equal(codexRequest.continuity?.handoffPacketId, packet.id);
  assert.match(codexRequest.contextPrompt ?? "", /## Handoff Packet/);

  const packets = await getJson<{ handoffPackets: HandoffPacketRecord[] }>(
    `${url}/api/missions/${mission.id}/handoff-packets`,
  );
  assert.equal(packets.status, 200);
  assert.deepEqual(
    packets.body.handoffPackets.map((item) => item.id),
    [packet.id],
  );

  // Manual curation: add, lock, and remove a Pin over HTTP without any modal.
  const added = await postJson<{ pin: MissionPinRecord }>(
    `${url}/api/missions/${mission.id}/pins`,
    { text: "Always keep the public API backwards compatible", locked: false },
  );
  assert.equal(added.status, 201);
  assert.equal(added.body.pin.origin, "manual");
  assert.equal(added.body.pin.locked, false);

  const locked = await fetch(
    `${url}/api/missions/${mission.id}/pins/${added.body.pin.id}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ locked: true }),
    },
  );
  assert.equal(locked.status, 200);
  const lockedBody = (await locked.json()) as { pin: MissionPinRecord };
  assert.equal(lockedBody.pin.locked, true);

  const removed = await fetch(
    `${url}/api/missions/${mission.id}/pins/${added.body.pin.id}`,
    { method: "DELETE" },
  );
  assert.equal(removed.status, 200);

  const remaining = await getJson<{ pins: MissionPinRecord[] }>(
    `${url}/api/missions/${mission.id}/pins`,
  );
  assert.equal(remaining.body.pins.length, 1);

  const brief = await getJson<{
    brief: { goal: string; settledDecisions: string[] };
  }>(`${url}/api/missions/${mission.id}/brief`);
  assert.equal(brief.status, 200);
  assert.equal(brief.body.brief.goal, "Add a health check endpoint");
  assert.ok(
    brief.body.brief.settledDecisions.some((decision) =>
      decision.includes("legacy auth module"),
    ),
  );

  assert.deepEqual(await repositoryFingerprint(businessRepo), before);
  assert.equal(claude.requests.length, 2);
});

test("a failed native resume falls back to a Handoff Packet without losing the turn", async (t) => {
  const root = await makeTempDir("continuity-resume-failure");
  t.after(() => removeDir(root));
  const claude = new FakeHarnessAdapter({
    id: "claude",
    sessionId: "claude-session-broken",
    resumeFailureOnce: true,
  });
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [claude],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  const businessRepo = await makeGitRepository(root);
  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Resume Failure Project",
    path: businessRepo,
  });
  const mission = await startCompletedMission(url, project.body.id);

  const result = await followUp(url, mission.id, {
    message: "Continue after the broken session.",
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.fallback, true);
  assert.equal(result.body.resumeMode, "handoff");
  assert.equal(result.body.failure, null);
  assert.equal(result.body.handoffPacket?.reason, "resume_failure");
  assert.ok(result.body.assistantTurn.content.includes("Reading the Project"));

  assert.deepEqual(
    claude.requests.map((request) => request.continuity?.mode),
    ["fresh", "native_resume", "handoff"],
  );
  assert.equal(
    claude.requests[2]?.continuity?.nativeSessionId,
    null,
    "the broken native handle is never reused",
  );

  const snapshots = await getJson<{ snapshots: ContextSnapshotRecord[] }>(
    `${url}/api/missions/${mission.id}/context-snapshots`,
  );
  assert.deepEqual(
    snapshots.body.snapshots.map((snapshot) => snapshot.scope),
    ["worker_run", "leader_turn", "leader_turn"],
  );
});

test("follow-up turns are validated and unknown Missions are rejected", async (t) => {
  const { url, projectId } = await setup(t);
  const mission = await startCompletedMission(url, projectId);

  const blank = await postJson<{ error: { code: string } }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "   " },
  );
  assert.equal(blank.status, 400);
  assert.equal(blank.body.error.code, "validation_error");

  const missing = await postJson<{ error: { code: string } }>(
    `${url}/api/missions/does-not-exist/turns`,
    { message: "Continue" },
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "mission_not_found");

  const snapshots = await getJson<{ error: { code: string } }>(
    `${url}/api/missions/does-not-exist/context-snapshots`,
  );
  assert.equal(snapshots.status, 404);
  assert.equal(snapshots.body.error.code, "mission_not_found");
});
