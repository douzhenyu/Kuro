import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  HarnessAdapter,
  HarnessCapabilities,
  HarnessRunRequest,
  MissionDetail,
  MissionEvent,
  MissionRecord,
} from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { CliHarnessAdapter } from "../src/harness/cliAdapter.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { descriptorFor, specFor } from "../src/harness/specs.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  waitFor,
} from "./helpers.ts";

/** Resolves even when the abort already fired before the listener attached. */
function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** Rejects even when the abort already fired before the listener attached. */
function waitForAbortError(
  signal: AbortSignal | undefined,
  message = "aborted",
): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(message));
      return;
    }
    signal?.addEventListener("abort", () => reject(new Error(message)), {
      once: true,
    });
  });
}

type RunScript = (
  request: HarnessRunRequest,
  context: { signal: AbortSignal | undefined },
) => void | Promise<void>;

interface SetupOptions {
  codex?: RunScript;
  codexCapabilities?: Partial<HarnessCapabilities>;
  leader?: RunScript;
  leaderCapabilities?: Partial<HarnessCapabilities>;
  /** Replaces the fake Claude adapter with a real CLI adapter under test. */
  claudeAdapter?: HarnessAdapter;
  /** Fails the first Worker native-resume attempt, to prove the fallback. */
  codexResumeFailureOnce?: boolean;
  /** Wall-clock bound for a Worker Run that omits its own timeout. */
  defaultWorkerTimeoutMs?: number;
}

async function setup(t: TestContext, options: SetupOptions = {}) {
  const root = await makeTempDir("intervention");
  const businessRepo = await makeGitRepository(root, "intervention-repo");
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    defaultWorkerTimeoutMs: options.defaultWorkerTimeoutMs ?? 5_000,
    adapters: [
      options.claudeAdapter ??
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
        ...(options.codexResumeFailureOnce ? { resumeFailureOnce: true } : {}),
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

/** The human control token the Daemon requires on gated endpoints. */
function control(daemon: KuroDaemon): Record<string, string> {
  return { Authorization: `Bearer ${daemon.controlToken}` };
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
    control(daemon),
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
    control(daemon),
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
  assert.match(run?.failureReason ?? "", /Permission denied/);
  assert.equal(daemon.store.getChangeSetByWorkerRun(workerRunId), null);
  const friction = daemon.store.listFriction(mission.id);
  assert.ok(friction.some((record) => record.kind === "permission_denied"));
  const deniedEvent = daemon.store
    .listEvents(mission.id)
    .find(
      (event) =>
        event.type === "worker_run.failed" &&
        event.payload.permissionRequestId === request.id,
    );
  assert.equal(deniedEvent?.payload.action, "rm -rf build");
  assert.equal(daemon.permissions.pendingFor(mission.id).length, 0);
  const second = await postJson(
    `${url}/api/missions/${mission.id}/permission-requests/${request.id}/decision`,
    { decision: "allow" },
    control(daemon),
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
  }, control(daemon));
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
  const continuityModes: string[] = [];
  const { daemon, url, projectId } = await setup(t, {
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: true,
      gracefulCancel: true,
    },
    codex: async (request) => {
      continuityModes.push(request.continuity?.mode ?? "none");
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
  }, control(daemon));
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
  assert.ok(
    followUp.nativeSessionId,
    "the follow-up attempt owns the previous native session handle",
  );
  assert.deepEqual(continuityModes, ["fresh", "native_resume"]);
  const intervention = daemon.store.listHumanInterventions(mission.id)[0];
  assert.equal(intervention?.outcome, "queued");
  assert.equal(intervention?.resultingWorkerRunId, followUp.id);
  const changeSet = daemon.store.getChangeSetByWorkerRun(followUp.id);
  assert.ok(changeSet?.changedFiles.includes("queued.txt"));
  assert.ok(
    changeSet?.changedFiles.includes("original.txt"),
    "the follow-up delivery must preserve attempt 1's edits",
  );
  assert.match(
    changeSet?.patch ?? "",
    /Also cover the edge case/,
    "the follow-up delivery must carry the queued message",
  );
});

