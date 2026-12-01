import assert from "node:assert/strict";
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  HarnessCapabilities,
  HarnessRunRequest,
  MissionDetail,
  MissionEvent,
  MissionRecord,
} from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  waitFor,
} from "./helpers.ts";

type RunScript = (
  request: HarnessRunRequest,
  context: { signal: AbortSignal | undefined },
) => void | Promise<void>;

interface SetupOptions {
  codex?: RunScript;
  codexCapabilities?: Partial<HarnessCapabilities>;
  leader?: RunScript;
  leaderCapabilities?: Partial<HarnessCapabilities>;
}

async function setup(t: TestContext, options: SetupOptions = {}) {
  const root = await makeTempDir("intervention");
  const businessRepo = await makeGitRepository(root, "intervention-repo");
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    defaultWorkerTimeoutMs: 5_000,
    adapters: [
      new FakeHarnessAdapter({
        id: "claude",
        ...(options.leaderCapabilities
          ? { capabilities: options.leaderCapabilities }
          : {}),
        onRun: options.leader ?? (async () => {}),
      }),
      new FakeHarnessAdapter({
        id: "codex",
        ...(options.codexCapabilities
          ? { capabilities: options.codexCapabilities }
          : {}),
        onRun: options.codex ?? (async () => {}),
      }),
      new FakeHarnessAdapter({ id: "opencode", onRun: async () => {} }),
    ],
    externalSkillsDirs: [],
  });
  t.after(async () => {
    await daemon.stop();
    await removeDir(root);
  });
  const { url } = await daemon.start();
  const project = await postJson<{ id: string; squad: string }>(
    `${url}/api/projects`,
    {
      name: "Intervention Project",
      path: businessRepo,
      squadId: "starter-squad",
    },
  );
  assert.equal(project.status, 201);
  return { daemon, url, root, businessRepo, projectId: project.body.id };
}

/** Creates a Squad Mission already in `executing`, ready for dispatch. */
function executingMission(
  daemon: KuroDaemon,
  projectId: string,
  objective: string,
  id: string,
): MissionRecord {
  const mission = daemon.store.createMission({
    id,
    projectId,
    objective,
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.updateMissionState(mission.id, "planning");
  return daemon.store.updateMissionState(mission.id, "executing");
}

async function dispatchToCoder(
  daemon: KuroDaemon,
  missionId: string,
  objective: string,
): Promise<string> {
  const view = await daemon.dispatch.dispatch(missionId, {
    objective,
    acceptanceCriteria: [],
    writeScope: [],
    dependsOn: [],
    agentId: "coder",
  });
  return view.workerRunId;
}

interface LiveSse {
  events: MissionEvent[];
  close: () => void;
}

/** Consumes a real SSE stream into a growing event buffer. */
function openSse(url: string): LiveSse {
  const controller = new AbortController();
  const events: MissionEvent[] = [];
  void (async () => {
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice("data:".length).trimStart())
            .join("\n");
          if (data) events.push(JSON.parse(data) as MissionEvent);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // Aborted once the test has observed what it needs.
    }
  })();
  return { events, close: () => controller.abort() };
}

function eventTypes(events: readonly MissionEvent[]): string[] {
  return events.map((event) => event.type);
}

test("a routine in-worktree test command is authorized without pausing or prompting", async (t) => {
  const outcomes: { autoApproved: boolean; decision: string }[] = [];
  const { daemon, projectId } = await setup(t, {
    codex: async (request) => {
      const outcome = await request.permissionGate?.authorize({
        kind: "command",
        action: "pnpm test",
        reason: "run the project tests",
      });
      assert.ok(outcome);
      outcomes.push({
        autoApproved: outcome.autoApproved,
        decision: outcome.decision,
      });
      await writeFile(path.join(request.projectPath, "tested.txt"), "ran tests\n");
    },
  });
  const mission = executingMission(daemon, projectId, "Run routine tests", "mission-permission-routine");
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Run pnpm test");
  await waitFor(
    async () => daemon.store.getWorkerRun(workerRunId)?.state === "completed" || null,
    { label: "the routine Worker Run to complete" },
  );
  assert.deepEqual(outcomes, [{ autoApproved: true, decision: "allow" }]);
  assert.equal(daemon.store.listPermissionRequests(mission.id).length, 0);
  assert.ok(daemon.store.getChangeSetByWorkerRun(workerRunId));
});

