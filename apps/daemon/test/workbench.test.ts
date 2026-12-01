import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type {
  HarnessAdapter,
  HarnessRunRequest,
  HarnessStreamEvent,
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
import { descriptorFor, specFor } from "../src/harness/specs.ts";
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
  options: {
    slowCoder?: boolean;
    coderDelayMs?: number;
    coderWrites?: boolean;
    codexAdapter?: HarnessAdapter;
    opencodeGracefulCancel?: boolean;
  } = {},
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
      options.codexAdapter ??
        new FakeHarnessAdapter({
          id: "codex",
          delayMs:
            options.coderDelayMs ?? (options.slowCoder === true ? 4_000 : 0),
          onRun: async (request) => {
            if (options.coderWrites !== true) return;
            await writeFile(
              path.join(request.projectPath, "src.ts"),
              "export const answer = 43;\n",
              "utf8",
            );
          },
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

/** A codex Worker Harness that writes only when the test releases its gate. */
class GatedCodexAdapter implements HarnessAdapter {
  readonly descriptor = descriptorFor(specFor("codex"), {
    installed: true,
    version: "0.0.0-gated",
    binaryPath: null,
  });

  private readonly gate: Promise<void>;

  constructor(gate: Promise<void>) {
    this.gate = gate;
  }

  async *run(
    request: HarnessRunRequest,
    signal?: AbortSignal,
  ): AsyncIterable<HarnessStreamEvent> {
    // Write BEFORE the gate: the live diff must show real progress while the
    // attempt is still running and before any ChangeSet exists.
    await writeFile(
      path.join(request.projectPath, "src.ts"),
      "export const answer = 43;\n",
      "utf8",
    );
    await writeFile(
      path.join(request.projectPath, "notes.md"),
      "a brand new untracked note\n",
      "utf8",
    );
    yield { type: "output", text: "Wrote src.ts; waiting for the gate…\n" };
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("gated Worker Run aborted"));
        return;
      }
      signal?.addEventListener(
        "abort",
        () => reject(new Error("gated Worker Run aborted")),
        { once: true },
      );
      void this.gate.then(resolve);
    });
    yield { type: "completed", summary: "Updated src.ts" };
  }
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