test("a stop-and-resume capability cancels the current attempt and resumes with the message", async (t) => {
  const continuityModes: string[] = [];
  const { daemon, url, projectId } = await setup(t, {
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: false,
      gracefulCancel: true,
    },
    codex: async (request, { signal }) => {
      continuityModes.push(request.continuity?.mode ?? "none");
      if (request.objective.includes("Live user interjections")) {
        await writeFile(path.join(request.projectPath, "resumed.txt"), "resumed\n");
        return;
      }
      // Partial, UNCOMMITTED work that the checkpoint must preserve.
      await writeFile(path.join(request.projectPath, "partial.txt"), "partial\n");
      await writeFile(path.join(request.projectPath, "started.txt"), "started\n");
      await waitForAbortError(signal);
    },
  });
  const mission = executingMission(daemon, projectId, "Stop and resume a Worker Run", "mission-interjection-stop");
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Run forever");
  const worktreePath = daemon.store.getWorkerRun(workerRunId)?.worktreePath ?? "";
  await waitFor(
    async () => {
      try {
        await stat(path.join(worktreePath, "started.txt"));
        return true;
      } catch {
        return null;
      }
    },
    { label: "the attempt's partial work to exist" },
  );
  const response = await postJson<{ strategy: string; followUpWorkerRunId: string | null }>(
    `${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`,
    { workerRunId, message: "Stop and do this instead" },
    control(daemon),
  );
  assert.equal(response.body.strategy, "stop_and_resume");
  assert.ok(response.body.followUpWorkerRunId);
  assert.equal(daemon.store.getWorkerRun(workerRunId)?.state, "cancelled");
  const followUp = await waitFor(
    async () => {
      const run = daemon.store.getWorkerRun(
        response.body.followUpWorkerRunId ?? "",
      );
      return run?.state === "completed" ? run : null;
    },
    { label: "the resumed attempt to complete" },
  );
  assert.deepEqual(continuityModes, ["fresh", "handoff"]);
  const changeSet = daemon.store.getChangeSetByWorkerRun(followUp.id);
  assert.ok(
    changeSet?.changedFiles.includes("partial.txt"),
    "the stopped attempt's uncommitted work must survive in the delivery",
  );
  assert.ok(changeSet?.changedFiles.includes("resumed.txt"));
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
      await waitForAbortError(signal);
    },
  });
  const mission = executingMission(daemon, projectId, "Redispatch a Worker Run", "mission-interjection-redispatch");
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Run forever");
  const response = await postJson<{ strategy: string; followUpWorkerRunId: string | null }>(
    `${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`,
    { workerRunId, message: "Fresh attempt with the correction" },
    control(daemon),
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
      // Attach the Leader notice consumer BEFORE the interjection so the
      // Daemon can honestly report it as a live delivery. The channel is a pure
      // rendezvous, so `.next()` must already be pending when the notice arrives.
      const iterator = request.interjections?.[Symbol.asyncIterator]();
      assert.ok(iterator, "a live Leader Session must receive a notice pipe");
      const next = iterator.next();
      await tools.call("worker_message", {
        workerRunId: dispatched.workerRunId,
        message: "Focus on the failing test first",
      });
      const notice = await next;
      observed.leaderNotice = notice.value?.message;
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

test("a direct delivery that cannot attach degrades the persisted strategy to queued", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    codexCapabilities: { liveInterjection: true, sessionResume: true },
    codex: async (request) => {
      if (request.objective.includes("Live user interjections")) {
        await writeFile(path.join(request.projectPath, "fallback.txt"), "fallback\n");
        return;
      }
      // This adapter declares live interjection but never attaches a consumer,
      // so the Daemon must not claim a live delivery.
      await new Promise((resolve) => setTimeout(resolve, 150));
      await writeFile(path.join(request.projectPath, "original.txt"), "original\n");
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Degrade a direct interjection",
    "mission-interjection-fallback",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Write it");
  const response = await postJson<{
    strategy: string;
    deliveredLive: boolean;
    intervention: { strategy: string };
  }>(`${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`, {
    workerRunId,
    message: "Apply the fallback",
  }, control(daemon));
  assert.equal(response.body.deliveredLive, false);
  assert.equal(response.body.strategy, "queued");
  assert.equal(response.body.intervention.strategy, "queued");
  const persisted = daemon.store.listHumanInterventions(mission.id)[0];
  assert.equal(persisted?.strategy, "queued");
  assert.equal(persisted?.source, "user");
});

test("multiple queued messages coalesce into ONE follow-up attempt", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: true,
      gracefulCancel: true,
    },
    codex: async (request) => {
      if (request.objective.includes("Live user interjections")) {
        await writeFile(
          path.join(request.projectPath, "coalesced.txt"),
          request.objective,
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      await writeFile(path.join(request.projectPath, "attempt1.txt"), "one\n");
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Coalesce queued messages",
    "mission-interjection-coalesce",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Wait then write");
  const first = await postJson<{ strategy: string }>(
    `${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`,
    { workerRunId, message: "First queued correction" },
    control(daemon),
  );
  const second = await postJson<{ strategy: string }>(
    `${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`,
    { workerRunId, message: "Second queued correction" },
    control(daemon),
  );
  assert.equal(first.body.strategy, "queued");
  assert.equal(second.body.strategy, "queued");

  const followUp = await waitFor(
    async () => {
      const taskId = daemon.store.getWorkerRun(workerRunId)?.taskId ?? "";
      const runs = daemon.store.listWorkerRunsForTask(taskId);
      const latest = runs.at(-1);
      return latest && latest.id !== workerRunId && latest.state === "completed"
        ? latest
        : null;
    },
    { label: "the single coalesced follow-up attempt" },
  );
  const runs = daemon.store.listWorkerRunsForTask(followUp.taskId);
  assert.equal(runs.length, 2, "two messages must not start two follow-ups");
  const interventions = daemon.store.listHumanInterventions(mission.id);
  assert.equal(interventions.length, 2);
  for (const intervention of interventions) {
    assert.equal(intervention.outcome, "queued");
    assert.equal(intervention.resultingWorkerRunId, followUp.id);
  }
  const changeSet = daemon.store.getChangeSetByWorkerRun(followUp.id);
  assert.match(changeSet?.patch ?? "", /First queued correction/);
  assert.match(changeSet?.patch ?? "", /Second queued correction/);
});

test("a path that resolves through a symlink outside the worktree is explicit", async (t) => {
  const outside = await mkdtemp(path.join(tmpdir(), "kuro-outside-"));
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(outside, { recursive: true, force: true });
  });
  await writeFile(path.join(outside, "secret.txt"), "host secret\n");
  const decisions: string[] = [];
  const { daemon, url, projectId } = await setup(t, {
    codex: async (request) => {
      symlinkSync(outside, path.join(request.projectPath, "escape"));
      const outcome = await request.permissionGate?.authorize({
        kind: "path",
        action: "escape/secret.txt",
        operation: "write",
        reason: "write through a symlink",
      });
      decisions.push(outcome?.decision ?? "missing");
      if (outcome?.decision !== "allow") throw new Error("denied");
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Reject a symlink escape",
    "mission-permission-symlink",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Write through a link");
  const request = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "a pending symlink permission request" },
  );
  assert.equal(request.kind, "path");
  assert.equal(request.state, "pending");
  const decision = await postJson(
    `${url}/api/missions/${mission.id}/permission-requests/${request.id}/decision`,
    { decision: "deny" },
    control(daemon),
  );
  assert.equal(decision.status, 200);
  await waitFor(
    async () => {
      const run = daemon.store.getWorkerRun(workerRunId);
      return run && run.state !== "running" ? run : null;
    },
    { label: "the denied symlink run to settle" },
  );
  const run = daemon.store.getWorkerRun(workerRunId);
  assert.equal(run?.state, "failed");
  assert.equal(
    daemon.store
      .listFriction(mission.id)
      .some((friction) => friction.kind === "permission_denied"),
    true,
  );
  assert.deepEqual(decisions, ["deny"]);
});

test("a Worker Run timeout expires its pending permission request", async (t) => {
  const { daemon, projectId } = await setup(t, {
    defaultWorkerTimeoutMs: 400,
    codex: async (request) => {
      await request.permissionGate?.authorize({
        kind: "command",
        action: "git push origin main",
        reason: "publish",
      });
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Expire a request on timeout",
    "mission-permission-timeout",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Push");
  const request = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "a pending permission request" },
  );
  await waitFor(
    async () => daemon.store.getWorkerRun(workerRunId)?.state === "timed_out" || null,
    { label: "the Worker Run to time out" },
  );
  const settled = daemon.store.getPermissionRequest(mission.id, request.id);
  assert.equal(settled?.state, "expired");
});

test("a Worker Run cancellation expires its pending permission request", async (t) => {
  const { daemon, projectId } = await setup(t, {
    codex: async (request) => {
      await request.permissionGate?.authorize({
        kind: "network",
        action: "https://example.com",
        reason: "fetch",
      });
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Expire a request on cancel",
    "mission-permission-cancel",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Fetch");
  const request = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "a pending permission request" },
  );
  await daemon.dispatch.cancel(mission.id, workerRunId, "cancelled by the test");
  const settled = daemon.store.getPermissionRequest(mission.id, request.id);
  assert.equal(settled?.state, "expired");
  assert.equal(daemon.permissions.pendingFor(mission.id).length, 0);
});

const PROMPT_CLI_FIXTURE = fileURLToPath(
  new URL("./fixtures/permissionPromptCli.mjs", import.meta.url),
);

test("a real CLI child gates Bash over HTTP MCP, completes on allow, and is aborted on deny", async (t) => {
  const markerDir = await mkdtemp(path.join(tmpdir(), "kuro-permission-cli-"));
  t.after(async () => {
    await rm(markerDir, { recursive: true, force: true });
  });
  const readMarker = async (name: string): Promise<string> =>
    (await readFile(path.join(markerDir, name), "utf8")).trim();

  const cliAdapter = new CliHarnessAdapter(
    descriptorFor(specFor("claude"), {
      installed: true,
      version: "1.0.0",
      binaryPath: PROMPT_CLI_FIXTURE,
    }),
    {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        KURO_TEST_MARKER_DIR: markerDir,
      },
    },
  );
  const { daemon, url, projectId } = await setup(t, { claudeAdapter: cliAdapter });
  const mission = executingMission(
    daemon,
    projectId,
    "Gate a real CLI child",
    "mission-permission-cli",
  );
  const dispatch = async (): Promise<string> => {
    const view = await daemon.dispatch.dispatch(mission.id, {
      objective: "Run the gated CLI",
      acceptanceCriteria: [],
      writeScope: [],
      dependsOn: [],
      agentId: "coder",
      harnessId: "claude",
    });
    return view.workerRunId;
  };
  const sse = openSse(`${url}/api/missions/${mission.id}/events`);
  t.after(() => sse.close());

  const allowedRun = await dispatch();
  const allowedRequest = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "the real CLI permission request" },
  );
  await waitFor(
    async () =>
      sse.events.some((event) => event.type === "permission.requested") || null,
    { label: "permission.requested over SSE" },
  );
  // The child reached the Daemon over the scoped HTTP MCP endpoint and is
  // PAUSED there: a real CLI is never answered over stdin.
  assert.equal(allowedRequest.action, "git push origin main");
  assert.equal(allowedRequest.kind, "command");
  assert.equal(await readMarker("stdin-eof.txt"), "eof");
  assert.equal(
    await readMarker("prompt-tool.txt"),
    "mcp__kuro-permission-gate__permission_prompt",
  );
  assert.match(await readMarker("prompt-url.txt"), /^http:\/\/127\.0\.0\.1:\d+\//);
  const running = daemon.store.getWorkerRun(allowedRun);
  assert.equal(running?.state, "running", "the child waits for the decision");
  await assert.rejects(() =>
    stat(path.join(running?.worktreePath ?? "", "allow-received.txt")),
  );

  const allow = await postJson<{ request: { state: string } }>(
    `${url}/api/missions/${mission.id}/permission-requests/${allowedRequest.id}/decision`,
    { decision: "allow", note: "allowed once" },
    control(daemon),
  );
  assert.equal(allow.status, 200);
  await waitFor(
    async () => daemon.store.getWorkerRun(allowedRun)?.state === "completed" || null,
    { label: "the real CLI run to receive allow and complete" },
  );
  assert.match(await readMarker("decision.txt"), /"behavior":"allow"/);
  const allowedChangeSet = daemon.store.getChangeSetByWorkerRun(allowedRun);
  assert.ok(allowedChangeSet?.changedFiles.includes("allow-received.txt"));

  const deniedRun = await dispatch();
  const deniedRequest = await waitFor(
    async () =>
      daemon.permissions.pendingFor(mission.id).find(
        (request) => request.workerRunId === deniedRun,
      ) ?? null,
    { label: "the second real CLI permission request" },
  );
  const deny = await postJson(
    `${url}/api/missions/${mission.id}/permission-requests/${deniedRequest.id}/decision`,
    { decision: "deny", note: "not allowed" },
    control(daemon),
  );
  assert.equal(deny.status, 200);
  await waitFor(
    async () => {
      const run = daemon.store.getWorkerRun(deniedRun);
      return run && run.state !== "running" ? run : null;
    },
    { label: "the denied real CLI run to terminate" },
  );
  const denied = daemon.store.getWorkerRun(deniedRun);
  assert.equal(denied?.state, "failed");
  assert.match(denied?.failureReason ?? "", /Permission denied/);
  // The denial is already durable Friction keyed to the request, whether or not
  // the child honoured the answer.
  const denialFriction = daemon.store
    .listFriction(mission.id)
    .find(
      (friction) =>
        friction.kind === "permission_denied" &&
        friction.workerRunId === deniedRun,
    );
  assert.ok(denialFriction);
  assert.match(denialFriction.message, new RegExp(deniedRequest.id));
  assert.equal(
    daemon.store
      .listEvents(mission.id)
      .some(
        (event) =>
          event.type === "worker_run.failed" &&
          event.payload.workerRunId === deniedRun &&
          event.payload.permissionRequestId === deniedRequest.id,
      ),
    true,
  );
});

test("a native_resume Leader turn receives undelivered sync notices without changing the static prefix", async (t) => {
  const { daemon, projectId } = await setup(t);
  const mission = executingMission(
    daemon,
    projectId,
    "Sync a resumed Leader",
    "mission-sync-notices",
  );
  const project = await daemon.homeRepo.requireProject(projectId);
  const agent = await daemon.homeRepo.findAgent("coder");
  assert.ok(agent);
  const baseline = await daemon.context.prepare({
    mission,
    project,
    agent,
    objective: "turn one",
    scope: "leader_turn",
    turnId: null,
    workerRunId: null,
    mode: "native_resume",
    handoff: null,
  });
  assert.equal(baseline.syncNoticeIds.length, 0);

  const task = daemon.store.createTask({
    id: "task-sync-notices",
    missionId: mission.id,
    objective: "Sync me",
  });
  const run = daemon.store.createWorkerRun({
    id: "run-sync-notices",
    missionId: mission.id,
    taskId: task.id,
    agentId: "coder",
    harnessId: "codex",
  });
  daemon.store.createHumanIntervention({
    id: "intervention-sync-notices",
    missionId: mission.id,
    workerRunId: run.id,
    taskId: task.id,
    message: "Remember the leader notice",
    strategy: "queued",
    leaderNotified: false,
    source: "user",
  });

  const withNotice = await daemon.context.prepare({
    mission,
    project,
    agent,
    objective: "turn two",
    scope: "leader_turn",
    turnId: null,
    workerRunId: null,
    mode: "native_resume",
    handoff: null,
  });
  assert.equal(withNotice.compiled.staticPrefixHash, baseline.compiled.staticPrefixHash);
  assert.match(withNotice.compiled.volatileSuffix, /Remember the leader notice/);
  assert.equal(withNotice.syncNoticeIds.length, 1);

  daemon.store.markHumanInterventionsLeaderSyncDelivered(
    mission.id,
    withNotice.syncNoticeIds,
  );
  const afterDelivery = await daemon.context.prepare({
    mission,
    project,
    agent,
    objective: "turn three",
    scope: "leader_turn",
    turnId: null,
    workerRunId: null,
    mode: "native_resume",
    handoff: null,
  });
  assert.doesNotMatch(afterDelivery.compiled.volatileSuffix, /Remember the leader notice/);
  assert.equal(afterDelivery.syncNoticeIds.length, 0);
});

test("a queued intervention continues after the Leader turn has settled", async (t) => {
  const observed: { dispatched?: string } = {};
  const { daemon, url, projectId } = await setup(t, {
    leaderCapabilities: { liveInterjection: false, mcpTools: true, sessionResume: true },
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: true,
      gracefulCancel: true,
    },
    leader: commanderLeader(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Implement the delegated change",
        writeScope: [],
        agentId: "coder",
        estimatedCostTier: "low",
      })) as { workerRunId: string };
      observed.dispatched = dispatched.workerRunId;
      // Queue the message and end the Leader turn immediately: the Mission must
      // still run the follow-up before it settles.
      await tools.call("worker_message", {
        workerRunId: dispatched.workerRunId,
        message: "Also handle the settled continuation",
      });
    }),
    codex: async (request) => {
      if (request.objective.includes("Leader follow-up instructions")) {
        await writeFile(
          path.join(request.projectPath, "settled-follow-up.txt"),
          "follow-up\n",
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      await writeFile(path.join(request.projectPath, "settled-first.txt"), "first\n");
    },
  });

  const mission = await postJson<{ mission: MissionRecord }>(`${url}/api/missions`, {
    projectId,
    objective: "Delegate, queue, and settle",
  });
  assert.equal(mission.status, 202);
  const missionId = mission.body.mission.id;

  const settled = await waitFor(
    async () => {
      const current = daemon.store.getMission(missionId);
      return current &&
        ["awaiting_acceptance", "completed", "failed", "interrupted"].includes(
          current.state,
        )
        ? current
        : null;
    },
    { label: "the Mission to settle after its queued continuation", timeoutMs: 15_000 },
  );
  assert.notEqual(settled.state, "failed");
  const workerRunId = observed.dispatched ?? "";
  const taskId = daemon.store.getWorkerRun(workerRunId)?.taskId ?? "";
  const runs = daemon.store.listWorkerRunsForTask(taskId);
  assert.equal(runs.length, 2, "the queued follow-up must have run");
  assert.equal(runs.at(-1)?.state, "completed");
  const followUp = runs.at(-1);
  const intervention = daemon.store.listHumanInterventions(missionId)[0];
  assert.equal(intervention?.outcome, "queued");
  assert.equal(intervention?.source, "leader");
  assert.equal(intervention?.resultingWorkerRunId, followUp?.id);
  assert.equal(
    daemon.store
      .listFriction(missionId)
      .some((friction) => friction.kind === "human_intervention"),
    false,
    "a Leader-originated message is not human Friction",
  );
  assert.ok(
    daemon.store
      .listMissionTurns(missionId)
      .some(
        (turn) =>
          turn.role === "assistant" &&
          turn.content.includes("Also handle the settled continuation"),
      ),
    "a Leader message is recorded as Leader-originated, not as a user turn",
  );
  const changeSet = daemon.store.getChangeSetByWorkerRun(followUp?.id ?? "");
  assert.ok(changeSet?.changedFiles.includes("settled-first.txt"));
  assert.ok(changeSet?.changedFiles.includes("settled-follow-up.txt"));
});