test("a dangerous action pauses the Worker Run, emits SSE, and resumes only when the user allows it", async (t) => {
  const gateCalls: string[] = [];
  const { daemon, url, projectId } = await setup(t, {
    codex: async (request) => {
      const outcome = await request.permissionGate?.authorize({
        kind: "command",
        action: "git push origin main",
        reason: "publish the worktree branch",
      });
      gateCalls.push(outcome?.decision ?? "missing-gate");
      if (outcome?.decision !== "allow") {
        throw new Error(`permission ${outcome?.decision ?? "missing"}`);
      }
      await writeFile(
        path.join(request.projectPath, "pushed.txt"),
        "published after explicit approval\n",
        "utf8",
      );
    },
  });
  const mission = executingMission(daemon, projectId, "Gate a dangerous action", "mission-permission-allow");
  const sse = openSse(`${url}/api/missions/${mission.id}/events`);
  t.after(() => sse.close());

  const workerRunId = await dispatchToCoder(daemon, mission.id, "Push the branch");
  const request = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "a pending permission request" },
  );
  await waitFor(
    async () =>
      sse.events.some((event) => event.type === "permission.requested") ||
      null,
    { label: "the SSE permission request" },
  );

  assert.equal(request.action, "git push origin main");
  assert.equal(request.state, "pending");
  assert.equal(gateCalls.length, 0, "the gate must still be waiting");
  const running = daemon.store.getWorkerRun(workerRunId);
  assert.equal(running?.state, "running");
  assert.equal(
    daemon.store.getChangeSetByWorkerRun(workerRunId),
    null,
    "no delivery may exist before authorization",
  );
  await assert.rejects(() => stat(path.join(running?.worktreePath ?? "", "pushed.txt")));

  const decision = await postJson<{ request: { state: string } }>(
    `${url}/api/missions/${mission.id}/permission-requests/${request.id}/decision`,
    { decision: "allow", note: "approved once" },
  );
  assert.equal(decision.status, 200);
  assert.equal(decision.body.request.state, "allowed");

  await waitFor(
    async () =>
      daemon.store.getWorkerRun(workerRunId)?.state === "completed" || null,
    { label: "the allowed Worker Run to complete" },
  );
  await waitFor(
    async () =>
      sse.events.some((event) => event.type === "worker_run.completed") ||
      null,
    { label: "the SSE completion" },
  );
  assert.deepEqual(gateCalls, ["allow"]);
  const changeSet = daemon.store.getChangeSetByWorkerRun(workerRunId);
  assert.ok(changeSet?.changedFiles.includes("pushed.txt"));
  assert.ok(eventTypes(sse.events).includes("permission.requested"));
  assert.ok(eventTypes(sse.events).includes("permission.decided"));
  // Permission gating is independent of dispatch-plan approval: the Mission was
  // already executing and never entered awaiting_approval.
  assert.equal(daemon.store.getMission(mission.id)?.state, "executing");
  assert.equal(daemon.store.listMissionPlans(mission.id).length, 0);
});

test("a denied dangerous action fails the Worker Run and records Friction without a delivery", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    codex: async (request) => {
      const outcome = await request.permissionGate?.authorize({
        kind: "command",
        action: "rm -rf build",
        reason: "clean the build directory",
      });
      if (outcome?.decision !== "allow") {
        throw new Error(`permission ${outcome?.decision ?? "missing"}`);
      }
      await writeFile(path.join(request.projectPath, "deleted.txt"), "should not exist\n");
    },
  });
  const mission = executingMission(daemon, projectId, "Deny a dangerous action", "mission-permission-deny");
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Clean the build");
  const request = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "a pending permission request" },
  );
  const decision = await postJson<{ request: { state: string } }>(
    `${url}/api/missions/${mission.id}/permission-requests/${request.id}/decision`,
    { decision: "deny", note: "not on my machine" },
  );
  assert.equal(decision.body.request.state, "denied");

  await waitFor(
    async () => {
      const run = daemon.store.getWorkerRun(workerRunId);
      return run && run.state !== "running" ? run : null;
    },
    { label: "the denied Worker Run to settle" },
  );
  const run = daemon.store.getWorkerRun(workerRunId);
  assert.equal(run?.state, "failed");
  assert.match(run?.failureReason ?? "", /permission deny/);
  assert.equal(daemon.store.getChangeSetByWorkerRun(workerRunId), null);
  const friction = daemon.store.listFriction(mission.id);
  assert.ok(friction.some((record) => record.kind === "worker_failed"));
  assert.equal(daemon.permissions.pendingFor(mission.id).length, 0);
  const second = await postJson(
    `${url}/api/missions/${mission.id}/permission-requests/${request.id}/decision`,
    { decision: "allow" },
  );
  assert.equal(second.status, 409, "a settled request cannot be decided twice");
});