test("the external launcher resolves a direct executable and never routes through a shell", async () => {
  const {
    createExternalLauncher,
    externalCommand,
    splitCommandLine,
  } = await import("../src/externalLauncher.ts");

  const fakeFinder = (available: string[]) => (name: string) =>
    available.includes(name) ? `/usr/bin/${name}` : null;

  // The directory is always one argv element, never shell text.
  assert.deepEqual(
    externalCommand("editor", "/tmp/a b", {
      platform: "linux",
      env: {},
      findExecutable: fakeFinder(["code"]),
    }),
    { command: "/usr/bin/code", args: ["/tmp/a b"] },
  );
  assert.deepEqual(
    externalCommand("terminal", "/tmp/a b", {
      platform: "darwin",
      env: {},
      findExecutable: fakeFinder(["open"]),
    }),
    { command: "/usr/bin/open", args: ["-a", "Terminal", "/tmp/a b"] },
  );
  // Windows never invokes cmd.exe.
  const windows = externalCommand("terminal", "C:\\repo", {
    platform: "win32",
    env: {},
    findExecutable: fakeFinder(["wt.exe"]),
  });
  assert.equal(windows.command, "/usr/bin/wt.exe");
  assert.deepEqual(windows.args, ["-d", "C:\\repo"]);
  assert.ok(!windows.command.toLowerCase().includes("cmd"));

  // A configured terminal is used directly (never via a shell).
  assert.deepEqual(
    externalCommand("terminal", "/tmp/a b", {
      platform: "win32",
      env: { KURO_TERMINAL: "wt" },
      findExecutable: fakeFinder(["wt.exe"]),
    }),
    { command: "/usr/bin/wt.exe", args: ["-d", "/tmp/a b"] },
  );
  assert.deepEqual(
    externalCommand("terminal", "/tmp/a b", {
      platform: "linux",
      env: { KURO_TERMINAL: "kitty --single-instance" },
      findExecutable: fakeFinder(["kitty"]),
    }),
    { command: "/usr/bin/kitty", args: ["--single-instance", "/tmp/a b"] },
  );
  // A configured macOS app bundle opens with `open -a`, not Finder.
  assert.deepEqual(
    externalCommand("editor", "/tmp/a b", {
      platform: "darwin",
      env: { KURO_EDITOR_APP: "Cursor" },
      findExecutable: fakeFinder(["open"]),
    }),
    { command: "/usr/bin/open", args: ["-a", "Cursor", "/tmp/a b"] },
  );

  // A configured editor keeps its static flags and appends the directory.
  assert.deepEqual(
    externalCommand("editor", "/tmp/a b", {
      platform: "linux",
      env: { KURO_EDITOR: 'code --reuse-window --user-data-dir "/tmp/data dir"' },
      findExecutable: fakeFinder(["code"]),
    }),
    {
      command: "/usr/bin/code",
      args: [
        "--reuse-window",
        "--user-data-dir",
        "/tmp/data dir",
        "/tmp/a b",
      ],
    },
  );
  // Nothing is expanded by a shell.
  assert.deepEqual(splitCommandLine('code "$(rm -rf /)" `x`'), [
    "code",
    "$(rm -rf /)",
    "`x`",
  ]);
  // No editor at all is a clean, actionable failure — never a file manager.
  assert.throws(
    () =>
      externalCommand("editor", "/tmp/a b", {
        platform: "linux",
        env: {},
        findExecutable: fakeFinder([]),
      }),
    /KURO_EDITOR/,
  );

  // The launched child is detached with an argv vector and shell: false.
  const calls: {
    command: string;
    args: readonly string[];
    options: { shell?: boolean; cwd?: string };
  }[] = [];
  const launcher = createExternalLauncher({
    platform: "linux",
    env: {},
    findExecutable: fakeFinder(["code"]),
    spawn: (command, args, spawnOptions) => {
      calls.push({ command, args, options: spawnOptions });
      return {
        once(event: "error" | "spawn", listener: (() => void) | ((error: Error) => void)) {
          if (event === "spawn") (listener as () => void)();
          return undefined;
        },
        unref() {},
      };
    },
  });
  await launcher.open("editor", "/tmp/a b");
  assert.deepEqual(calls, [
    {
      command: "/usr/bin/code",
      args: ["/tmp/a b"],
      options: {
        detached: true,
        stdio: "ignore",
        cwd: "/tmp/a b",
        shell: false,
      },
    },
  ]);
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

test("a Worker Run diff answers from the live worktree before its ChangeSet exists", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { daemon, url, businessRepo } = await setup(t, {
    codexAdapter: new GatedCodexAdapter(gate),
  });
  const project = await registerProject(url, businessRepo);
  const mission = executingMission(daemon, project.id, "mission-live-diff");

  const running = await daemon.dispatch.dispatch(mission.id, {
    objective: "Write src.ts slowly",
    acceptanceCriteria: [],
    writeScope: ["src.ts", "notes.md"],
    dependsOn: [],
    agentId: "coder",
  });
  await waitForRunningRun(daemon, running.workerRunId);
  const live = await waitFor(
    async () => {
      const response = await getJson<import("@kuro/core").WorkerRunDiff>(
        `${url}/api/missions/${mission.id}/worker-runs/${running.workerRunId}/diff`,
      );
      return response.status === 200 && response.body.patch.length > 0
        ? response.body
        : null;
    },
    { label: "the live worktree diff" },
  );
  assert.equal(live.source, "worktree");
  assert.match(live.patch, /answer = 43/);
  assert.deepEqual([...live.changedFiles].sort(), ["notes.md", "src.ts"]);
  assert.deepEqual(live.untrackedFiles, ["notes.md"]);

  // Once the attempt delivers, the same endpoint answers from its ChangeSet.
  release();
  await daemon.dispatch.waitFor(mission.id, running.workerRunId);
  const fromChangeSet = await waitFor(
    async () => {
      const response = await getJson<import("@kuro/core").WorkerRunDiff>(
        `${url}/api/missions/${mission.id}/worker-runs/${running.workerRunId}/diff`,
      );
      return response.body.source === "changeset" ? response.body : null;
    },
    { label: "the ChangeSet diff" },
  );
  assert.match(fromChangeSet.patch, /answer = 43/);

  const unknown = await getJson<{ error: { code: string } }>(
    `${url}/api/missions/${mission.id}/worker-runs/run-ghost/diff`,
  );
  assert.equal(unknown.status, 404);
});

test("a paused Worker Run checkpoint survives a real Daemon restart", async (t) => {
  const { daemon, url, businessRepo, root, worktreesRoot } = await setup(t, {
    coderWrites: true,
    coderDelayMs: 5_000,
  });
  const project = await registerProject(url, businessRepo);
  const mission = executingMission(daemon, project.id, "mission-pause-restart");

  const dispatched = await daemon.dispatch.dispatch(mission.id, {
    objective: "Write src.ts then get paused",
    acceptanceCriteria: [],
    writeScope: ["src.ts"],
    dependsOn: [],
    agentId: "coder",
  });
  await waitForRunningRun(daemon, dispatched.workerRunId);
  const running = await waitFor(
    async () => {
      const workerRun = daemon.store.getWorkerRun(dispatched.workerRunId);
      if (workerRun?.worktreePath == null) return null;
      try {
        const content = await readFile(
          path.join(workerRun.worktreePath, "src.ts"),
          "utf8",
        );
        const info = await stat(workerRun.worktreePath);
        return info.isDirectory() && content.includes("answer = 43")
          ? workerRun
          : null;
      } catch {
        return null;
      }
    },
    { label: "the Worker Run to write into its worktree" },
  );

  const paused = await postJson<WorkerRunControlResult>(
    `${url}/api/missions/${mission.id}/worker-runs/${dispatched.workerRunId}/control`,
    { action: "pause" },
    controlHeaders(daemon),
  );
  assert.equal(paused.status, 200);
  assert.equal(paused.body.applied, true);
  assert.equal(paused.body.workerRun.state, "cancelled");
  assert.ok(paused.body.checkpointCommit, "a pause commits a checkpoint");
  const preserved = daemon.store.getWorkerRun(dispatched.workerRunId);
  assert.equal(preserved?.preservedWorktree, true);
  assert.ok(running.worktreePath);
  assert.ok(running.branch);

  // A paused attempt keeps its checkout, so its diff stays reviewable.
  const pausedDiff = await getJson<import("@kuro/core").WorkerRunDiff>(
    `${url}/api/missions/${mission.id}/worker-runs/${dispatched.workerRunId}/diff`,
  );
  assert.equal(pausedDiff.status, 200);
  assert.equal(pausedDiff.body.source, "worktree");
  assert.match(pausedDiff.body.patch, /answer = 43/);

  // Restart the Daemon on the same runtime store and worktrees root: boot sweep
  // must keep the paused checkpoint checkout AND its branch.
  await daemon.stop();
  const restarted = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot,
    port: 0,
    adapters: [
      new FakeHarnessAdapter({ id: "claude", onRun: async () => {} }),
      new FakeHarnessAdapter({ id: "codex", onRun: async () => {} }),
      new FakeHarnessAdapter({ id: "opencode", onRun: async () => {} }),
      new FakeHarnessAdapter({ id: "pi", onRun: async () => {} }),
    ],
    externalSkillsDirs: [],
  });
  t.after(() => restarted.stop());
  await restarted.start();
  assert.equal(
    restarted.store.getWorkerRun(dispatched.workerRunId)?.preservedWorktree,
    true,
  );
  assert.equal((await stat(running.worktreePath as string)).isDirectory(), true);
  assert.match(
    await runGit(businessRepo, ["branch", "--list", running.branch as string]),
    new RegExp((running.branch as string).replace(/[/\\]/g, "\\$&")),
  );
});