test("the Daemon enforces deny even when the adapter ignores the decision", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    codex: async (request) => {
      const outcome = await request.permissionGate?.authorize({
        kind: "command",
        action: "git push origin main",
        reason: "publish",
      });
      // Deliberately ignore the denial and keep working.
      assert.equal(outcome?.decision, "deny");
      await writeFile(
        path.join(request.projectPath, "ignored-denial.txt"),
        "should never be delivered\n",
      );
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Enforce a deny the adapter ignores",
    "mission-permission-ignore-deny",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Push anyway");
  const request = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "a pending permission request" },
  );
  await postJson(
    `${url}/api/missions/${mission.id}/permission-requests/${request.id}/decision`,
    { decision: "deny", note: "no pushes" },
    control(daemon),
  );
  await waitFor(
    async () => {
      const run = daemon.store.getWorkerRun(workerRunId);
      return run && run.state !== "running" ? run : null;
    },
    { label: "the uncooperative run to settle" },
  );
  const run = daemon.store.getWorkerRun(workerRunId);
  assert.equal(run?.state, "failed");
  assert.match(run?.failureReason ?? "", /Permission denied/);
  assert.equal(daemon.store.getChangeSetByWorkerRun(workerRunId), null);
  const friction = daemon.store
    .listFriction(mission.id)
    .find((record) => record.kind === "permission_denied");
  assert.ok(friction);
  assert.match(friction.message, new RegExp(request.id));
  assert.equal(daemon.permissions.pendingFor(mission.id).length, 0);
});