test("a pending authorization request expires cleanly when the run is cancelled or the Daemon stops", async (t) => {
  const { daemon, projectId } = await setup(t, {
    codex: async (request) => {
      await request.permissionGate?.authorize({
        kind: "command",
        action: "git push origin main",
        reason: "publish",
      });
      await writeFile(path.join(request.projectPath, "never.txt"), "never\n");
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Expire a pending authorization",
    "mission-permission-expire",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Push the branch");
  const request = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "a pending permission request" },
  );

  daemon.permissions.abortAll("daemon_restart");
  daemon.dispatch.abortMission(mission.id, "daemon_restart");
  await daemon.dispatch.settled(mission.id);

  const settled = daemon.store.getPermissionRequest(mission.id, request.id);
  assert.equal(settled?.state, "expired");
  assert.match(settled?.decisionNote ?? "", /daemon_restart/);
  const events = daemon.store.listEvents(mission.id);
  const decided = events.find(
    (event) =>
      event.type === "permission.decided" &&
      event.payload.requestId === request.id,
  );
  assert.equal(decided?.payload.decision, "expired");
  assert.equal(daemon.store.getWorkerRun(workerRunId)?.state, "cancelled");
});

test("a live interjection steers a running Worker Run directly and synchronizes the Leader", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    codexCapabilities: { liveInterjection: true },
    codex: async (request) => {
      const iterator = request.interjections?.[Symbol.asyncIterator]();
      assert.ok(iterator, "a direct-steering run must receive a live pipe");
      const next = await iterator.next();
      assert.equal(next.done, false);
      await writeFile(
        path.join(request.projectPath, "interjection.txt"),
        `${next.value?.message ?? ""}\n`,
        "utf8",
      );
    },
  });
  const mission = executingMission(daemon, projectId, "Steer a Worker Run", "mission-interjection-direct");
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Write the original change");

  const response = await postJson<{
    strategy: string;
    deliveredLive: boolean;
    leaderNotified: boolean;
    intervention: { outcome: string; message: string };
  }>(`${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`, {
    workerRunId,
    message: "Use the existing helper instead",
  });
  assert.equal(response.status, 202);
  assert.equal(response.body.strategy, "direct");
  assert.equal(response.body.deliveredLive, true);
  assert.equal(response.body.leaderNotified, false);

  await waitFor(
    async () => daemon.store.getWorkerRun(workerRunId)?.state === "completed" || null,
    { label: "the steered Worker Run to complete" },
  );
  const changeSet = daemon.store.getChangeSetByWorkerRun(workerRunId);
  assert.ok(changeSet?.changedFiles.includes("interjection.txt"));

  const detail = daemon.store.getMissionDetail(mission.id) as MissionDetail;
  const intervention = detail.humanInterventions[0];
  assert.equal(intervention?.strategy, "direct");
  assert.equal(intervention?.outcome, "delivered");
  assert.equal(detail.friction.some((record) => record.kind === "human_intervention"), true);
  assert.ok(eventTypes(detail.events).includes("human.intervention"));
  assert.ok(eventTypes(detail.events).includes("human.intervention.applied"));
  assert.ok(eventTypes(detail.events).includes("leader.synchronized"));

  const noticeTurn = detail.events.find((event) => event.type === "leader.synchronized");
  assert.match(String(noticeTurn?.payload.notice), /Use the existing helper instead/);
  const turns = daemon.store.listMissionTurns(mission.id);
  assert.ok(
    turns.some((turn) => turn.content.includes("Use the existing helper instead")),
    "the Leader transcript must contain the synchronization notice",
  );
  const brief = daemon.store.getMissionBrief(mission.id);
  assert.ok(
    brief?.settledDecisions.some((decision) =>
      decision.includes("Use the existing helper instead"),
    ),
    "the Mission Brief must contain the synchronization notice",
  );
});

