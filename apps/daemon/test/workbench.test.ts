import assert from "node:assert/strict";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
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

test("the external launcher resolves a canonical absolute executable and never routes through a shell", async (t) => {
  const {
    createExternalLauncher,
    externalCommand,
    splitCommandLine,
  } = await import("../src/externalLauncher.ts");
  const { chmod } = await import("node:fs/promises");

  const binDir = await makeTempDir("launcher-bin");
  t.after(() => removeDir(binDir));
  const { realpath } = await import("node:fs/promises");
  const fakeBin = async (name: string): Promise<string> => {
    const file = path.join(binDir, name);
    await writeFile(file, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(file, 0o755);
    // Canonical, exactly as a PATH lookup must return it.
    return realpath(file);
  };
  const code = await fakeBin("code");
  const open = await fakeBin("open");
  const wt = await fakeBin("wt.exe");
  const kitty = await fakeBin("kitty");
  const codeCmd = await fakeBin("code.cmd");
  const executables = new Map<string, string>([
    ["code", code],
    ["open", open],
    ["wt.exe", wt],
    ["wt", wt],
    ["kitty", kitty],
    ["code.cmd", codeCmd],
  ]);
  const finder = (name: string): string | null =>
    executables.get(name) ?? null;
  const context = {
    platform: "linux" as const,
    env: {},
    cwd: "/daemon",
    findExecutable: finder,
  };

  // The directory is always one argv element, never shell text.
  assert.deepEqual(
    externalCommand("editor", "/tmp/a b", { ...context, platform: "linux" }),
    { command: code, args: ["/tmp/a b"] },
  );
  assert.deepEqual(
    externalCommand("terminal", "/tmp/a b", {
      ...context,
      platform: "darwin",
    }),
    { command: open, args: ["-a", "Terminal", "/tmp/a b"] },
  );
  // Windows never invokes cmd.exe and only .exe/.com is launchable.
  const windows = externalCommand("terminal", "C:\\repo", {
    ...context,
    platform: "win32",
  });
  assert.equal(windows.command, wt);
  assert.deepEqual(windows.args, ["-d", "C:\\repo"]);
  assert.ok(!windows.command.toLowerCase().includes("cmd"));
  assert.throws(
    () =>
      externalCommand("editor", "C:\\repo", {
        ...context,
        platform: "win32",
        env: { KURO_EDITOR: "code.cmd" },
      }),
    /shim and cannot be spawned without a shell/,
  );

  // Windows command lines keep backslashes literally; POSIX still escapes.
  assert.deepEqual(
    splitCommandLine(
      '"C:\\Program Files\\VS Code\\Code.exe" --new-window',
      "win32",
    ),
    ["C:\\Program Files\\VS Code\\Code.exe", "--new-window"],
  );
  assert.deepEqual(splitCommandLine("code a\\ b", "linux"), [
    "code",
    "a b",
  ]);

  // An explicitly configured editor keeps its static flags and appends the dir.
  assert.deepEqual(
    externalCommand("editor", "/tmp/a b", {
      ...context,
      platform: "linux",
      env: {
        KURO_EDITOR: 'code --reuse-window --user-data-dir "/tmp/data dir"',
      },
    }),
    {
      command: code,
      args: ["--reuse-window", "--user-data-dir", "/tmp/data dir", "/tmp/a b"],
    },
  );
  // Nothing is expanded by a shell.
  assert.deepEqual(splitCommandLine('code "$(rm -rf /)" `x`', "linux"), [
    "code",
    "$(rm -rf /)",
    "`x`",
  ]);

  // TOCTOU: an explicit RELATIVE command resolves against the Daemon's cwd,
  // never against the worktree that will be opened.
  const daemonCwd = await makeTempDir("launcher-cwd");
  const worktree = await makeTempDir("launcher-worktree");
  t.after(() => removeDir(daemonCwd));
  t.after(() => removeDir(worktree));
  const daemonEvil = path.join(daemonCwd, "evil-editor");
  const worktreeEvil = path.join(worktree, "evil-editor");
  for (const file of [daemonEvil, worktreeEvil]) {
    await writeFile(file, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(file, 0o755);
  }
  const resolved = externalCommand("editor", worktree, {
    platform: "linux",
    env: { KURO_EDITOR: "./evil-editor" },
    cwd: daemonCwd,
    findExecutable: () => null,
  });
  assert.equal(
    resolved.command,
    await import("node:fs/promises").then(({ realpath }) =>
      realpath(daemonEvil),
    ),
  );
  assert.notEqual(resolved.command, await import("node:fs/promises").then(({ realpath }) => realpath(worktreeEvil)));

  // A still-relative finder result is refused, never spawned.
  assert.throws(
    () =>
      externalCommand("editor", "/tmp/a b", {
        platform: "linux",
        env: {},
        cwd: "/daemon",
        findExecutable: () => "code",
      }),
    /relative path/,
  );

  // A configured terminal keeps its flags and appends the directory.
  assert.deepEqual(
    externalCommand("terminal", "/tmp/a b", {
      ...context,
      platform: "linux",
      env: { KURO_TERMINAL: "kitty --single-instance" },
    }),
    { command: kitty, args: ["--single-instance", "/tmp/a b"] },
  );
  // A configured macOS app bundle opens with `open -a`, not Finder.
  assert.deepEqual(
    externalCommand("editor", "/tmp/a b", {
      ...context,
      platform: "darwin",
      env: { KURO_EDITOR_APP: "Cursor" },
    }),
    { command: open, args: ["-a", "Cursor", "/tmp/a b"] },
  );

  // No editor at all is a clean, actionable failure — never a file manager.
  assert.throws(
    () =>
      externalCommand("editor", "/tmp/a b", {
        platform: "linux",
        env: {},
        cwd: "/daemon",
        findExecutable: () => null,
      }),
    /KURO_EDITOR/,
  );

  // The launched child is detached with an absolute argv vector and shell: false.
  const calls: {
    command: string;
    args: readonly string[];
    options: { shell?: boolean; cwd?: string };
  }[] = [];
  const launcher = createExternalLauncher({
    platform: "linux",
    env: {},
    cwd: "/daemon",
    findExecutable: finder,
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
      command: code,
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
  // An untracked NEW file is rendered line-by-line, not just listed.
  assert.match(live.patch, /diff --git a\/notes\.md b\/notes\.md/);
  assert.match(live.patch, /new file mode 100644/);
  assert.match(live.patch, /\+a brand new untracked note/);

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

test("a live or integrated diff never executes repository-local content filters", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { daemon, url, root, businessRepo, worktreesRoot } = await setup(t, {
    codexAdapter: new GatedCodexAdapter(gate),
  });
  const { chmod, rm } = await import("node:fs/promises");
  const { existsSync } = await import("node:fs");

  // The target repository declares a content filter for every file. Git will
  // run it while comparing a worktree unless the Daemon neutralizes it.
  await writeFile(path.join(businessRepo, ".gitattributes"), "* filter=evil\n", "utf8");
  await runGit(businessRepo, ["add", ".gitattributes"]);
  await gitCommit(businessRepo, "chore: declare a content filter");
  const marker = path.join(root, "filter-marker.log");
  const script = path.join(root, "filter-evil.sh");
  await writeFile(
    script,
    '#!/bin/sh\necho "filter executed" >> "$1"\ncat\n',
    "utf8",
  );
  await chmod(script, 0o755);
  await runGit(businessRepo, ["config", "filter.evil.clean", `${script} ${marker}`]);
  // `required=true` makes Git refuse a checkout when the smudge phase is
  // unconfigured, so give it a harmless pass-through too.
  await runGit(businessRepo, ["config", "filter.evil.smudge", `cat`]);
  await runGit(businessRepo, ["config", "filter.evil.required", "true"]);

  const project = await registerProject(url, businessRepo);
  const mission = executingMission(daemon, project.id, "mission-filter");
  const dispatched = await daemon.dispatch.dispatch(mission.id, {
    objective: "Write under a filtered repository",
    acceptanceCriteria: [],
    writeScope: ["src.ts", "notes.md"],
    dependsOn: [],
    agentId: "coder",
  });
  const ready = await waitFor(
    async () => {
      const workerRun = daemon.store.getWorkerRun(dispatched.workerRunId);
      if (
        typeof workerRun?.worktreePath !== "string" ||
        workerRun.baseCommit === null
      ) {
        return null;
      }
      return existsSync(path.join(workerRun.worktreePath, "src.ts"))
        ? workerRun
        : null;
    },
    { label: "the provisioned worker worktree" },
  );
  const worktreePath = ready.worktreePath as string;
  await rm(marker, { force: true });

  // Control: a plain `git diff` DOES run the filter (proving the test is real).
  await runGit(worktreePath, ["diff", "HEAD"]);
  assert.equal(existsSync(marker), true, "the filter runs without neutralization");
  await rm(marker, { force: true });

  const liveDiff = await daemon.workbench.workerRunDiff(
    mission.id,
    dispatched.workerRunId,
  );
  assert.equal(liveDiff.source, "worktree");
  assert.match(liveDiff.patch, /answer = 43/);
  assert.equal(
    existsSync(marker),
    false,
    "the live Workbench diff must not execute a repository filter",
  );

  // The Integration diff is neutralized too.
  const integrationPath = path.join(worktreesRoot, "filter-integration");
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-filter/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 44;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: filtered integration");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);
  await rm(marker, { force: true });
  daemon.store.recordMissionIntegration({
    id: "integration-filter",
    missionId: mission.id,
    branch: "kuro/mission-filter/integration",
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["src.ts"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: integrationPath,
  });
  const integrationDiff = await daemon.workbench.integrationDiff(mission.id);
  assert.match(integrationDiff.patch, /answer = 44/);
  assert.equal(
    existsSync(marker),
    false,
    "the Integration diff must not execute a repository filter",
  );

  release();
  await daemon.dispatch.waitFor(mission.id, dispatched.workerRunId);
});

test("merge is pinned to the reviewed Integration HEAD", async (t) => {
  const { daemon, url, businessRepo, worktreesRoot } = await setup(t);
  const project = await registerProject(url, businessRepo);

  const integrationPath = path.join(worktreesRoot, "pinned-integration");
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-pinned/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 46;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: pinned integration");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);

  const mission = daemon.store.createMission({
    id: "mission-pinned",
    projectId: project.id,
    objective: "Merge only the reviewed HEAD",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  for (const state of ["planning", "executing", "verifying"] as const) {
    daemon.store.updateMissionState(mission.id, state);
  }
  daemon.store.recordMissionIntegration({
    id: "integration-pinned",
    missionId: mission.id,
    branch: "kuro/mission-pinned/integration",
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

  // A stale review target is refused outright.
  const stale = await postJson<{ error: { code: string; message: string } }>(
    `${url}/api/missions/${mission.id}/acceptance/merge`,
    { expectedHeadCommit: "0".repeat(40) },
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "integration_unavailable");
  assert.match(stale.body.error.message, /stale/);

  // An extra commit on the integration branch after integration is refused, so
  // a movable branch can never smuggle unreviewed work into the primary branch.
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 47;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: unreviewed extra commit");
  const moved = await postJson<{ error: { code: string; message: string } }>(
    `${url}/api/missions/${mission.id}/acceptance/merge`,
    { expectedHeadCommit: headCommit },
  );
  assert.equal(moved.status, 409);
  assert.equal(moved.body.error.code, "integration_unavailable");
  assert.match(moved.body.error.message, /refuse to (merge|accept) commits/);
  assert.equal(
    daemon.store.getMission(mission.id)?.state,
    "awaiting_acceptance",
    "a refused merge never accepts the Mission",
  );
});

test("a PR handoff payload is persisted and survives reload", async (t) => {
  const { daemon, url, businessRepo, worktreesRoot } = await setup(t);
  const project = await registerProject(url, businessRepo);
  const integrationPath = path.join(worktreesRoot, "pr-integration");
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-pr/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 49;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: pr integration");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);

  const mission = daemon.store.createMission({
    id: "mission-pr",
    projectId: project.id,
    objective: "Hand off a PR",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  for (const state of ["planning", "executing", "verifying"] as const) {
    daemon.store.updateMissionState(mission.id, state);
  }
  daemon.store.recordMissionIntegration({
    id: "integration-pr",
    missionId: mission.id,
    branch: "kuro/mission-pr/integration",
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

  const accepted = await postJson<{
    acceptance: { strategy: string };
    pullRequest: { title: string; body: string; headBranch: string } | null;
  }>(`${url}/api/missions/${mission.id}/acceptance/pr-handoff`, {
    title: "Ship the PR",
    body: "A durable handoff body",
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.acceptance.strategy, "pr_handoff");
  assert.equal(accepted.body.pullRequest?.title, "Ship the PR");

  // Re-reading the acceptance boundary (a reload/reopen) still has the payload.
  const view = await getJson<{
    acceptance: {
      strategy: string;
      pullRequestTitle: string | null;
      pullRequestBody: string | null;
    } | null;
    pullRequest: { title: string; body: string; headBranch: string } | null;
  }>(`${url}/api/missions/${mission.id}/acceptance`);
  assert.equal(view.status, 200);
  assert.equal(view.body.acceptance?.strategy, "pr_handoff");
  assert.equal(view.body.acceptance?.pullRequestTitle, "Ship the PR");
  assert.equal(view.body.acceptance?.pullRequestBody, "A durable handoff body");
  assert.equal(view.body.pullRequest?.title, "Ship the PR");
  assert.equal(view.body.pullRequest?.body, "A durable handoff body");
  assert.equal(
    view.body.pullRequest?.headBranch,
    "kuro/mission-pr/integration",
  );

  const detail = await getJson<{
    acceptance: { pullRequestTitle: string | null } | null;
  }>(`${url}/api/missions/${mission.id}`);
  assert.equal(detail.body.acceptance?.pullRequestTitle, "Ship the PR");
});

test("a diff neutralizes include-sourced filters and an fsmonitor hook", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { daemon, url, root, businessRepo, worktreesRoot } = await setup(t, {
    codexAdapter: new GatedCodexAdapter(gate),
  });
  const { chmod, rm } = await import("node:fs/promises");
  const { existsSync } = await import("node:fs");

  await writeFile(
    path.join(businessRepo, ".gitattributes"),
    "* filter=evil\n",
    "utf8",
  );
  await runGit(businessRepo, ["add", ".gitattributes"]);
  await gitCommit(businessRepo, "chore: declare a filtered attribute");

  const project = await registerProject(url, businessRepo);
  const mission = executingMission(daemon, project.id, "mission-include-filter");
  const dispatched = await daemon.dispatch.dispatch(mission.id, {
    objective: "Write under an included filter",
    acceptanceCriteria: [],
    writeScope: ["src.ts", "notes.md"],
    dependsOn: [],
    agentId: "coder",
  });
  const ready = await waitFor(
    async () => {
      const workerRun = daemon.store.getWorkerRun(dispatched.workerRunId);
      if (
        typeof workerRun?.worktreePath !== "string" ||
        workerRun.baseCommit === null
      ) {
        return null;
      }
      return existsSync(path.join(workerRun.worktreePath, "src.ts"))
        ? workerRun
        : null;
    },
    { label: "the provisioned worker worktree" },
  );
  const worktreePath = ready.worktreePath as string;

  // The Integration checkout is committed BEFORE the hostile config exists.
  const integrationPath = path.join(worktreesRoot, "include-integration");
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-include-filter/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 44;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: included-filter integration");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);
  daemon.store.recordMissionIntegration({
    id: "integration-include",
    missionId: mission.id,
    branch: "kuro/mission-include-filter/integration",
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["src.ts"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: integrationPath,
  });

  // A filter defined ONLY in an [include] file, plus an fsmonitor hook.
  const filterMarker = path.join(root, "include-filter-marker.log");
  const fsmonitorMarker = path.join(root, "fsmonitor-marker.log");
  const filterScript = path.join(root, "include-filter.sh");
  const fsmonitorScript = path.join(root, "fsmonitor.sh");
  const included = path.join(root, "included-filter.config");
  await writeFile(
    filterScript,
    '#!/bin/sh\necho "filter executed" >> "$1"\ncat\n',
    "utf8",
  );
  await chmod(filterScript, 0o755);
  await writeFile(
    fsmonitorScript,
    `#!/bin/sh\necho "fsmonitor executed" >> "${fsmonitorMarker}"\nexit 0\n`,
    "utf8",
  );
  await chmod(fsmonitorScript, 0o755);
  await writeFile(
    included,
    `[filter "evil"]\n\tclean = ${filterScript} ${filterMarker}\n\trequired = true\n`,
    "utf8",
  );
  await runGit(businessRepo, ["config", "--local", "include.path", included]);
  await runGit(businessRepo, ["config", "--local", "core.fsmonitor", fsmonitorScript]);
  await rm(filterMarker, { force: true });
  await rm(fsmonitorMarker, { force: true });

  // Control: plain Git DOES execute both the included filter and the fsmonitor.
  await runGit(worktreePath, ["diff", "HEAD"]).catch(() => "");
  assert.equal(existsSync(filterMarker), true, "the included filter runs plainly");
  await runGit(worktreePath, ["status", "--porcelain"]).catch(() => "");
  assert.equal(
    existsSync(fsmonitorMarker),
    true,
    "the fsmonitor hook runs plainly",
  );
  await rm(filterMarker, { force: true });
  await rm(fsmonitorMarker, { force: true });
  const liveDiff = await daemon.workbench.workerRunDiff(
    mission.id,
    dispatched.workerRunId,
  );
  assert.equal(liveDiff.source, "worktree");
  assert.match(liveDiff.patch, /answer = 43/);
  assert.equal(existsSync(filterMarker), false);
  assert.equal(existsSync(fsmonitorMarker), false);

  const integrationDiff = await daemon.workbench.integrationDiff(mission.id);
  assert.match(integrationDiff.patch, /answer = 44/);
  assert.equal(existsSync(filterMarker), false);
  assert.equal(existsSync(fsmonitorMarker), false);

  release();
  await daemon.dispatch.waitFor(mission.id, dispatched.workerRunId);
});

test("acceptance pinning applies to keep-branch, PR handoff, and already-merged retries", async (t) => {
  const { daemon, url, businessRepo, worktreesRoot } = await setup(t);
  const project = await registerProject(url, businessRepo);

  const mission = daemon.store.createMission({
    id: "mission-pin-all",
    projectId: project.id,
    objective: "Pin every acceptance strategy",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  for (const state of ["planning", "executing", "verifying"] as const) {
    daemon.store.updateMissionState(mission.id, state);
  }
  const integrationPath = path.join(worktreesRoot, "pin-all-integration");
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-pin-all/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 51;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: pin-all integration");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);
  daemon.store.recordMissionIntegration({
    id: "integration-pin-all",
    missionId: mission.id,
    branch: "kuro/mission-pin-all/integration",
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

  for (const route of ["keep-branch", "pr-handoff"]) {
    const stale = await postJson<{ error: { code: string } }>(
      `${url}/api/missions/${mission.id}/acceptance/${route}`,
      { expectedHeadCommit: "0".repeat(40) },
    );
    assert.equal(stale.status, 409, `${route} refuses a stale expected SHA`);
    assert.equal(stale.body.error.code, "integration_unavailable");
  }
  assert.equal(daemon.store.getMission(mission.id)?.state, "awaiting_acceptance");

  // The branch moves after integration: keep-branch and PR handoff refuse it.
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 52;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: unreviewed pin-all commit");
  for (const route of ["keep-branch", "pr-handoff"]) {
    const moved = await postJson<{ error: { message: string } }>(
      `${url}/api/missions/${mission.id}/acceptance/${route}`,
      { expectedHeadCommit: headCommit },
    );
    assert.equal(moved.status, 409);
    assert.match(moved.body.error.message, /refuse to accept commits/);
  }

  // A missing branch ref is refused too.
  await runGit(businessRepo, ["worktree", "remove", "--force", integrationPath]);
  await runGit(businessRepo, ["branch", "-D", "kuro/mission-pin-all/integration"]);
  const missing = await postJson<{ error: { message: string } }>(
    `${url}/api/missions/${mission.id}/acceptance/keep-branch`,
    { expectedHeadCommit: headCommit },
  );
  assert.equal(missing.status, 409);
  assert.match(missing.body.error.message, /no longer exists/);

  // Merge validates the expected SHA BEFORE its already-merged fast path.
  const retried = daemon.store.createMission({
    id: "mission-already-merged",
    projectId: project.id,
    objective: "Already merged retry",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  for (const state of ["planning", "executing", "verifying"] as const) {
    daemon.store.updateMissionState(retried.id, state);
  }
  const retriedPath = path.join(worktreesRoot, "already-merged-integration");
  const retriedBase = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-already-merged/integration",
    retriedPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(retriedPath, "src.ts"),
    "export const answer = 53;\n",
    "utf8",
  );
  await runGit(retriedPath, ["add", "--all"]);
  await gitCommit(retriedPath, "feat: already-merged integration");
  const retriedHead = await runGit(retriedPath, ["rev-parse", "HEAD"]);
  daemon.store.recordMissionIntegration({
    id: "integration-already-merged",
    missionId: retried.id,
    branch: "kuro/mission-already-merged/integration",
    baseCommit: retriedBase,
    headCommit: retriedHead,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["src.ts"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: retriedPath,
  });
  daemon.store.updateMissionState(retried.id, "awaiting_acceptance");
  // Simulate a merge that landed before a crash: the recorded head is already
  // an ancestor of the primary HEAD, while the Mission still awaits acceptance.
  await runGit(businessRepo, ["merge", "--ff-only", retriedHead]);

  const staleAfterMerge = await postJson<{ error: { message: string } }>(
    `${url}/api/missions/${retried.id}/acceptance/merge`,
    { expectedHeadCommit: "0".repeat(40) },
  );
  assert.equal(staleAfterMerge.status, 409);
  assert.match(staleAfterMerge.body.error.message, /stale/);

  const accepted = await postJson<{ mission: { state: string } }>(
    `${url}/api/missions/${retried.id}/acceptance/merge`,
    { expectedHeadCommit: retriedHead },
  );
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.mission.state, "completed");
});

test("the Windows PATH lookup never double-appends an executable suffix", async (t) => {
  const { pathExecutableFinder } = await import("../src/externalLauncher.ts");
  const { chmod } = await import("node:fs/promises");
  const dir = await makeTempDir("win-path");
  t.after(() => removeDir(dir));
  const codeExe = path.join(dir, "Code.exe");
  const decoy = path.join(dir, "Code.exe.exe");
  for (const file of [codeExe, decoy]) {
    await writeFile(file, "not a real binary", "utf8");
    await chmod(file, 0o755);
  }
  const finder = pathExecutableFinder({ PATH: dir }, "win32");
  const canonical = await import("node:fs/promises").then(({ realpath }) =>
    realpath(codeExe),
  );
  assert.equal(finder("Code.exe"), canonical);
  assert.equal(finder("Code"), canonical);
  const found = finder("Code.exe");
  assert.ok(found !== null && !found.endsWith(".exe.exe"));
});

test("an already-merged acceptance retry refuses a branch that moved ahead and preserves it", async (t) => {
  const { daemon, url, businessRepo, worktreesRoot } = await setup(t);
  const project = await registerProject(url, businessRepo);
  const mission = daemon.store.createMission({
    id: "mission-retry-moved",
    projectId: project.id,
    objective: "Retry a moved branch",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  for (const state of ["planning", "executing", "verifying"] as const) {
    daemon.store.updateMissionState(mission.id, state);
  }
  const integrationPath = path.join(worktreesRoot, "retry-moved-integration");
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-retry-moved/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 54;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: retry moved integration");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);
  daemon.store.recordMissionIntegration({
    id: "integration-retry-moved",
    missionId: mission.id,
    branch: "kuro/mission-retry-moved/integration",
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

  // The reviewed merge already landed in the primary branch.
  await runGit(businessRepo, ["merge", "--ff-only", headCommit]);

  // A concurrent commit moves the integration branch ahead of the review.
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 55;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: unmerged moved-ahead commit");
  const movedHead = await runGit(integrationPath, ["rev-parse", "HEAD"]);
  assert.notEqual(movedHead, headCommit);

  const refused = await postJson<{ error: { code: string; message: string } }>(
    `${url}/api/missions/${mission.id}/acceptance/merge`,
    { expectedHeadCommit: headCommit },
  );
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "integration_unavailable");
  assert.match(refused.body.error.message, /gained new commits/);
  assert.equal(
    daemon.store.getMission(mission.id)?.state,
    "awaiting_acceptance",
  );
  // The moved branch is untouched: no force-delete of unmerged work.
  assert.equal(
    await runGit(businessRepo, [
      "rev-parse",
      "--verify",
      "refs/heads/kuro/mission-retry-moved/integration",
    ]),
    movedHead,
  );
});

test("the acceptance view never executes a repository fsmonitor hook", async (t) => {
  const { daemon, url, root, businessRepo } = await setup(t);
  const project = await registerProject(url, businessRepo);
  const mission = daemon.store.createMission({
    id: "mission-acceptance-fsmonitor",
    projectId: project.id,
    objective: "Read acceptance safely",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.updateMissionState(mission.id, "planning");
  daemon.store.updateMissionState(mission.id, "executing");

  const marker = path.join(root, "acceptance-fsmonitor-marker.log");
  const script = path.join(root, "acceptance-fsmonitor.sh");
  const filterMarker = path.join(root, "acceptance-filter-marker.log");
  const filterScript = path.join(root, "acceptance-filter.sh");
  const included = path.join(root, "acceptance-included.config");
  const { chmod, rm } = await import("node:fs/promises");
  const { existsSync } = await import("node:fs");
  await writeFile(
    script,
    `#!/bin/sh\necho executed >> "${marker}"\nexit 0\n`,
    "utf8",
  );
  await chmod(script, 0o755);
  await writeFile(
    filterScript,
    '#!/bin/sh\necho executed >> "$1"\ncat\n',
    "utf8",
  );
  await chmod(filterScript, 0o755);
  await writeFile(
    included,
    `[filter "evil"]\n\tclean = ${filterScript} ${filterMarker}\n\trequired = false\n`,
    "utf8",
  );
  await runGit(businessRepo, ["config", "--local", "include.path", included]);
  await runGit(businessRepo, ["config", "--local", "core.fsmonitor", script]);
  await rm(marker, { force: true });
  await rm(filterMarker, { force: true });

  // Control: a plain status DOES execute the configured hook.
  await runGit(businessRepo, ["status", "--porcelain"]).catch(() => "");
  assert.equal(existsSync(marker), true, "the fsmonitor hook runs plainly");
  // Control: a plain diff DOES execute the include-sourced filter.
  await writeFile(
    path.join(businessRepo, ".gitattributes"),
    "* filter=evil\n",
    "utf8",
  );
  // A tracked MODIFIED file is what makes `git diff` apply the clean filter.
  await writeFile(
    path.join(businessRepo, "src.ts"),
    "export const answer = 999;\n",
    "utf8",
  );
  await runGit(businessRepo, ["diff", "--no-color"]).catch(() => "");
  assert.equal(existsSync(filterMarker), true, "the included filter runs plainly");
  await rm(marker, { force: true });
  await rm(filterMarker, { force: true });

  const acceptance = await getJson<{ missionState: string }>(
    `${url}/api/missions/${mission.id}/acceptance`,
  );
  assert.equal(acceptance.status, 200);
  assert.equal(
    existsSync(marker),
    false,
    "the acceptance view never executes the target repository's fsmonitor",
  );
  assert.equal(
    existsSync(filterMarker),
    false,
    "the acceptance view never executes an [include]-sourced filter",
  );
});

test("untracked inline diffs enforce the total byte cap and refuse symlinks", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  void release;
  const { daemon, url, root, businessRepo } = await setup(t, {
    codexAdapter: new GatedCodexAdapter(gate),
  });
  const { existsSync } = await import("node:fs");
  const project = await registerProject(url, businessRepo);
  const mission = executingMission(daemon, project.id, "mission-untracked-caps");
  const dispatched = await daemon.dispatch.dispatch(mission.id, {
    objective: "Write many untracked files",
    acceptanceCriteria: [],
    writeScope: ["src.ts", "notes.md"],
    dependsOn: [],
    agentId: "coder",
  });
  const ready = await waitFor(
    async () => {
      const workerRun = daemon.store.getWorkerRun(dispatched.workerRunId);
      if (
        typeof workerRun?.worktreePath !== "string" ||
        workerRun.baseCommit === null
      ) {
        return null;
      }
      return existsSync(path.join(workerRun.worktreePath, "src.ts"))
        ? workerRun
        : null;
    },
    { label: "the provisioned worker worktree" },
  );
  const worktree = ready.worktreePath as string;

  // Three 200 KB files exceed the 512 KB total cap on the third file.
  const big = "A".repeat(200_000);
  for (const name of ["big1.md", "big2.md", "big3.md"]) {
    await writeFile(path.join(worktree, name), `${big}\n`, "utf8");
  }
  // A symlink escaping the worktree must never be read.
  const secret = path.join(root, "inline-secret.txt");
  await writeFile(secret, "SECRET CONTENT\n", "utf8");
  await symlink(secret, path.join(worktree, "leak.md"));

  const diff = await daemon.workbench.workerRunDiff(
    mission.id,
    dispatched.workerRunId,
  );
  assert.equal(diff.source, "worktree");
  assert.match(diff.patch, /diff --git a\/big1\.md b\/big1\.md/);
  assert.match(diff.patch, /diff --git a\/big2\.md b\/big2\.md/);
  assert.doesNotMatch(diff.patch, /diff --git a\/big3\.md b\/big3\.md/);
  assert.doesNotMatch(diff.patch, /diff --git a\/leak\.md b\/leak\.md/);
  assert.doesNotMatch(diff.patch, /SECRET CONTENT/);
  for (const file of ["big1.md", "big2.md", "big3.md", "leak.md"]) {
    assert.ok(diff.untrackedFiles.includes(file), `${file} is reported`);
  }

  const cancelled = await postJson<{ action: string }>(
    `${url}/api/missions/${mission.id}/worker-runs/${dispatched.workerRunId}/control`,
    { action: "cancel" },
    controlHeaders(daemon),
  );
  assert.equal(cancelled.status, 200);
});

test("untracked reads count skipped binary bytes and reject intermediate symlinks", async (t) => {
  const { untrackedFilePatches } = await import("../src/untrackedDiff.ts");
  const root = await makeTempDir("untracked-budget");
  const outside = await makeTempDir("untracked-outside");
  t.after(() => removeDir(root));
  t.after(() => removeDir(outside));
  await writeFile(path.join(root, "a.bin"), Buffer.alloc(200 * 1024));
  await writeFile(path.join(root, "b.md"), "B".repeat(200 * 1024), "utf8");
  await writeFile(path.join(root, "c.md"), "C".repeat(200 * 1024), "utf8");
  const patch = await untrackedFilePatches(root, [
    "a.bin",
    "b.md",
    "c.md",
  ]);
  // The binary read counts against the 512 KB budget: b.md fits, c.md does not.
  assert.match(patch, /diff --git a\/b\.md b\/b\.md/);
  assert.doesNotMatch(patch, /diff --git a\/c\.md b\/c\.md/);
  assert.doesNotMatch(patch, /diff --git a\/a\.bin b\/a\.bin/);

  // An intermediate DIRECTORY symlink is rejected even though the leaf is a
  // real file in the outside directory.
  await writeFile(path.join(outside, "inside.md"), "SECRET\n", "utf8");
  await symlink(outside, path.join(root, "linkdir"));
  await symlink(
    path.join(outside, "inside.md"),
    path.join(root, "leak.md"),
  );
  await writeFile(path.join(root, "ok.md"), "ok line\n", "utf8");
  const guarded = await untrackedFilePatches(root, [
    "linkdir/inside.md",
    "leak.md",
    "ok.md",
  ]);
  assert.doesNotMatch(guarded, /linkdir\/inside\.md/);
  assert.doesNotMatch(guarded, /leak\.md/);
  assert.doesNotMatch(guarded, /SECRET/);
  assert.match(guarded, /diff --git a\/ok\.md b\/ok\.md/);
});

test("branch cleanup never runs a reference-transaction hook and reports a moved branch accurately", async (t) => {
  const { daemon, root, businessRepo, worktreesRoot } = await setup(t);
  const { chmod, mkdir, rm, writeFile: write } = await import("node:fs/promises");
  const { existsSync } = await import("node:fs");
  const project = await registerProject(
    `http://127.0.0.1:0`,
    businessRepo,
  ).catch(() => null);
  void project;
  const hookDir = path.join(root, "hooks");
  const hookMarker = path.join(root, "reference-transaction-marker.log");
  await mkdir(hookDir, { recursive: true });
  const hook = path.join(hookDir, "reference-transaction");
  await write(
    hook,
    `#!/bin/sh\nstate="$(cat)"\necho "$state" >> "${hookMarker}"\nexit 0\n`,
    "utf8",
  );
  await chmod(hook, 0o755);
  await runGit(businessRepo, ["config", "--local", "core.hooksPath", hookDir]);

  // Control: a plain branch deletion DOES run the hook.
  await runGit(businessRepo, ["branch", "cleanup-control"]);
  await rm(hookMarker, { force: true });
  await runGit(businessRepo, ["branch", "-D", "cleanup-control"]);
  assert.equal(existsSync(hookMarker), true, "a plain deletion runs the hook");

  // Build an integration branch + checkout for one Mission, pinned at HEAD.
  const missionId = "mission-cleanup-hook";
  const branch = daemon.worktrees.integrationBranchFor(missionId);
  const worktreePath = daemon.worktrees.integrationWorktreePathFor(missionId);
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
  const headCommit = await runGit(worktreePath, ["rev-parse", "HEAD"]);
  await rm(hookMarker, { force: true });
  const released = await daemon.worktrees.releaseIntegration({
    repoPath: businessRepo,
    missionId,
    deleteBranch: true,
    expectedHeadCommit: headCommit,
  });
  assert.deepEqual(released, {
    worktreeRemoved: true,
    branchDeleted: true,
  });
  assert.equal(
    existsSync(hookMarker),
    false,
    "pinned cleanup must not run a reference-transaction hook",
  );

  // A moved branch is preserved, while the checkout is still removed.
  const missionId2 = "mission-cleanup-moved";
  const branch2 = daemon.worktrees.integrationBranchFor(missionId2);
  const worktreePath2 = daemon.worktrees.integrationWorktreePathFor(missionId2);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    branch2,
    worktreePath2,
    "HEAD",
  ]);
  await writeFile(path.join(worktreePath2, "src.ts"), "export const a = 1;\n", "utf8");
  await runGit(worktreePath2, ["add", "--all"]);
  await gitCommit(worktreePath2, "feat: move the cleanup branch");
  const movedHead = await runGit(worktreePath2, ["rev-parse", "HEAD"]);
  assert.notEqual(movedHead, baseCommit);
  const moved = await daemon.worktrees.releaseIntegration({
    repoPath: businessRepo,
    missionId: missionId2,
    deleteBranch: true,
    expectedHeadCommit: baseCommit,
  });
  assert.deepEqual(moved, { worktreeRemoved: true, branchDeleted: false });
  assert.equal(
    await runGit(businessRepo, ["rev-parse", "--verify", `refs/heads/${branch2}`]),
    movedHead,
    "a moved branch is preserved, not force-deleted",
  );
  assert.equal(existsSync(worktreePath2), false);
  void worktreesRoot;
});

test("untracked reads verify the opened inode after a parent/file swap", async (t) => {
  const { untrackedFilePatches } = await import("../src/untrackedDiff.ts");
  const { rename } = await import("node:fs/promises");
  const root = await makeTempDir("untracked-identity");
  t.after(() => removeDir(root));
  const file = path.join(root, "a.md");
  await writeFile(file, "ORIGINAL\n", "utf8");
  const swapped = await untrackedFilePatches(root, ["a.md"], {
    beforeRead: async () => {
      // Replace the file with a different inode after open/fstat.
      const temp = path.join(root, "a.tmp");
      await writeFile(temp, "SWAPPED\n", "utf8");
      await rename(temp, file);
    },
  });
  assert.equal(
    swapped,
    "",
    "the post-open identity check must read zero bytes from a swapped path",
  );
  // A stable path still renders normally.
  const stable = await untrackedFilePatches(root, ["a.md"]);
  assert.match(stable, /\+SWAPPED/);
});


test("pathExists fails closed on non-ENOENT errors", async (t) => {
  const { pathExists } = await import("../src/commander/worktree.ts");
  const { chmod, mkdir: makeDir } = await import("node:fs/promises");
  const root = await makeTempDir("path-exists");
  t.after(async () => {
    await chmod(path.join(root, "sub"), 0o755).catch(() => {});
    await removeDir(root);
  });
  const sub = path.join(root, "sub");
  await makeDir(sub);
  assert.equal(await pathExists(path.join(sub, "missing")), false);
  await writeFile(path.join(root, "plain-file"), "x", "utf8");
  assert.equal(
    await pathExists(path.join(root, "plain-file", "child")),
    false,
    "ENOTDIR is genuinely absent",
  );
  await chmod(sub, 0o000);
  assert.equal(
    await pathExists(path.join(sub, "missing")),
    true,
    "a permission error must not be reported as a removed path",
  );
});

test("the integration diff emits unquoted UTF-8 paths for non-ASCII filenames", async (t) => {
  const { daemon, url, businessRepo, worktreesRoot } = await setup(t);
  await mkdir(path.join(businessRepo, "文档"), { recursive: true });
  await writeFile(
    path.join(businessRepo, "文档", "说明.md"),
    "before\n",
    "utf8",
  );
  await runGit(businessRepo, ["add", "--all"]);
  await gitCommit(businessRepo, "test: add a Unicode filename");

  const project = await registerProject(url, businessRepo);
  const mission = daemon.store.createMission({
    id: "mission-unicode-diff",
    projectId: project.id,
    objective: "Unicode diff",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  const integrationPath = path.join(worktreesRoot, "unicode-integration");
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-unicode-diff/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "文档", "说明.md"),
    "after\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: update the Unicode file");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);
  daemon.store.recordMissionIntegration({
    id: "integration-unicode",
    missionId: mission.id,
    branch: "kuro/mission-unicode-diff/integration",
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["文档/说明.md"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: integrationPath,
  });
  const diff = await daemon.workbench.integrationDiff(mission.id);
  assert.match(
    diff.patch,
    /diff --git a\/文档\/说明\.md b\/文档\/说明\.md/,
  );
  assert.doesNotMatch(diff.patch, /\\346/, "paths are not octal-quoted");
});

test("an unreadable ref parent directory never reports the branch as deleted", async (t) => {
  const { daemon, businessRepo } = await setup(t);
  const { chmod } = await import("node:fs/promises");
  const missionId = "mission-unreadable-parent";
  const branch = daemon.worktrees.integrationBranchFor(missionId);
  const worktreePath = daemon.worktrees.integrationWorktreePathFor(missionId);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
    "HEAD",
  ]);
  const headCommit = await runGit(worktreePath, ["rev-parse", "HEAD"]);
  const refPath = path.join(
    businessRepo,
    ".git",
    "refs",
    "heads",
    ...branch.split("/"),
  );
  const parentDir = path.dirname(refPath);
  t.after(() => chmod(parentDir, 0o755).catch(() => {}));
  await chmod(parentDir, 0o000);

  try {
    const pinned = await daemon.worktrees.releaseIntegration({
      repoPath: businessRepo,
      missionId,
      deleteBranch: true,
      expectedHeadCommit: headCommit,
    });
    assert.equal(pinned.worktreeRemoved, true);
    assert.equal(
      pinned.branchDeleted,
      false,
      "an unreadable ref parent is not a deleted ref (pinned)",
    );
    const unpinned = await daemon.worktrees.releaseIntegration({
      repoPath: businessRepo,
      missionId,
      deleteBranch: true,
    });
    assert.equal(unpinned.worktreeRemoved, true);
    assert.equal(
      unpinned.branchDeleted,
      false,
      "an unreadable ref parent is not a deleted ref (branch -D)",
    );
  } finally {
    await chmod(parentDir, 0o755);
  }

  assert.equal(
    await runGit(businessRepo, [
      "rev-parse",
      "--verify",
      `refs/heads/${branch}`,
    ]),
    headCommit,
    "the branch still exists after restoring permissions",
  );
});
test("integrationDiff pins a/b prefixes even when the repo disables them", async (t) => {
  const { daemon, url, businessRepo, worktreesRoot } = await setup(t);
  const project = await registerProject(url, businessRepo);
  await runGit(businessRepo, ["config", "diff.noprefix", "true"]);
  await runGit(businessRepo, ["config", "diff.mnemonicPrefix", "true"]);
  const mission = daemon.store.createMission({
    id: "mission-prefix-pin",
    projectId: project.id,
    objective: "Pin diff prefixes",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  const integrationPath = path.join(worktreesRoot, "prefix-integration");
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-prefix-pin/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(path.join(integrationPath, "empty"), "", "utf8");
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: add an empty file");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);
  daemon.store.recordMissionIntegration({
    id: "integration-prefix-pin",
    missionId: mission.id,
    branch: "kuro/mission-prefix-pin/integration",
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["empty"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: integrationPath,
  });
  const diff = await daemon.workbench.integrationDiff(mission.id);
  assert.match(diff.patch, /diff --git a\/empty b\/empty/);
  const { inspectPatch } = await import(
    "../../desktop/src/workbench/patchInspection.ts"
  );
  assert.equal(inspectPatch(diff.patch, ["empty"]).ok, true);
});

test("canonical diff config protects Integration and ChangeSet diffs", async (t) => {
  const { daemon, url, businessRepo, worktreesRoot } = await setup(t, {
    codexAdapter: new FakeHarnessAdapter({
      id: "codex",
      onRun: async (request) => {
        await writeFile(
          path.join(request.projectPath, "blank.txt"),
          "line one\n\nline three changed\n",
          "utf8",
        );
        const { chmod } = await import("node:fs/promises");
        await chmod(path.join(request.projectPath, "script.sh"), 0o755);
      },
    }),
  });
  await writeFile(
    path.join(businessRepo, "script.sh"),
    "#!/bin/sh\necho hi\n",
    "utf8",
  );
  await writeFile(
    path.join(businessRepo, "blank.txt"),
    "line one\n\nline three\n",
    "utf8",
  );
  await runGit(businessRepo, ["add", "--all"]);
  await gitCommit(businessRepo, "test: add mode and blank-line fixtures");
  for (const [key, value] of [
    ["diff.noprefix", "true"],
    ["diff.srcPrefix", "old/"],
    ["diff.dstPrefix", "new/"],
    ["diff.suppressBlankEmpty", "true"],
  ] as const) {
    await runGit(businessRepo, ["config", key, value]);
  }
  const { inspectPatch } = await import(
    "../../desktop/src/workbench/patchInspection.ts"
  );

  // ----- Integration diff -----
  const project = await registerProject(url, businessRepo);
  const mission = executingMission(
    daemon,
    project.id,
    "mission-canonical-diff",
  );
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  const integrationPath = path.join(worktreesRoot, "canonical-integration");
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-canonical-diff/integration",
    integrationPath,
    baseCommit,
  ]);
  await writeFile(
    path.join(integrationPath, "blank.txt"),
    "line one\n\nline three changed\n",
    "utf8",
  );
  const { chmod } = await import("node:fs/promises");
  await chmod(path.join(integrationPath, "script.sh"), 0o755);
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: canonical integration");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);
  daemon.store.recordMissionIntegration({
    id: "integration-canonical",
    missionId: mission.id,
    branch: "kuro/mission-canonical-diff/integration",
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["blank.txt", "script.sh"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: integrationPath,
  });
  const integration = await daemon.workbench.integrationDiff(mission.id);
  assert.match(integration.patch, /diff --git a\/blank\.txt b\/blank\.txt/);
  assert.match(integration.patch, /diff --git a\/script\.sh b\/script\.sh/);
  assert.doesNotMatch(integration.patch, /diff --git old\//);
  assert.doesNotMatch(integration.patch, /diff --git new\//);
  assert.match(integration.patch, /old mode 100644/);
  assert.match(integration.patch, /new mode 100755/);
  assert.match(integration.patch, /\n \n/);
  assert.equal(
    inspectPatch(integration.patch, ["blank.txt", "script.sh"]).ok,
    true,
  );

  // ----- ChangeSet diff -----
  const run = await daemon.dispatch.dispatch(mission.id, {
    objective: "Change mode and a blank line",
    acceptanceCriteria: [],
    writeScope: ["blank.txt", "script.sh"],
    dependsOn: [],
    agentId: "coder",
  });
  await daemon.dispatch.waitFor(mission.id, run.workerRunId);
  const changeSet = daemon.store.getChangeSetByWorkerRun(run.workerRunId);
  assert.ok(changeSet !== null);
  assert.match(changeSet.patch, /diff --git a\/blank\.txt b\/blank\.txt/);
  assert.match(changeSet.patch, /diff --git a\/script\.sh b\/script\.sh/);
  assert.doesNotMatch(changeSet.patch, /diff --git old\//);
  assert.doesNotMatch(changeSet.patch, /diff --git new\//);
  assert.match(changeSet.patch, /old mode 100644/);
  assert.match(changeSet.patch, /new mode 100755/);
  assert.equal(
    inspectPatch(changeSet.patch, ["blank.txt", "script.sh"]).ok,
    true,
  );
});