test("human control endpoints refuse missing, wrong, Commander, and prompt-gate tokens", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    codex: async (request) => {
      const outcome = await request.permissionGate?.authorize({
        kind: "command",
        action: "git push origin main",
        reason: "publish",
      });
      if (outcome?.decision !== "allow") throw new Error("denied");
      await writeFile(path.join(request.projectPath, "after-allow.txt"), "ok\n");
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Authenticate human control",
    "mission-control-auth",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Push the branch");
  const pending = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "a pending permission request" },
  );

  // Tokens a Harness really holds: the Commander MCP session and a scoped
  // permission-prompt endpoint. Neither may authorize a HUMAN control call.
  const commander = daemon.commanderAuth.mint(mission.id);
  const promptGate = daemon.permissions.gateFor({
    missionId: mission.id,
    workerRunId: "an-unrelated-run",
    taskId: "an-unrelated-task",
    agentId: "coder",
    permissionMode: "workspace-write",
    worktreePath: path.dirname(daemon.paths.stateDbPath),
  });
  const promptAuthorization = promptGate.promptServer?.headers?.Authorization;
  assert.ok(promptAuthorization, "the prompt gate mints a bearer token");

  const decisionUrl = `${url}/api/missions/${mission.id}/permission-requests/${pending.id}/decision`;
  const messageUrl = `${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`;
  const rejected: (Record<string, string> | undefined)[] = [
    undefined,
    { Authorization: "Bearer not-the-control-token" },
    { Authorization: "Basic dXNlcjpwYXNz" },
    { Authorization: commander.authorization },
    { Authorization: promptAuthorization },
  ];
  for (const headers of rejected) {
    const decision = await postJson<{ error: { code: string } }>(
      decisionUrl,
      { decision: "allow" },
      headers,
    );
    assert.equal(
      decision.status,
      401,
      `decision must refuse ${JSON.stringify(headers)}`,
    );
    assert.equal(decision.body.error.code, "unauthorized");
    const message = await postJson<{ error: { code: string } }>(
      messageUrl,
      { workerRunId, message: "steer it" },
      headers,
    );
    assert.equal(
      message.status,
      401,
      `message must refuse ${JSON.stringify(headers)}`,
    );
    assert.equal(message.body.error.code, "unauthorized");
  }

  // The request is still pending: none of the refused calls changed it.
  assert.equal(
    daemon.store.getPermissionRequest(mission.id, pending.id)?.state,
    "pending",
  );

  // The Daemon's own control token is accepted on both routes.
  const accepted = await postJson<{ request: { state: string } }>(
    decisionUrl,
    { decision: "allow", note: "the human allowed it" },
    control(daemon),
  );
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.request.state, "allowed");
  const mismatched = await postJson<{ error: { code: string } }>(
    messageUrl,
    { workerRunId: "another-run", message: "steer it" },
    control(daemon),
  );
  assert.equal(
    mismatched.status,
    400,
    "an authenticated call reaches validation instead of a 401",
  );
  assert.equal(mismatched.body.error.code, "validation_error");
  promptGate.release?.();
});