test("a queued capability completes the current turn before applying the interjection", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: true,
      gracefulCancel: true,
    },
    codex: async (request) => {
      if (request.objective.includes("Live user interjections")) {
        await writeFile(
          path.join(request.projectPath, "queued.txt"),
          `${request.objective.split("Live user interjections")[1] ?? ""}\n`,
          "utf8",
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      await writeFile(path.join(request.projectPath, "original.txt"), "original\n");
    },
  });
  const mission = executingMission(daemon, projectId, "Queue an interjection", "mission-interjection-queued");
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Write the original change");
  const response = await postJson<{
    strategy: string;
    deliveredLive: boolean;
  }>(`${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`, {
    workerRunId,
    message: "Also cover the edge case",
  });
  assert.equal(response.body.strategy, "queued");
  assert.equal(response.body.deliveredLive, false);

  await waitFor(
    async () => daemon.store.getWorkerRun(workerRunId)?.state === "completed" || null,
    { label: "the original attempt to complete" },
  );
  const followUp = await waitFor(
    async () => {
      const run = daemon.store
        .listWorkerRunsForTask(daemon.store.getWorkerRun(workerRunId)?.taskId ?? "")
        .at(-1);
      return run && run.id !== workerRunId && run.state === "completed" ? run : null;
    },
    { label: "the queued follow-up attempt" },
  );
  assert.equal(followUp.attempt, 2);
  const intervention = daemon.store.listHumanInterventions(mission.id)[0];
  assert.equal(intervention?.outcome, "queued");
  assert.equal(intervention?.resultingWorkerRunId, followUp.id);
  const changeSet = daemon.store.getChangeSetByWorkerRun(followUp.id);
  assert.ok(changeSet?.changedFiles.includes("queued.txt"));
  assert.match(
    changeSet?.patch ?? "",
    /Also cover the edge case/,
    "the follow-up delivery must carry the queued message",
  );
});

test("a stop-and-resume capability cancels the current attempt and resumes with the message", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: false,
      gracefulCancel: true,
    },
    codex: async (request, { signal }) => {
      if (request.objective.includes("Live user interjections")) {
        await writeFile(path.join(request.projectPath, "resumed.txt"), "resumed\n");
        return;
      }
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    },
  });
  const mission = executingMission(daemon, projectId, "Stop and resume a Worker Run", "mission-interjection-stop");
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Run forever");
  const response = await postJson<{ strategy: string; followUpWorkerRunId: string | null }>(
    `${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`,
    { workerRunId, message: "Stop and do this instead" },
  );
  assert.equal(response.body.strategy, "stop_and_resume");
  assert.ok(response.body.followUpWorkerRunId);
  assert.equal(daemon.store.getWorkerRun(workerRunId)?.state, "cancelled");
  await waitFor(
    async () =>
      daemon.store.getWorkerRun(response.body.followUpWorkerRunId ?? "")?.state ===
        "completed" || null,
    { label: "the resumed attempt to complete" },
  );
  const intervention = daemon.store.listHumanInterventions(mission.id)[0];
  assert.equal(intervention?.outcome, "resumed");
});

test("a cancel-and-redispatch capability cancels and starts a fresh attempt", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: false,
      gracefulCancel: false,
    },
    codex: async (request, { signal }) => {
      if (request.objective.includes("Live user interjections")) {
        await writeFile(path.join(request.projectPath, "redispatched.txt"), "fresh\n");
        return;
      }
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    },
  });
  const mission = executingMission(daemon, projectId, "Redispatch a Worker Run", "mission-interjection-redispatch");
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Run forever");
  const response = await postJson<{ strategy: string; followUpWorkerRunId: string | null }>(
    `${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`,
    { workerRunId, message: "Fresh attempt with the correction" },
  );
  assert.equal(response.body.strategy, "cancel_and_redispatch");
  assert.ok(response.body.followUpWorkerRunId);
  assert.equal(daemon.store.getWorkerRun(workerRunId)?.state, "cancelled");
  const followUp = await waitFor(
    async () => {
      const run = daemon.store.getWorkerRun(response.body.followUpWorkerRunId ?? "");
      return run?.state === "completed" ? run : null;
    },
    { label: "the redispatched attempt to complete" },
  );
  assert.equal(followUp.attempt, 2);
  assert.ok(daemon.store.getChangeSetByWorkerRun(followUp.id));
  const intervention = daemon.store.listHumanInterventions(mission.id)[0];
  assert.equal(intervention?.outcome, "redispatched");
});

