import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type {
  MissionDetail,
  MissionIntegrationDiff,
  MissionRecord,
  MissionTokenUsage,
  OpenExternalResult,
  ProjectBinding,
  ProjectFileOverlap,
  WorkerRunControlResult,
} from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { canonicalPath } from "../src/paths.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import type { ExternalLauncher, ExternalTarget } from "../src/externalLauncher.ts";
import {
  getJson,
  gitCommit,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  runGit,
  waitFor,
} from "./helpers.ts";

interface RecordedLaunch {
  target: ExternalTarget;
  directory: string;
}

async function setup(
  t: TestContext,
  options: { slowCoder?: boolean; opencodeGracefulCancel?: boolean } = {},
) {
  const root = await makeTempDir("workbench");
  const businessRepo = await makeGitRepository(root, "workbench-repo");
  const worktreesRoot = path.join(root, "worktrees");
  const launches: RecordedLaunch[] = [];
  const launcher: ExternalLauncher = {
    async open(target, directory) {
      launches.push({ target, directory });
    },
  };
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot,
    port: 0,
    defaultWorkerTimeoutMs: 20_000,
    externalLauncher: launcher,
    adapters: [
      new FakeHarnessAdapter({ id: "claude", onRun: async () => {} }),
      new FakeHarnessAdapter({
        id: "codex",
        ...(options.slowCoder ? { delayMs: 4_000 } : {}),
        onRun: async () => {},
      }),
      new FakeHarnessAdapter({
        id: "opencode",
        capabilities:
          options.opencodeGracefulCancel === false
            ? { gracefulCancel: false }
            : {},
        onRun: async () => {},
      }),
      new FakeHarnessAdapter({ id: "pi", onRun: async () => {} }),
    ],
    externalSkillsDirs: [],
  });
  t.after(async () => {
    await daemon.stop();
    await removeDir(root);
  });
  const { url } = await daemon.start();
  return { daemon, url, root, worktreesRoot, businessRepo, launches };
}

function controlHeaders(daemon: KuroDaemon): Record<string, string> {
  return { authorization: `Bearer ${daemon.controlToken}` };
}

async function registerProject(
  url: string,
  repoPath: string,
  body: Record<string, unknown> = {},
): Promise<ProjectBinding> {
  const response = await postJson<ProjectBinding>(`${url}/api/projects`, {
    name: "Workbench Project",
    path: repoPath,
    ...(body.agentId === undefined ? { squadId: "starter-squad" } : {}),
    ...body,
  });
  assert.equal(response.status, 201);
  return response.body;
}