test("a plain relative symlink argument and a read-only command escape are both explicit", async (t) => {
  const outside = await mkdtemp(path.join(tmpdir(), "kuro-plain-link-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "secret.txt"), "host secret\n");

  const coderDecisions: string[] = [];
  const reviewerActions: string[] = [];
  const { daemon, url, projectId } = await setup(t, {
    codex: async (request) => {
      if (request.agentId === "code-reviewer") {
        const readOnly = await request.permissionGate?.authorize({
          kind: "command",
          action: "cat /etc/passwd",
          reason: "read a host file",
        });
        reviewerActions.push(
          `${readOnly?.decision}:${readOnly?.autoApproved ? "auto" : "asked"}`,
        );
        return;
      }
      // A plain relative filename with no `/` and no `..` that is a symlink
      // pointing outside the worktree.
      symlinkSync(
        path.join(outside, "secret.txt"),
        path.join(request.projectPath, "secret-link"),
      );
      const routine = await request.permissionGate?.authorize({
        kind: "command",
        action: "rg secret src.ts",
        reason: "search the worktree",
      });
      coderDecisions.push(`${routine?.decision}:${routine?.autoApproved ? "auto" : "asked"}`);
      const escape = await request.permissionGate?.authorize({
        kind: "command",
        action: "cat secret-link",
        reason: "read the linked file",
      });
      coderDecisions.push(escape?.decision ?? "missing");
    },
  });

  const mission = executingMission(
    daemon,
    projectId,
    "Refuse a plain symlink escape",
    "mission-plain-symlink",
  );
  const coderRun = await dispatchToCoder(daemon, mission.id, "Read a linked file");
  const symlinkRequest = await waitFor(
    async () =>
      daemon.permissions
        .pendingFor(mission.id)
        .find((request) => request.workerRunId === coderRun) ?? null,
    { label: "a pending plain-symlink request" },
  );
  assert.equal(symlinkRequest.kind, "command");
  assert.equal(symlinkRequest.action, "cat secret-link");
  await postJson(
    `${url}/api/missions/${mission.id}/permission-requests/${symlinkRequest.id}/decision`,
    { decision: "deny" },
    control(daemon),
  );
  await waitFor(
    async () => {
      const run = daemon.store.getWorkerRun(coderRun);
      return run && run.state !== "running" ? run : null;
    },
    { label: "the plain-symlink run to settle" },
  );
  assert.deepEqual(coderDecisions, ["allow:auto", "deny"]);

  // A read-only Agent may not read outside the worktree either: `cat /etc/passwd`
  // is allowlisted yet explicitly gated because the argument escapes.
  const reviewerRun = (
    await daemon.dispatch.dispatch(mission.id, {
      objective: "Inspect a host file",
      acceptanceCriteria: [],
      writeScope: [],
      dependsOn: [],
      agentId: "code-reviewer",
      harnessId: "codex",
    })
  ).workerRunId;
  const readOnlyRequest = await waitFor(
    async () =>
      daemon.permissions
        .pendingFor(mission.id)
        .find((request) => request.workerRunId === reviewerRun) ?? null,
    { label: "a pending read-only escape request" },
  );
  assert.equal(readOnlyRequest.permissionMode, "read-only");
  assert.equal(readOnlyRequest.action, "cat /etc/passwd");
  await postJson(
    `${url}/api/missions/${mission.id}/permission-requests/${readOnlyRequest.id}/decision`,
    { decision: "deny" },
    control(daemon),
  );
  await waitFor(
    async () => {
      const run = daemon.store.getWorkerRun(reviewerRun);
      return run && run.state !== "running" ? run : null;
    },
    { label: "the read-only escape run to settle" },
  );
  assert.deepEqual(reviewerActions, ["deny:asked"]);
});

test("gate.release() expires pending requests and a denial is atomic Friction", async (t) => {
  const { daemon } = await setup(t);
  const mission = executingMission(
    daemon,
    "project-unused",
    "Release a gate",
    "mission-gate-release",
  );
  const worktreePath = path.dirname(daemon.paths.stateDbPath);
  const task = daemon.store.createTask({
    id: "task-gate-release",
    missionId: mission.id,
    objective: "Release me",
  });

  // 1) A released gate expires what it still owned and refuses new requests.
  const firstRun = daemon.store.createWorkerRun({
    id: "run-gate-release",
    missionId: mission.id,
    taskId: task.id,
    agentId: "coder",
    harnessId: "codex",
  });
  const controller = new AbortController();
  const gate = daemon.permissions.gateFor({
    missionId: mission.id,
    workerRunId: firstRun.id,
    taskId: task.id,
    agentId: "coder",
    permissionMode: "workspace-write",
    worktreePath,
    signal: controller.signal,
  });
  const pending = gate.authorize({
    kind: "command",
    action: "git push origin main",
    reason: "publish",
  });
  const request = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "the pending request" },
  );
  gate.release?.();
  const released = await pending;
  assert.equal(released.decision, "deny", "the waiter is released, not hung");
  assert.equal(
    daemon.store.getPermissionRequest(mission.id, request.id)?.state,
    "expired",
  );
  assert.equal(daemon.permissions.pendingFor(mission.id).length, 0);
  const late = await gate.authorize({
    kind: "network",
    action: "https://example.com",
    reason: "fetch",
  });
  assert.equal(late.decision, "deny");
  assert.equal(late.requestId, null, "no pending row is inserted after release");
  assert.equal(daemon.permissions.pendingFor(mission.id).length, 0);

  // 2) A denial is durable Friction the moment it is decided — before any
  //    Worker Run terminal transaction could run.
  const secondRun = daemon.store.createWorkerRun({
    id: "run-gate-deny",
    missionId: mission.id,
    taskId: task.id,
    agentId: "coder",
    harnessId: "codex",
  });
  const denyGate = daemon.permissions.gateFor({
    missionId: mission.id,
    workerRunId: secondRun.id,
    taskId: task.id,
    agentId: "coder",
    permissionMode: "workspace-write",
    worktreePath,
  });
  const waiting = denyGate.authorize({
    kind: "command",
    action: "rm -rf build",
    reason: "clean",
  });
  const deniedRequest = await waitFor(
    async () =>
      daemon.permissions
        .pendingFor(mission.id)
        .find((candidate) => candidate.workerRunId === secondRun.id) ?? null,
    { label: "the request to deny" },
  );
  daemon.permissions.decide(mission.id, deniedRequest.id, "deny", "not on my machine");
  const friction = daemon.store
    .listFriction(mission.id)
    .find(
      (record) =>
        record.kind === "permission_denied" &&
        record.workerRunId === secondRun.id,
    );
  assert.ok(friction, "the denial is persisted with the decision");
  assert.match(friction.message, new RegExp(deniedRequest.id));
  const recorded = daemon.store
    .listEvents(mission.id)
    .find(
      (event) =>
        event.type === "friction.recorded" &&
        event.payload.permissionRequestId === deniedRequest.id,
    );
  assert.ok(recorded, "the friction event names the permission request");
  assert.equal((await waiting).decision, "deny");
  denyGate.release?.();
});

test("stop_and_resume stops the Worker BEFORE checkpointing, keeping edits written up to the abort", async (t) => {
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
      await writeFile(path.join(request.projectPath, "before-abort.txt"), "before\n");
      const writeAtAbort = (): void => {
        // Written the instant the stop arrives. A checkpoint that ran BEFORE
        // the stop would never see this file.
        writeFileSync(
          path.join(request.projectPath, "at-abort.txt"),
          "written at abort\n",
        );
      };
      if (signal?.aborted) {
        writeAtAbort();
        return;
      }
      await new Promise<void>((resolve) => {
        signal?.addEventListener(
          "abort",
          () => {
            writeAtAbort();
            resolve();
          },
          { once: true },
        );
      });
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Stop before checkpointing",
    "mission-stop-before-checkpoint",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Run until stopped");
  const worktreePath = daemon.store.getWorkerRun(workerRunId)?.worktreePath ?? "";
  await waitFor(
    async () => {
      try {
        await stat(path.join(worktreePath, "before-abort.txt"));
        return true;
      } catch {
        return null;
      }
    },
    { label: "the attempt's first edit" },
  );

  const response = await postJson<{
    strategy: string;
    followUpWorkerRunId: string | null;
  }>(
    `${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`,
    { workerRunId, message: "Stop and do this instead" },
    control(daemon),
  );
  assert.equal(response.body.strategy, "stop_and_resume");
  const followUp = await waitFor(
    async () => {
      const run = daemon.store.getWorkerRun(response.body.followUpWorkerRunId ?? "");
      return run?.state === "completed" ? run : null;
    },
    { label: "the resumed attempt to complete" },
  );
  const changeSet = daemon.store.getChangeSetByWorkerRun(followUp.id);
  assert.ok(
    changeSet?.changedFiles.includes("before-abort.txt"),
    "the pre-abort edit survives",
  );
  assert.ok(
    changeSet?.changedFiles.includes("at-abort.txt"),
    "the edit written AT the abort survives: the stop happened before the checkpoint",
  );
  assert.ok(changeSet?.changedFiles.includes("resumed.txt"));
  // The stopped attempt's branch was superseded by the follow-up checkout, so no
  // stale ref survives the checkpoint hand-off.
  const stopped = daemon.store.getWorkerRun(workerRunId);
  assert.ok(stopped?.branch);
});