/** A scripted Leader that drives the real Commander MCP endpoint. */
function commanderLeader(
  body: (
    tools: {
      call: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
    },
    request: HarnessRunRequest,
  ) => Promise<void>,
): RunScript {
  return async (request) => {
    const server = request.mcpServers?.[0];
    assert.ok(server, "a Squad Leader Session must receive the Commander endpoint");
    const client = new Client({ name: "fake-leader", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: server.headers ?? {} },
    });
    await client.connect(transport);
    try {
      await body(
        {
          async call(name, args = {}) {
            const result = (await client.callTool({
              name,
              arguments: args,
            })) as { content?: { type: string; text?: string }[]; isError?: boolean };
            const text = result.content?.find((entry) => entry.type === "text")?.text;
            if (result.isError) throw new Error(text ?? `Commander tool ${name} failed`);
            assert.ok(text, `Commander tool ${name} must return JSON text`);
            return JSON.parse(text) as unknown;
          },
        },
        request,
      );
    } finally {
      await client.close().catch(() => {
        // The transport may already be closed by the daemon.
      });
    }
  };
}

test("worker_message over the Commander MCP surface reaches a Worker Run and the live Leader Session", async (t) => {
  const observed: { leaderNotice?: string; dispatched?: string } = {};
  const { daemon, url, projectId } = await setup(t, {
    leaderCapabilities: { liveInterjection: true, mcpTools: true, sessionResume: true },
    codexCapabilities: { liveInterjection: true },
    leader: commanderLeader(async (tools, request) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Implement the delegated change",
        writeScope: ["leader-message.txt"],
        agentId: "coder",
        estimatedCostTier: "low",
      })) as { workerRunId: string };
      observed.dispatched = dispatched.workerRunId;
      await tools.call("worker_message", {
        workerRunId: dispatched.workerRunId,
        message: "Focus on the failing test first",
      });
      const iterator = request.interjections?.[Symbol.asyncIterator]();
      assert.ok(iterator, "a live Leader Session must receive a notice pipe");
      const next = await iterator.next();
      observed.leaderNotice = next.value?.message;
    }),
    codex: async (request) => {
      const iterator = request.interjections?.[Symbol.asyncIterator]();
      assert.ok(iterator);
      const next = await iterator.next();
      await writeFile(
        path.join(request.projectPath, "leader-message.txt"),
        `${next.value?.message ?? ""}\n`,
      );
    },
  });

  const mission = await postJson<{ mission: MissionRecord }>(`${url}/api/missions`, {
    projectId,
    objective: "Delegate and steer a Task",
  });
  assert.equal(mission.status, 202);

  await waitFor(
    async () => {
      const current = daemon.store.getMission(mission.body.mission.id);
      return current &&
        ["awaiting_acceptance", "completed", "failed", "interrupted"].includes(
          current.state,
        )
        ? current
        : null;
    },
    { label: "the Mission to settle after the Leader turn", timeoutMs: 15_000 },
  );
  assert.ok(observed.dispatched);
  assert.match(observed.leaderNotice ?? "", /Focus on the failing test first/);
  assert.match(observed.leaderNotice ?? "", /Reassess sibling Tasks/);

  const detail = daemon.store.getMissionDetail(mission.body.mission.id) as MissionDetail;
  const intervention = detail.humanInterventions[0];
  assert.equal(intervention?.strategy, "direct");
  assert.equal(intervention?.leaderNotified, true);
  const sync = detail.events.find((event) => event.type === "leader.synchronized");
  assert.equal(sync?.payload.deliveredLive, true);
  const workerRunId = observed.dispatched ?? "";
  const changeSet = daemon.store.getChangeSetByWorkerRun(workerRunId);
  assert.ok(changeSet?.changedFiles.includes("leader-message.txt"));
  const interventions = await getJson<{ interventions: unknown[] }>(
    `${url}/api/missions/${mission.body.mission.id}/interventions`,
  );
  assert.equal(interventions.body.interventions.length, 1);
});