test("cross-Mission overlaps ignore superseded ChangeSets and finished Tasks", async (t) => {
  const { daemon, url, businessRepo } = await setup(t);
  const project = await registerProject(url, businessRepo);

  const missionA = executingMission(daemon, project.id, "mission-claims-a");
  const missionB = executingMission(daemon, project.id, "mission-claims-b");
  const taskA = daemon.store.createTask({
    id: "task-claims-a",
    missionId: missionA.id,
    objective: "First attempt",
  });
  const runA = daemon.store.createWorkerRun({
    id: "run-claims-a",
    missionId: missionA.id,
    taskId: taskA.id,
    agentId: "coder",
    harnessId: "codex",
  });
  const runA2 = daemon.store.createWorkerRun({
    id: "run-claims-a2",
    missionId: missionA.id,
    taskId: taskA.id,
    agentId: "coder",
    harnessId: "codex",
    attempt: 2,
  });
  const changeset = (
    id: string,
    workerRunId: string,
    changedFiles: string[],
  ) => ({
    id,
    missionId: missionA.id,
    taskId: taskA.id,
    workerRunId,
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    branch: "kuro/claims",
    changedFiles,
    diffStat: {
      filesChanged: changedFiles.length,
      insertions: 1,
      deletions: 0,
    },
    patch: "diff --git a/src.ts b/src.ts",
  });
  // The first delivery is superseded by the retry; only `other.ts` is current.
  daemon.store.createChangeSet(changeset("cs-old", runA.id, ["src.ts"]));
  daemon.store.createChangeSet(changeset("cs-new", runA2.id, ["other.ts"]));

  // A FINISHED Task's old write scope no longer claims anything.
  const finished = daemon.store.createTask({
    id: "task-claims-finished",
    missionId: missionB.id,
    objective: "Finished work",
    writeScope: ["src.ts"],
  });
  daemon.store.updateTaskState(finished.id, "running");
  daemon.store.updateTaskState(finished.id, "completed");
  assert.deepEqual(
    (await getJson<{ overlaps: ProjectFileOverlap[] }>(
      `${url}/api/projects/${project.id}/file-overlaps`,
    )).body.overlaps,
    [],
  );

  // An in-flight Task still claims its intended write scope.
  daemon.store.createTask({
    id: "task-claims-active",
    missionId: missionB.id,
    objective: "Active work",
    writeScope: ["other.ts"],
  });
  assert.deepEqual(
    (await getJson<{ overlaps: ProjectFileOverlap[] }>(
      `${url}/api/projects/${project.id}/file-overlaps`,
    )).body.overlaps,
    [{ path: "other.ts", missionIds: [missionA.id, missionB.id].sort() }],
  );
});