test("a live-delivered Leader notice is not replayed on the next Leader turn", async (t) => {
  const { daemon, projectId } = await setup(t);
  const mission = executingMission(
    daemon,
    projectId,
    "Deliver a notice live",
    "mission-live-notice",
  );
  // Publish a Leader pipe exactly like a running Leader turn would.
  const channel = daemon.leaderChannels.open(mission.id);
  const workerRun = daemon.store.createWorkerRun({
    id: "run-live-notice",
    missionId: mission.id,
    taskId: daemon.store.createTask({
      id: "task-live-notice",
      missionId: mission.id,
      objective: "Sync live",
    }).id,
    agentId: "coder",
    harnessId: "codex",
  });
  daemon.store.updateWorkerRunState(workerRun.id, "running");
  const iterator = channel.messages[Symbol.asyncIterator]();
  const pending = iterator.next();
  const result = await daemon.interventions.interject(
    mission.id,
    workerRun.id,
    "Use the helper",
  );
  assert.equal(result.leaderNotified, true);
  assert.match((await pending).value?.message ?? "", /Use the helper/);
  const intervention = daemon.store.listHumanInterventions(mission.id)[0];
  assert.equal(intervention?.leaderNotified, true);
  assert.equal(
    intervention?.leaderSyncDelivered,
    true,
    "a live-delivered notice is already consumed by that Leader turn",
  );
  const project = await daemon.homeRepo.requireProject(projectId);
  const leader = await daemon.homeRepo.findAgent("solo-engineer");
  assert.ok(leader);
  const prepared = await daemon.context.prepare({
    mission: daemon.store.getMission(mission.id) ?? mission,
    project,
    agent: leader,
    objective: "next turn",
    scope: "leader_turn",
    turnId: null,
    workerRunId: null,
    mode: "native_resume",
    handoff: null,
  });
  assert.equal(prepared.syncNoticeIds.length, 0);
  assert.doesNotMatch(prepared.compiled.volatileSuffix, /Use the helper/);
});