/** Creates a Squad Mission already in `executing`, ready for dispatch. */
function executingMission(
  daemon: KuroDaemon,
  projectId: string,
  id: string,
): MissionRecord {
  const mission = daemon.store.createMission({
    id,
    projectId,
    objective: "Prove the live workbench read model",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.updateMissionState(mission.id, "planning");
  return daemon.store.updateMissionState(mission.id, "executing");
}

async function waitForRunningRun(
  daemon: KuroDaemon,
  workerRunId: string,
): Promise<void> {
  await waitFor(
    async () => {
      const workerRun = daemon.store.getWorkerRun(workerRunId);
      return workerRun?.state === "running" ? workerRun : null;
    },
    { label: `Worker Run ${workerRunId} to be running` },
  );
}

test("per-Mission token usage is summed from persisted Leader and Worker Run events", async (t) => {
  const { url, businessRepo } = await setup(t);
  const project = await registerProject(url, businessRepo, {
    agentId: "solo-engineer",
  });
  assert.equal(project.mode, "solo");

  const started = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions`,
    { projectId: project.id, objective: "Report my token spend" },
  );
  assert.equal(started.status, 202);
  const missionId = started.body.mission.id;

  await waitFor(
    async () => {
      const detail = await getJson<MissionDetail>(
        `${url}/api/missions/${missionId}`,
      );
      return detail.body.mission.state === "completed" ? detail.body : null;
    },
    { label: "the Solo Mission to complete" },
  );

  const usage = await getJson<MissionTokenUsage>(
    `${url}/api/missions/${missionId}/token-usage`,
  );
  assert.equal(usage.status, 200);
  assert.equal(usage.body.missionId, missionId);
  // A Solo Mission runs its Agent as one Worker Run; the Fake Harness reports
  // 512 input / 128 output for it, and there is no separate Leader Session.
  assert.deepEqual(usage.body.leader, { inputTokens: 0, outputTokens: 0 });
  assert.deepEqual(usage.body.total, { inputTokens: 512, outputTokens: 128 });
  assert.equal(usage.body.workerRuns.length, 1);
  assert.deepEqual(
    { inputTokens: usage.body.workerRuns[0]?.inputTokens, outputTokens: usage.body.workerRuns[0]?.outputTokens },
    { inputTokens: 512, outputTokens: 128 },
  );
  assert.ok(usage.body.contextTokens > 0);
  assert.ok(usage.body.contexts.length > 0);

  const missing = await getJson<{ error: { code: string } }>(
    `${url}/api/missions/mission-ghost/token-usage`,
  );
  assert.equal(missing.status, 404);
});

test("cross-Mission file overlaps are reported for concurrent Missions of one Project", async (t) => {
  const { daemon, url, businessRepo } = await setup(t);
  const project = await registerProject(url, businessRepo);

  const first = executingMission(daemon, project.id, "mission-overlap-one");
  const second = executingMission(daemon, project.id, "mission-overlap-two");
  daemon.store.createTask({
    id: "task-one",
    missionId: first.id,
    objective: "Touch src.ts",
    writeScope: ["src.ts", "README.md"],
  });
  daemon.store.createTask({
    id: "task-two",
    missionId: second.id,
    objective: "Touch src.ts too",
    writeScope: ["src.ts"],
  });

  const overlaps = await getJson<{
    projectId: string;
    overlaps: ProjectFileOverlap[];
  }>(`${url}/api/projects/${project.id}/file-overlaps`);
  assert.equal(overlaps.status, 200);
  assert.equal(overlaps.body.projectId, project.id);
  assert.deepEqual(overlaps.body.overlaps, [
    { path: "src.ts", missionIds: [first.id, second.id].sort() },
  ]);

  // A completed Mission is no longer concurrent: its claim stops mattering.
  daemon.store.updateMissionState(second.id, "failed");
  const afterClose = await getJson<{ overlaps: ProjectFileOverlap[] }>(
    `${url}/api/projects/${project.id}/file-overlaps`,
  );
  assert.deepEqual(afterClose.body.overlaps, []);

  const unknown = await getJson<{ error: { code: string } }>(
    `${url}/api/projects/project-ghost/file-overlaps`,
  );
  assert.equal(unknown.status, 404);
});

test("a human can pause and cancel a running Worker Run, and pause degrades honestly", async (t) => {
  const { daemon, url, businessRepo } = await setup(t, {
    slowCoder: true,
    opencodeGracefulCancel: false,
  });
  const project = await registerProject(url, businessRepo);
  const mission = executingMission(daemon, project.id, "mission-control");

  const coder = await daemon.dispatch.dispatch(mission.id, {
    objective: "Write a slow change",
    acceptanceCriteria: [],
    writeScope: ["src.ts"],
    dependsOn: [],
    agentId: "coder",
  });
  await waitForRunningRun(daemon, coder.workerRunId);

  // Control endpoints are human-only.
  const unauthorized = await postJson<{ error: { code: string } }>(
    `${url}/api/missions/${mission.id}/worker-runs/${coder.workerRunId}/control`,
    { action: "pause" },
  );
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.body.error.code, "unauthorized");

  const paused = await postJson<WorkerRunControlResult>(
    `${url}/api/missions/${mission.id}/worker-runs/${coder.workerRunId}/control`,
    { action: "pause", reason: "I want to review the plan" },
    controlHeaders(daemon),
  );
  assert.equal(paused.status, 200);
  assert.equal(paused.body.action, "pause");
  assert.equal(paused.body.applied, true);
  assert.equal(paused.body.graceful, true);
  assert.equal(paused.body.workerRun.state, "cancelled");
  assert.equal(paused.body.workerRun.workerRunId, coder.workerRunId);

  // A second pause on a settled attempt is honest: nothing was stopped.
  const pausedAgain = await postJson<WorkerRunControlResult>(
    `${url}/api/missions/${mission.id}/worker-runs/${coder.workerRunId}/control`,
    { action: "pause" },
    controlHeaders(daemon),
  );
  assert.equal(pausedAgain.status, 200);
  assert.equal(pausedAgain.body.applied, false);

  const cancelled = await postJson<WorkerRunControlResult>(
    `${url}/api/missions/${mission.id}/worker-runs/${coder.workerRunId}/control`,
    { action: "cancel" },
    controlHeaders(daemon),
  );
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.action, "cancel");
  assert.equal(cancelled.body.applied, false);

  // The opencode Harness in this Daemon does not declare gracefulCancel, so a
  // pause of its Worker Run is refused instead of pretending to work.
  const researcher = await daemon.dispatch.dispatch(mission.id, {
    objective: "Research without a graceful stop",
    acceptanceCriteria: [],
    writeScope: [],
    dependsOn: [],
    agentId: "researcher",
  });
  await daemon.dispatch.waitFor(mission.id, researcher.workerRunId);
  const unsupported = await postJson<{ error: { code: string } }>(
    `${url}/api/missions/${mission.id}/worker-runs/${researcher.workerRunId}/control`,
    { action: "pause" },
    controlHeaders(daemon),
  );
  assert.equal(unsupported.status, 409);
  assert.equal(unsupported.body.error.code, "unsupported_harness_capability");
});

test("the integrated diff and external open use only the authoritative Integration worktree", async (t) => {
  const { daemon, url, businessRepo, worktreesRoot, launches, root } =
    await setup(t);

  // Seed a Mission with a real Integration branch and checkout.
  const integrationPath = path.join(worktreesRoot, "mission-integration");
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-integration/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 43;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: integrated change");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);

  const project = await registerProject(url, businessRepo);
  const mission = daemon.store.createMission({
    id: "mission-integration",
    projectId: project.id,
    objective: "Deliver an integrated change",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  for (const state of ["planning", "executing", "verifying"] as const) {
    daemon.store.updateMissionState(mission.id, state);
  }
  daemon.store.recordMissionIntegration({
    id: "integration-one",
    missionId: mission.id,
    branch: "kuro/mission-integration/integration",
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["src.ts"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: integrationPath,
  });
  daemon.store.updateMissionState(mission.id, "awaiting_acceptance");

  const diff = await getJson<MissionIntegrationDiff>(
    `${url}/api/missions/${mission.id}/integration/diff`,
  );
  assert.equal(diff.status, 200);
  assert.equal(diff.body.integrationBranch, "kuro/mission-integration/integration");
  assert.deepEqual(diff.body.changedFiles, ["src.ts"]);
  assert.match(diff.body.patch, /export const answer = 43;/);
  assert.match(diff.body.patch, /export const answer = 42;/);

  const unauthorized = await postJson<{ error: { code: string } }>(
    `${url}/api/missions/${mission.id}/open`,
    { target: "editor" },
  );
  assert.equal(unauthorized.status, 401);

  const opened = await postJson<OpenExternalResult>(
    `${url}/api/missions/${mission.id}/open`,
    { target: "terminal" },
    controlHeaders(daemon),
  );
  assert.equal(opened.status, 200);
  assert.equal(opened.body.launched, true);
  assert.equal(opened.body.target, "terminal");
  assert.equal(opened.body.path, canonicalPath(integrationPath));
  assert.deepEqual(launches, [
    { target: "terminal", directory: canonicalPath(integrationPath) },
  ]);

  // A Mission without an integration cannot open anything, and an integration
  // pointing outside the managed worktrees root is refused outright.
  const noIntegration = executingMission(daemon, project.id, "mission-no-integration");
  const refused = await postJson<{ error: { code: string } }>(
    `${url}/api/missions/${noIntegration.id}/open`,
    { target: "editor" },
    controlHeaders(daemon),
  );
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "integration_unavailable");

  daemon.store.recordMissionIntegration({
    id: "integration-unsafe",
    missionId: noIntegration.id,
    branch: "kuro/mission-no-integration/integration",
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: [],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: root,
  });
  const unsafe = await postJson<{ error: { code: string } }>(
    `${url}/api/missions/${noIntegration.id}/open`,
    { target: "editor" },
    controlHeaders(daemon),
  );
  assert.equal(unsafe.status, 403);
  assert.equal(unsafe.body.error.code, "unsafe_external_path");
  assert.equal(launches.length, 1);

});

test("the external launcher builds an argument vector, never a shell string", async () => {
  const { externalCommand } = await import("../src/externalLauncher.ts");
  assert.deepEqual(externalCommand("editor", "/tmp/a b", "darwin"), {
    command: "open",
    args: ["/tmp/a b"],
  });
  assert.deepEqual(externalCommand("terminal", "/tmp/a b", "darwin"), {
    command: "open",
    args: ["-a", "Terminal", "/tmp/a b"],
  });
  assert.deepEqual(externalCommand("editor", "/tmp/a b", "linux"), {
    command: "xdg-open",
    args: ["/tmp/a b"],
  });
  assert.deepEqual(externalCommand("terminal", "/tmp/a b", "linux"), {
    command: "x-terminal-emulator",
    args: ["--working-directory=/tmp/a b"],
  });
  assert.deepEqual(externalCommand("editor", "C:\\repo", "win32"), {
    command: "cmd",
    args: ["/c", "start", "", "C:\\repo"],
  });
});

test("a Mission's Workbench read models are empty but valid before any work", async (t) => {
  const { daemon, url, businessRepo } = await setup(t);
  const project = await registerProject(url, businessRepo);
  const mission = daemon.store.createMission({
    id: "mission-empty",
    projectId: project.id,
    objective: "Nothing has happened yet",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  const usage = await getJson<MissionTokenUsage>(
    `${url}/api/missions/${mission.id}/token-usage`,
  );
  assert.deepEqual(usage.body.total, { inputTokens: 0, outputTokens: 0 });
  const diff = await getJson<{ error: { code: string } }>(
    `${url}/api/missions/${mission.id}/integration/diff`,
  );
  assert.equal(diff.status, 409);
  assert.equal(diff.body.error.code, "integration_unavailable");
});