test("a Worker native resume failure falls back to a Handoff Packet inside the same attempt", async (t) => {
  const attempts: { mode: string; prompt: string }[] = [];
  const { daemon, url, projectId } = await setup(t, {
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: true,
      gracefulCancel: true,
    },
    codexResumeFailureOnce: true,
    codex: async (request) => {
      attempts.push({
        mode: request.continuity?.mode ?? "none",
        prompt: request.contextPrompt ?? "",
      });
      if (request.objective.includes("Live user interjections")) {
        await writeFile(path.join(request.projectPath, "handoff.txt"), "handoff\n");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
      await writeFile(path.join(request.projectPath, "first.txt"), "first\n");
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Fall back from a broken worker resume",
    "mission-worker-resume-fallback",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Write the first change");
  const taskId = daemon.store.getWorkerRun(workerRunId)?.taskId ?? "";

  // Interject while attempt 1 is still running so the message is queued.
  const response = await postJson<{ strategy: string }>(
    `${url}/api/missions/${mission.id}/worker-runs/${workerRunId}/message`,
    { workerRunId, message: "Also cover the edge case" },
    control(daemon),
  );
  assert.equal(response.status, 202);
  assert.equal(response.body.strategy, "queued");

  const followUp = await waitFor(
    async () => {
      const latest = daemon.store.listWorkerRunsForTask(taskId).at(-1);
      return latest && latest.id !== workerRunId && latest.state === "completed"
        ? latest
        : null;
    },
    { label: "the resumed follow-up to complete through a Handoff Packet" },
  );

  assert.deepEqual(
    attempts.map((attempt) => attempt.mode),
    ["fresh", "handoff"],
    "the failed native resume is retried as a handoff, in the same attempt",
  );
  assert.match(attempts[1]?.prompt ?? "", /Handoff Packet/);
  assert.equal(
    daemon.store.listWorkerRunsForTask(taskId).length,
    2,
    "the fallback re-runs inside attempt 2 instead of starting a third attempt",
  );
  // Provenance names the Context Snapshot that ACTUALLY executed: the Handoff
  // Packet built for the fallback, not the superseded native-resume one.
  const snapshotId = followUp.contextSnapshotId;
  assert.ok(snapshotId, "the attempt still cites a Context Snapshot");
  const snapshot = daemon.store.getContextSnapshot(mission.id, snapshotId);
  assert.ok(snapshot);
  assert.match(
    snapshot.prompt,
    /Handoff Packet/,
    "the linked snapshot is the Handoff one that produced the delivery",
  );
  const changeSet = daemon.store.getChangeSetByWorkerRun(followUp.id);
  assert.ok(changeSet?.changedFiles.includes("first.txt"));
  assert.ok(changeSet?.changedFiles.includes("handoff.txt"));
});

test("an abort during continuation admission expires the intervention instead of launching a zombie run", async (t) => {
  const { daemon, projectId } = await setup(t, {
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: false,
      gracefulCancel: true,
    },
    codex: async (request, { signal }) => {
      await writeFile(path.join(request.projectPath, "started.txt"), "started\n");
      await waitForAbort(signal);
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Abort a continuation admission",
    "mission-abort-continuation",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Run until stopped");
  const taskId = daemon.store.getWorkerRun(workerRunId)?.taskId ?? "";
  const worktreePath = daemon.store.getWorkerRun(workerRunId)?.worktreePath ?? "";
  await waitFor(
    async () => {
      try {
        await stat(path.join(worktreePath, "started.txt"));
        return true;
      } catch {
        return null;
      }
    },
    { label: "the attempt to start" },
  );

  // Hold the continuation inside `admit()` (which awaits Home Repo I/O) so the
  // Mission can be aborted while its admission is genuinely in flight.
  const homeRepo = daemon.homeRepo as unknown as {
    requireProject: (projectId: string) => Promise<unknown>;
  };
  const original = homeRepo.requireProject.bind(daemon.homeRepo);
  let releaseAdmission!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseAdmission = resolve;
  });
  let admissionStarted = false;
  homeRepo.requireProject = async (projectId: string) => {
    if (!admissionStarted) {
      admissionStarted = true;
      await held;
    }
    return original(projectId);
  };
  try {
    const interjection = daemon.interventions.interject(
      mission.id,
      workerRunId,
      "Stop and redo",
    );
    await waitFor(
      async () =>
        daemon.store.getWorkerRun(workerRunId)?.state === "cancelled" || null,
      { label: "the attempt to be stopped" },
    );
    await waitFor(
      async () => admissionStarted || null,
      { label: "the continuation to enter admission" },
    );
    daemon.dispatch.abortMission(mission.id, "the user aborted the Mission");
    releaseAdmission();

    const result = await interjection;
    assert.equal(result.followUpWorkerRunId, null);
    assert.equal(result.intervention.outcome, "expired");
    assert.equal(
      daemon.store.listWorkerRunsForTask(taskId).length,
      1,
      "no zombie Worker Run may be registered after the abort",
    );
  } finally {
    // Release BEFORE the setup teardown can stop the Daemon: a still-held
    // admission would make daemon.stop() wait forever.
    releaseAdmission();
    homeRepo.requireProject = original;
  }
});

test("a failed Leader turn startup keeps undelivered sync notices for the next turn", async (t) => {
  const prompts: string[] = [];
  let leaderCalls = 0;
  const { daemon, url, projectId } = await setup(t, {
    leader: async (request) => {
      prompts.push(request.contextPrompt ?? "");
      leaderCalls += 1;
      if (leaderCalls === 1) throw new Error("the Leader CLI failed to start");
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Retry an undelivered notice",
    "mission-sync-retry",
  );
  daemon.store.updateMissionState(mission.id, "awaiting_acceptance");
  const task = daemon.store.createTask({
    id: "task-sync-retry",
    missionId: mission.id,
    objective: "Sync me later",
  });
  const run = daemon.store.createWorkerRun({
    id: "run-sync-retry",
    missionId: mission.id,
    taskId: task.id,
    agentId: "coder",
    harnessId: "codex",
  });
  daemon.store.createHumanIntervention({
    id: "intervention-sync-retry",
    missionId: mission.id,
    workerRunId: run.id,
    taskId: task.id,
    message: "Remember the leader notice",
    strategy: "queued",
    leaderNotified: false,
    source: "user",
  });

  // A warm native session makes every turn here a `native_resume`, which is the
  // mode whose volatile suffix carries an undelivered synchronization notice.
  daemon.store.upsertHarnessSession({
    missionId: mission.id,
    harnessId: "claude",
    sessionId: "seed-native-session",
  });

  const failed = await postJson<{ failure: string | null }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "first follow-up" },
  );
  assert.ok(failed.body.failure, "the first Leader turn fails to start");
  assert.equal(
    daemon.store.listHumanInterventions(mission.id)[0]?.leaderSyncDelivered,
    false,
    "a failed turn never marks the notice delivered",
  );

  const retried = await postJson<{ failure: string | null }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "second follow-up" },
  );
  assert.equal(retried.body.failure, null);
  assert.match(
    prompts[1] ?? "",
    /Remember the leader notice/,
    "the retry receives the still-undelivered notice",
  );
  assert.equal(
    daemon.store.listHumanInterventions(mission.id)[0]?.leaderSyncDelivered,
    true,
  );
});

test("dangling ancestor, multi-hop, and looping symlinks are all explicit", async (t) => {
  const { daemon } = await setup(t);
  const root = await mkdtemp(path.join(tmpdir(), "kuro-symlink-walk-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = path.join(root, "worktree");
  await mkdir(worktree, { recursive: true });
  const outside = path.join(root, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(worktree, "inside.txt"), "inside\n");
  await writeFile(path.join(outside, "secret.txt"), "host secret\n");
  // A dangling ANCESTOR link: its target directory does not exist at all.
  symlinkSync(path.join(root, "missing-dir"), path.join(worktree, "broken-dir-link"));
  // A multi-hop chain that finally leaves the worktree.
  symlinkSync(path.join(outside), path.join(worktree, "hop2"));
  symlinkSync(path.join(worktree, "hop2"), path.join(worktree, "hop1"));
  // A symlink loop that can never be resolved.
  symlinkSync(path.join(worktree, "loop2"), path.join(worktree, "loop1"));
  symlinkSync(path.join(worktree, "loop1"), path.join(worktree, "loop2"));
  // A multi-hop chain that stays INSIDE the worktree must stay routine.
  symlinkSync(path.join(worktree, "inside.txt"), path.join(worktree, "inside-hop2"));
  symlinkSync(path.join(worktree, "inside-hop2"), path.join(worktree, "inside-hop1"));

  const mission = executingMission(
    daemon,
    "project-unused",
    "Walk symlinks",
    "mission-symlink-walk",
  );
  const task = daemon.store.createTask({
    id: "task-symlink-walk",
    missionId: mission.id,
    objective: "Walk me",
  });
  const run = daemon.store.createWorkerRun({
    id: "run-symlink-walk",
    missionId: mission.id,
    taskId: task.id,
    agentId: "coder",
    harnessId: "codex",
  });
  const gate = daemon.permissions.gateFor({
    missionId: mission.id,
    workerRunId: run.id,
    taskId: task.id,
    agentId: "coder",
    permissionMode: "workspace-write",
    worktreePath: worktree,
  });

  const routine = await gate.authorize({
    kind: "command",
    action: "cat inside-hop1",
    reason: "read a link chain that stays inside",
  });
  assert.equal(routine.decision, "allow");
  assert.equal(routine.autoApproved, true);
  assert.equal(daemon.permissions.pendingFor(mission.id).length, 0);

  for (const action of [
    "cat broken-dir-link/nested/file.txt",
    "cat hop1/secret.txt",
    "cat loop1/secret.txt",
  ]) {
    const outcome = gate.authorize({
      kind: "command",
      action,
      reason: "follow a symlink",
    });
    const request = await waitFor(
      async () => daemon.permissions.pendingFor(mission.id).at(-1) ?? null,
      { label: `a pending request for ${action}` },
    );
    assert.equal(
      request.action,
      action,
      `${action} must be explicit, not auto-approved`,
    );
    daemon.permissions.decide(mission.id, request.id, "deny", null);
    assert.equal((await outcome).decision, "deny");
  }
  gate.release?.();
});

test("a routine request arriving after cancellation is denied, not auto-approved", async (t) => {
  const { daemon } = await setup(t);
  const mission = executingMission(
    daemon,
    "project-unused",
    "Cancel a gate",
    "mission-cancelled-gate",
  );
  const task = daemon.store.createTask({
    id: "task-cancelled-gate",
    missionId: mission.id,
    objective: "Cancel me",
  });
  const run = daemon.store.createWorkerRun({
    id: "run-cancelled-gate",
    missionId: mission.id,
    taskId: task.id,
    agentId: "coder",
    harnessId: "codex",
  });
  const controller = new AbortController();
  const gate = daemon.permissions.gateFor({
    missionId: mission.id,
    workerRunId: run.id,
    taskId: task.id,
    agentId: "coder",
    permissionMode: "workspace-write",
    worktreePath: path.dirname(daemon.paths.stateDbPath),
    signal: controller.signal,
  });
  controller.abort("cancelled by the test");

  // `pnpm test` is routine; after a cancellation it must NOT be auto-approved.
  const routine = await gate.authorize({
    kind: "command",
    action: "pnpm test",
    reason: "run the tests",
  });
  assert.equal(routine.decision, "deny");
  assert.equal(routine.autoApproved, false);
  assert.equal(daemon.permissions.pendingFor(mission.id).length, 0);
  gate.release?.();
});

test("a failed stop_and_resume checkpoint preserves the worktree and surfaces the Git error", async (t) => {
  const { daemon, projectId } = await setup(t, {
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: false,
      gracefulCancel: true,
    },
    codex: async (request, { signal }) => {
      await writeFile(
        path.join(request.projectPath, "uncommitted.txt"),
        "precious work\n",
      );
      await waitForAbort(signal);
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Fail a checkpoint",
    "mission-checkpoint-failure",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Keep my work");
  const taskId = daemon.store.getWorkerRun(workerRunId)?.taskId ?? "";
  const worktreePath = daemon.store.getWorkerRun(workerRunId)?.worktreePath ?? "";
  await waitFor(
    async () => {
      try {
        await stat(path.join(worktreePath, "uncommitted.txt"));
        return true;
      } catch {
        return null;
      }
    },
    { label: "the attempt's uncommitted work" },
  );

  const originalCommit = daemon.worktrees.commit.bind(daemon.worktrees);
  const patched = daemon.worktrees as unknown as {
    commit: typeof originalCommit;
  };
  patched.commit = async (
    provision: Parameters<typeof originalCommit>[0],
    message: string,
    options: Parameters<typeof originalCommit>[2] = {},
  ) => {
    if (message.includes("checkpoint")) {
      throw new Error("simulated git failure while checkpointing");
    }
    return originalCommit(provision, message, options);
  };
  try {
    await assert.rejects(
      () =>
        daemon.interventions.interject(mission.id, workerRunId, "Stop and redo"),
      /Could not checkpoint Worker Run .*preserved at .*simulated git failure/,
    );
  assert.equal(
    daemon.store.getWorkerRun(workerRunId)?.state,
    "cancelled",
    "the Worker is still stopped: only preserving its work failed",
  );
  assert.equal(
    daemon.store.listWorkerRunsForTask(taskId).length,
    1,
    "no follow-up may be dispatched from a failed checkpoint",
  );
  assert.equal(
    daemon.store.listHumanInterventions(mission.id)[0]?.outcome,
    "expired",
  );
    // The checkout is preserved on disk, so the uncommitted edit is never lost.
    assert.equal(
      await readFile(path.join(worktreePath, "uncommitted.txt"), "utf8"),
      "precious work\n",
    );
  } finally {
    patched.commit = originalCommit;
  }
});

test("the control token file is 0600, authenticates a local client, and is removed on stop", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    codex: async (request, { signal }) => {
      if (request.objective.includes("Hold")) {
        await waitForAbort(signal);
        return;
      }
      const outcome = await request.permissionGate?.authorize({
        kind: "command",
        action: "git push origin main",
        reason: "publish",
      });
      if (outcome?.decision !== "allow") throw new Error("denied");
      await writeFile(path.join(request.projectPath, "allowed.txt"), "ok\n");
    },
  });
  const tokenPath = daemon.paths.controlTokenPath;
  const stats = await stat(tokenPath);
  assert.equal(
    stats.mode & 0o777,
    0o600,
    "only the owner may read the control token",
  );
  assert.equal(await readFile(tokenPath, "utf8"), daemon.controlToken);

  const external = {
    Authorization: `Bearer ${(await readFile(tokenPath, "utf8")).trim()}`,
  };

  // A trusted local client can answer a permission request with that token.
  const mission = executingMission(
    daemon,
    projectId,
    "Authenticate from the token file",
    "mission-token-file",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Push the branch");
  const request = await waitFor(
    async () => daemon.permissions.pendingFor(mission.id)[0] ?? null,
    { label: "a pending permission request" },
  );
  const decision = await postJson<{ request: { state: string } }>(
    `${url}/api/missions/${mission.id}/permission-requests/${request.id}/decision`,
    { decision: "allow" },
    external,
  );
  assert.equal(decision.status, 200);
  await waitFor(
    async () => daemon.store.getWorkerRun(workerRunId)?.state === "completed" || null,
    { label: "the allowed Worker Run to complete" },
  );

  // …and message a running Worker Run with it.
  const holdMission = executingMission(
    daemon,
    projectId,
    "Message from the token file",
    "mission-token-file-message",
  );
  const holdRunId = await dispatchToCoder(daemon, holdMission.id, "Hold the run");
  await waitFor(
    async () => daemon.store.getWorkerRun(holdRunId)?.state === "running" || null,
    { label: "the held Worker Run" },
  );
  const message = await postJson<{ strategy: string }>(
    `${url}/api/missions/${holdMission.id}/worker-runs/${holdRunId}/message`,
    { workerRunId: holdRunId, message: "Stop now" },
    external,
  );
  assert.equal(message.status, 202);
  assert.equal(message.body.strategy, "stop_and_resume");
  daemon.dispatch.abortMission(holdMission.id, "the test is done");
  await daemon.dispatch.settled(holdMission.id);

  // Stopping the Daemon revokes the published token.
  await daemon.stop();
  await assert.rejects(() => stat(tokenPath), /ENOENT/);
});

test("a checkpoint-failed worktree is durably preserved across a Daemon restart", async (t) => {
  const { daemon, root, projectId } = await setup(t, {
    codexCapabilities: {
      liveInterjection: false,
      sessionResume: false,
      gracefulCancel: true,
    },
    codex: async (request, { signal }) => {
      await writeFile(
        path.join(request.projectPath, "uncommitted.txt"),
        "recover me\n",
      );
      await waitForAbort(signal);
    },
  });
  const mission = executingMission(
    daemon,
    projectId,
    "Preserve a worktree across restart",
    "mission-preserved-worktree",
  );
  const workerRunId = await dispatchToCoder(daemon, mission.id, "Keep my work");
  const worktreePath = daemon.store.getWorkerRun(workerRunId)?.worktreePath ?? "";
  await waitFor(
    async () => {
      try {
        await stat(path.join(worktreePath, "uncommitted.txt"));
        return true;
      } catch {
        return null;
      }
    },
    { label: "the attempt's uncommitted work" },
  );

  const originalCommit = daemon.worktrees.commit.bind(daemon.worktrees);
  const patched = daemon.worktrees as unknown as {
    commit: typeof originalCommit;
  };
  patched.commit = async (
    provision: Parameters<typeof originalCommit>[0],
    message: string,
    options: Parameters<typeof originalCommit>[2] = {},
  ) => {
    if (message.includes("checkpoint")) {
      throw new Error("simulated git failure while checkpointing");
    }
    return originalCommit(provision, message, options);
  };
  try {
    await assert.rejects(
      () =>
        daemon.interventions.interject(mission.id, workerRunId, "Stop and redo"),
      /Could not checkpoint Worker Run/,
    );
    assert.equal(
      daemon.store.getWorkerRun(workerRunId)?.preservedWorktree,
      true,
      "the preserved checkout is durably flagged on the Worker Run",
    );

  // Stop the Daemon and boot a SECOND one over the exact same runtime store: its
  // boot recovery + worktree sweep must not reclaim the preserved checkout.
  await daemon.stop();
  const restarted = await createDaemon({
    homeRepoPath: daemon.paths.homeRepoPath,
    stateDbPath: daemon.paths.stateDbPath,
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    adapters: [
      new FakeHarnessAdapter({ id: "claude" }),
      new FakeHarnessAdapter({ id: "codex" }),
      new FakeHarnessAdapter({ id: "opencode" }),
    ],
    externalSkillsDirs: [],
  });
  t.after(async () => {
    await restarted.stop();
  });

  assert.equal(
    restarted.store.getWorkerRun(workerRunId)?.preservedWorktree,
    true,
    "the flag survives the restart",
  );
  assert.equal(
    await stat(worktreePath).then(
      (stats) => stats.isDirectory(),
      () => false,
    ),
    true,
    "boot recovery must not delete a preserved checkout",
  );
  assert.equal(
    await readFile(path.join(worktreePath, "uncommitted.txt"), "utf8"),
    "recover me\n",
    "the uncommitted work is still on disk after the restart",
  );
  } finally {
    patched.commit = originalCommit;
  }
});
