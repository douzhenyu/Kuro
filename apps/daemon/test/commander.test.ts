import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  ChangeSetRecord,
  HarnessAdapter,
  HarnessRunRequest,
  MissionDetail,
  MissionRecord,
  ProjectBinding,
} from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { descriptorFor, specFor } from "../src/harness/specs.ts";
import {
  gitCommit,
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  repositoryFingerprint,
  runGit,
  waitFor,
} from "./helpers.ts";

const execFileAsync = promisify(execFile);

/** The subset of Commander tools a scripted Leader uses. */
interface LeaderTools {
  listTools(): Promise<string[]>;
  call(name: string, args?: Record<string, unknown>): Promise<unknown>;
}

interface WorkerStatusBody {
  workerRun: {
    workerRunId: string;
    state: string;
    attempt: number;
    taskId: string;
    taskState: string;
    changeSetId: string | null;
    worktreePath: string | null;
    branch: string | null;
    contextSnapshotId: string | null;
    permissionMode: string;
    summary: string | null;
  };
  changeSet: ChangeSetRecord | null;
  friction: { kind: string; message: string }[];
}

interface SquadListBody {
  missionId: string;
  missionState: string;
  squadId: string;
  leaderAgentId: string;
  members: { agentId: string; harnessId: string; permissionMode: string }[];
}

type RunScript = (
  request: HarnessRunRequest,
  context: { signal: AbortSignal | undefined },
) => void | Promise<void>;

/**
 * A scripted Leader Session: it talks to the Daemon's Commander endpoint through
 * the real MCP client/transport, exactly as an external Harness would.
 */
function leaderScript(
  body: (tools: LeaderTools, request: HarnessRunRequest) => Promise<void>,
): RunScript {
  return async (request) => {
    const server = request.mcpServers?.[0];
    assert.ok(server, "a Squad Leader Session must receive the Commander endpoint");
    const client = new Client({ name: "fake-leader", version: "0.0.0" });
    // The Leader uses the bearer token the Daemon minted for this turn, exactly
    // as a real Harness would from its generated MCP config.
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: server.headers ?? {} },
    });
    await client.connect(transport);
    try {
      const tools: LeaderTools = {
        async listTools() {
          const result = await client.listTools();
          return result.tools.map((tool) => tool.name).sort();
        },
        async call(name, args = {}) {
          const result = (await client.callTool({
            name,
            arguments: args,
          })) as {
            content?: { type: string; text?: string }[];
            isError?: boolean;
          };
          const text = result.content?.find((entry) => entry.type === "text")?.text;
          if (result.isError) {
            throw new Error(text ?? `Commander tool ${name} failed`);
          }
          assert.ok(text, `Commander tool ${name} must return JSON text`);
          return JSON.parse(text) as unknown;
        },
      };
      await body(tools, request);
    } finally {
      await client.close().catch(() => {
        // The transport may already be closed by the daemon.
      });
    }
  };
}

/** A writable Agent that edits its isolated worktree and reports success. */
function writingWorker(file: string, content: string): RunScript {
  return async (request) => {
    await writeFile(path.join(request.projectPath, file), content, "utf8");
  };
}

/** A Run that never finishes on its own but honours cancellation. */
function hangingWorker(): RunScript {
  return async (_request, { signal }) => {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const timer = setTimeout(resolve, 30_000);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
  };
}

interface SetupOptions {
  setupHook?: string | null;
  leader?: RunScript;
  codex?: RunScript;
  opencode?: RunScript;
  /** Replaces the scripted Claude adapter (e.g. to observe session handles). */
  claudeAdapter?: HarnessAdapter;
  defaultWorkerTimeoutMs?: number;
  worktreeSetupTimeoutMs?: number;
  /** Configure the business repository (e.g. Git attributes) before boot. */
  prepareRepo?: (repo: string) => Promise<void>;
}

async function setup(t: TestContext, options: SetupOptions = {}) {
  const root = await makeTempDir("commander");
  t.after(() => removeDir(root));
  const businessRepo = await makeGitRepository(root, "delegation-repo");

  // A real setup script committed into the business repository, plus an
  // untracked .env that the per-Project hook must symlink into each worktree.
  // Ignored paths are what a real repository would not deliver as a Change.
  await writeFile(
    path.join(businessRepo, ".gitignore"),
    ".env\n.kuro-setup/\n",
    "utf8",
  );
  await writeFile(
    path.join(businessRepo, "scripts-setup.sh"),
    '#!/bin/sh\nmkdir -p .kuro-setup\nprintf "setup-ok" > .kuro-setup/marker\nln -s "$KURO_SOURCE_REPO/.env" .env\n',
    "utf8",
  );
  await runGit(businessRepo, ["add", ".gitignore", "scripts-setup.sh"]);
  await runGit(businessRepo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-verify",
    "-m",
    "chore: add worktree setup script",
  ]);
  await writeFile(path.join(businessRepo, ".env"), "SECRET=1\n", "utf8");
  if (options.prepareRepo) await options.prepareRepo(businessRepo);

  const defaultHook =
    options.setupHook === undefined
      ? `KURO_SOURCE_REPO='${businessRepo}' sh scripts-setup.sh`
      : options.setupHook;

  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    defaultWorkerTimeoutMs: options.defaultWorkerTimeoutMs ?? 5_000,
    ...(options.worktreeSetupTimeoutMs !== undefined
      ? { worktreeSetupTimeoutMs: options.worktreeSetupTimeoutMs }
      : {}),
    adapters: [
      options.claudeAdapter ??
        new FakeHarnessAdapter({
          id: "claude",
          onRun: options.leader ?? leaderScript(async () => {}),
        }),
      new FakeHarnessAdapter({
        id: "codex",
        onRun: options.codex ?? writingWorker("src.ts", "export const answer = 43;\n"),
      }),
      new FakeHarnessAdapter({
        id: "opencode",
        onRun: options.opencode ?? writingWorker("test.txt", "verified\n"),
      }),
      new FakeHarnessAdapter({ id: "pi" }),
    ],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();

  const before = await repositoryFingerprint(businessRepo);
  const project = await postJson<ProjectBinding>(`${url}/api/projects`, {
    name: "Delegation Project",
    path: businessRepo,
    squadId: "starter-squad",
    ...(defaultHook ? { setupHook: defaultHook } : {}),
  });
  assert.equal(project.status, 201);
  assert.equal(project.body.mode, "squad");

  return {
    daemon,
    url,
    root,
    businessRepo,
    businessBefore: before,
    project: project.body,
  };
}

async function startMission(
  url: string,
  projectId: string,
  objective: string,
): Promise<MissionRecord> {
  const started = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions`,
    { projectId, objective },
  );
  assert.equal(started.status, 202);
  return started.body.mission;
}

async function waitForMission(
  url: string,
  missionId: string,
  state: "completed" | "failed" = "completed",
): Promise<MissionDetail> {
  return waitFor(
    async () => {
      const detail = await getJson<MissionDetail>(
        `${url}/api/missions/${missionId}`,
      );
      if (
        detail.body.mission.state === "completed" ||
        detail.body.mission.state === "failed"
      ) {
        assert.equal(
          detail.body.mission.state,
          state,
          `Mission must settle as ${state}: ${detail.body.mission.failureReason ?? ""}`,
        );
        return detail.body;
      }
      return null;
    },
    { label: `Mission ${missionId} to settle`, timeoutMs: 20_000 },
  );
}

/** Polls worker_status until the attempt reaches a terminal state. */
async function awaitWorkerTerminal(
  tools: LeaderTools,
  workerRunId: string,
  timeoutMs = 15_000,
): Promise<WorkerStatusBody> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = (await tools.call("worker_status", {
      workerRunId,
    })) as WorkerStatusBody;
    if (
      ["completed", "failed", "cancelled", "timed_out", "interrupted"].includes(
        status.workerRun.state,
      )
    ) {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Worker Run ${workerRunId} never reached a terminal state`);
}

async function gitBranches(repo: string): Promise<string[]> {
  return (await runGit(repo, ["branch", "--format=%(refname:short)"]))
    .split("\n")
    .filter((line) => line.length > 0);
}

async function exists(target: string): Promise<boolean> {
  try {
    // `stat` (not `readFile`): a directory that still exists must be detected,
    // otherwise a leaked worktree would look "removed" forever.
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

test("a Squad Leader Session discovers and calls the Zod-validated Commander tools scoped to its Mission", async (t) => {
  const observed: {
    toolNames?: string[];
    squad?: SquadListBody;
    requests: HarnessRunRequest[];
  } = { requests: [] };

  const { url, project } = await setup(t, {
    leader: leaderScript(async (tools, request) => {
      observed.requests.push(request);
      observed.toolNames = await tools.listTools();
      observed.squad = (await tools.call("squad_list")) as SquadListBody;
    }),
  });

  const mission = await startMission(
    url,
    project.id,
    "Plan and delegate a real change",
  );
  const detail = await waitForMission(url, mission.id);

  assert.deepEqual(observed.toolNames, [
    "artifact_inspect",
    "mission_complete",
    "mission_integrate",
    "mission_verify",
    "plan_submit",
    "squad_list",
    "worker_cancel",
    "worker_dispatch",
    "worker_message",
    "worker_status",
  ]);
  assert.equal(observed.squad?.missionId, mission.id);
  assert.equal(observed.squad?.missionState, "executing");
  assert.equal(observed.squad?.squadId, "starter-squad");
  assert.equal(observed.squad?.leaderAgentId, "solo-engineer");
  assert.deepEqual(
    observed.squad?.members.map((member) => `${member.agentId}:${member.harnessId}`),
    [
      "solo-engineer:claude",
      "coder:codex",
      "code-reviewer:codex",
      "researcher:opencode",
    ],
  );
  const permissionModes = Object.fromEntries(
    (observed.squad?.members ?? []).map((member) => [
      member.agentId,
      member.permissionMode,
    ]),
  );
  assert.deepEqual(permissionModes, {
    "solo-engineer": "read-only",
    coder: "workspace-write",
    "code-reviewer": "read-only",
    researcher: "read-only",
  });

  // The Leader Session receives exactly one Mission-scoped Commander endpoint.
  assert.equal(observed.requests.length, 1);
  assert.equal(observed.requests[0]?.permissionMode, "read-only");
  assert.equal(observed.requests[0]?.mcpServers?.length, 1);
  assert.match(
    observed.requests[0]?.mcpServers?.[0]?.url ?? "",
    new RegExp(`/mcp/missions/${mission.id}$`),
  );
  assert.match(
    observed.requests[0]?.mcpServers?.[0]?.headers?.Authorization ?? "",
    /^Bearer [0-9a-f]{64}$/,
    "the Leader must receive a cryptographically random bearer token",
  );
  assert.equal(detail.mission.mode, "squad");
});

test("a writable Worker Run executes in a setup-hook worktree, commits a ChangeSet, and leaves the target repository clean", async (t) => {
  const observed: {
    dispatched?: { workerRunId: string };
    status?: WorkerStatusBody;
    artifact?: { changeSet: ChangeSetRecord };
    worktrees: { setupMarker: string; envTarget: string }[];
  } = { worktrees: [] };

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    codex: async (request) => {
      // The setup hook must have prepared the fresh checkout before the Agent ran.
      observed.worktrees.push({
        setupMarker: await readFile(
          path.join(request.projectPath, ".kuro-setup", "marker"),
          "utf8",
        ),
        envTarget: await readFile(
          path.join(request.projectPath, ".env"),
          "utf8",
        ),
      });
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        "export const answer = 43;\n",
        "utf8",
      );
      await writeFile(
        path.join(request.projectPath, "added.txt"),
        "new delivery\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      observed.dispatched = (await tools.call("worker_dispatch", {
        objective: "Implement the delegated change",
        acceptanceCriteria: ["src.ts still exports answer"],
        writeScope: ["src.ts", "added.txt"],
        agentId: "coder",
      })) as { workerRunId: string };
      const workerRunId = observed.dispatched.workerRunId;
      observed.status = await awaitWorkerTerminal(tools, workerRunId);
      observed.artifact = (await tools.call("artifact_inspect", {
        workerRunId,
      })) as { changeSet: ChangeSetRecord };
    }),
  });

  const mission = await startMission(url, project.id, "Delegate the edit");
  const detail = await waitForMission(url, mission.id);

  assert.deepEqual(observed.worktrees, [
    { setupMarker: "setup-ok", envTarget: "SECRET=1\n" },
  ]);
  const status = observed.status;
  assert.equal(status?.workerRun.state, "completed");
  assert.equal(status?.workerRun.attempt, 1);
  assert.ok(status?.workerRun.contextSnapshotId);
  assert.ok(status?.workerRun.branch?.startsWith(`kuro/${mission.id}/`));

  // The Context Snapshot was compiled against the provisioned worktree, not the
  // Project's own checkout, and it carries the Task's scope and criteria.
  const compiled = await getJson<{ snapshot: { prompt: string } }>(
    `${url}/api/missions/${mission.id}/context-snapshots/${status?.workerRun.contextSnapshotId}`,
  );
  assert.equal(compiled.status, 200);
  assert.match(
    compiled.body.snapshot.prompt,
    new RegExp(`Branch: kuro/${mission.id}/`),
    "the attempt's snapshot must describe its own worktree",
  );
  assert.match(compiled.body.snapshot.prompt, /Write scope \(modify only these paths/);
  assert.match(compiled.body.snapshot.prompt, /- src\.ts/);
  assert.match(compiled.body.snapshot.prompt, /Acceptance criteria:/);

  const changeSet = observed.artifact?.changeSet;
  assert.ok(changeSet);
  assert.equal(changeSet.taskId, status?.workerRun.taskId);
  assert.equal(changeSet.workerRunId, observed.dispatched?.workerRunId);
  assert.equal(changeSet.branch, status?.workerRun.branch);
  assert.notEqual(changeSet.headCommit, changeSet.baseCommit);
  assert.deepEqual([...changeSet.changedFiles].sort(), ["added.txt", "src.ts"]);
  assert.equal(changeSet.diffStat.filesChanged, 2);
  assert.ok(changeSet.diffStat.insertions > 0);
  assert.match(changeSet.patch, /\+export const answer = 43;/);
  assert.match(changeSet.patch, /\+new delivery/);

  const stored = await getJson<{ changeSet: ChangeSetRecord }>(
    `${url}/api/missions/${mission.id}/changesets/${changeSet.id}`,
  );
  assert.equal(stored.status, 200);
  assert.equal(stored.body.changeSet.headCommit, changeSet.headCommit);
  assert.deepEqual(
    (
      await getJson<{ changeSets: ChangeSetRecord[] }>(
        `${url}/api/missions/${mission.id}/changesets`,
      )
    ).body.changeSets.map((entry) => entry.id),
    [changeSet.id],
  );

  // The delivery lives on a worker branch; the Project's own checkout and HEAD
  // were never touched and the disposable worktree is gone.
  assert.ok((await gitBranches(businessRepo)).includes(changeSet.branch));
  const after = await repositoryFingerprint(businessRepo);
  assert.deepEqual(after, businessBefore);
  assert.equal(after.status, "", "the primary checkout must stay clean");
  assert.equal(
    after.ignoredHashes[".env"],
    businessBefore.ignoredHashes[".env"],
    "an ignored file such as .env must keep byte-identical content",
  );
  assert.equal(await exists(status?.workerRun.worktreePath ?? ""), false);

  assert.equal(detail.mission.state, "completed");
  assert.equal(detail.tasks.length, 1);
  assert.equal(detail.tasks[0]?.state, "completed");
  assert.deepEqual(detail.tasks[0]?.acceptanceCriteria, [
    "src.ts still exports answer",
  ]);
  assert.deepEqual(detail.tasks[0]?.writeScope, ["src.ts", "added.txt"]);
  assert.equal(detail.workerRuns.length, 1);
  assert.equal(detail.changeSets.length, 1);
  assert.equal(detail.friction.length, 0);
});

test("retrying and rerouting a Task records new Worker Run attempts with full history and Context Snapshots", async (t) => {
  const observed: {
    attempts: WorkerStatusBody[];
    artifact?: { changeSet: ChangeSetRecord };
  } = { attempts: [] };

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    codex: async () => {
      throw new Error("first attempt could not build the change");
    },
    opencode: writingWorker("src.ts", "export const answer = 44;\n"),
    leader: leaderScript(async (tools) => {
      const first = (await tools.call("worker_dispatch", {
        objective: "Deliver the rerouted change",
        agentId: "coder",
      })) as { workerRunId: string; taskId: string };
      const firstStatus = await awaitWorkerTerminal(tools, first.workerRunId);

      // A reroute stays a subordinate Squad member and switches its Harness.
      const second = (await tools.call("worker_dispatch", {
        taskId: first.taskId,
        objective: "Deliver the rerouted change",
        agentId: "coder",
        harnessId: "opencode",
      })) as { workerRunId: string; taskId: string };
      const secondStatus = await awaitWorkerTerminal(tools, second.workerRunId);
      observed.artifact = (await tools.call("artifact_inspect", {
        changeSetId: secondStatus.workerRun.changeSetId,
      })) as { changeSet: ChangeSetRecord };

      observed.attempts = [firstStatus, secondStatus];
    }),
  });

  const mission = await startMission(url, project.id, "Retry the delegated work");
  const detail = await waitForMission(url, mission.id);

  assert.equal(observed.attempts[0]?.workerRun.state, "failed");
  assert.equal(observed.attempts[0]?.workerRun.attempt, 1);
  assert.equal(observed.attempts[0]?.workerRun.taskState, "failed");
  assert.deepEqual(observed.attempts[0]?.friction.map((entry) => entry.kind), [
    "worker_failed",
  ]);
  assert.match(
    observed.attempts[0]?.friction[0]?.message ?? "",
    /first attempt could not build the change/,
  );

  assert.equal(observed.attempts[1]?.workerRun.state, "completed");
  assert.equal(observed.attempts[1]?.workerRun.attempt, 2);
  assert.equal(observed.attempts[1]?.workerRun.taskState, "completed");
  assert.ok(observed.artifact?.changeSet);

  const [firstAttempt, secondAttempt] = detail.workerRuns;
  assert.equal(detail.tasks.length, 1, "a retry stays under the same Task");
  assert.equal(detail.workerRuns.length, 2);
  assert.equal(firstAttempt?.taskId, secondAttempt?.taskId);
  assert.deepEqual(
    detail.workerRuns.map((run) => run.attempt),
    [1, 2],
  );
  assert.deepEqual(
    detail.workerRuns.map((run) => run.agentId),
    ["coder", "coder"],
  );
  assert.deepEqual(
    detail.workerRuns.map((run) => run.harnessId),
    ["codex", "opencode"],
  );
  assert.deepEqual(
    detail.workerRuns.map((run) => run.state),
    ["failed", "completed"],
  );
  for (const run of detail.workerRuns) {
    assert.ok(run.contextSnapshotId, "every attempt links to its Context Snapshot");
  }
  assert.notEqual(
    detail.workerRuns[0]?.contextSnapshotId,
    detail.workerRuns[1]?.contextSnapshotId,
  );
  assert.equal(detail.changeSets.length, 1, "a failed attempt produces no ChangeSet");
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("cancelling and timing out a Worker Run terminates it, cleans up, and records Friction", async (t) => {
  const observed: {
    cancelResult?: { workerRun: { state: string }; cancelled: boolean };
    cancelled?: WorkerStatusBody;
    timedOut?: WorkerStatusBody;
  } = {};

  let workerStarted!: () => void;
  const workerRunning = new Promise<void>((resolve) => {
    workerStarted = resolve;
  });

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    // A deterministic readiness signal: the leader waits until the Worker Run's
    // harness has actually started instead of guessing with a fixed sleep.
    codex: async (_request, { signal }) => {
      workerStarted();
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        const timer = setTimeout(resolve, 30_000);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    },
    leader: leaderScript(async (tools) => {
      const run = (await tools.call("worker_dispatch", {
        objective: "Work that the Leader will cancel",
        agentId: "coder",
      })) as { workerRunId: string };
      // The registration transaction persists the deterministic worktree path
      // before Git provisioning, so it is already visible here.
      const registered = (await tools.call("worker_status", {
        workerRunId: run.workerRunId,
      })) as WorkerStatusBody;
      assert.ok(
        registered.workerRun.worktreePath,
        "the worktree path must be persisted before the harness starts",
      );
      await workerRunning;
      const inFlight = (await tools.call("worker_status", {
        workerRunId: run.workerRunId,
      })) as WorkerStatusBody;
      assert.equal(inFlight.workerRun.state, "running");
      observed.cancelResult = (await tools.call("worker_cancel", {
        workerRunId: run.workerRunId,
        reason: "the Leader stopped this attempt",
      })) as { workerRun: { state: string }; cancelled: boolean };
      observed.cancelled = (await tools.call("worker_status", {
        workerRunId: run.workerRunId,
      })) as WorkerStatusBody;

      const slow = (await tools.call("worker_dispatch", {
        objective: "Work that will exceed its timeout",
        agentId: "coder",
        timeoutMs: 150,
      })) as { workerRunId: string };
      observed.timedOut = await awaitWorkerTerminal(tools, slow.workerRunId);
    }),
  });

  const mission = await startMission(url, project.id, "Cancel and time out work");
  const detail = await waitForMission(url, mission.id, "failed");

  assert.equal(observed.cancelResult?.cancelled, true);
  assert.equal(observed.cancelResult?.workerRun.state, "cancelled");
  assert.equal(observed.cancelled?.workerRun.state, "cancelled");
  assert.equal(observed.cancelled?.workerRun.taskState, "failed");
  assert.deepEqual(observed.cancelled?.friction.map((entry) => entry.kind), [
    "worker_cancelled",
  ]);
  assert.match(observed.cancelled?.friction[0]?.message ?? "", /the Leader stopped/);

  assert.equal(observed.timedOut?.workerRun.state, "timed_out");
  assert.deepEqual(observed.timedOut?.friction.map((entry) => entry.kind), [
    "worker_timed_out",
  ]);
  assert.match(
    observed.timedOut?.friction[0]?.message ?? "",
    /timed out after 150ms/,
  );

  // Cancelled and timed-out checkouts are released, and their branches never
  // survive as deliverables.
  assert.ok(observed.cancelled?.workerRun.worktreePath);
  assert.ok(observed.timedOut?.workerRun.worktreePath);
  assert.equal(await exists(observed.cancelled.workerRun.worktreePath ?? ""), false);
  assert.equal(await exists(observed.timedOut.workerRun.worktreePath ?? ""), false);
  assert.equal(
    (await gitBranches(businessRepo)).filter((branch) => branch.startsWith("kuro/"))
      .length,
    0,
  );
  assert.equal(detail.friction.length, 2);
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("concurrent Missions in one Project get isolated Leader Sessions, worktrees, and branches", async (t) => {
  const perMission: {
    missionId: string;
    mcpUrl: string;
    workerRunId: string;
    branch: string;
    changedFiles: string[];
  }[] = [];

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    codex: async (request) => {
      // Each Mission writes its own file so cross-contamination is obvious.
      const missionTag = request.contextPrompt?.includes("MISSION-A") ? "a" : "b";
      await writeFile(
        path.join(request.projectPath, `mission-${missionTag}.txt`),
        `${missionTag}\n`,
        "utf8",
      );
    },
    leader: leaderScript(async (tools, request) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: `Write the file for ${request.objective}`,
        agentId: "coder",
      })) as { workerRunId: string };
      const status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
      assert.equal(status.workerRun.state, "completed");
      const artifact = (await tools.call("artifact_inspect", {
        workerRunId: dispatched.workerRunId,
      })) as { changeSet: ChangeSetRecord };
      perMission.push({
        missionId: request.missionId,
        mcpUrl: request.mcpServers?.[0]?.url ?? "",
        workerRunId: dispatched.workerRunId,
        branch: artifact.changeSet.branch,
        changedFiles: artifact.changeSet.changedFiles,
      });
    }),
  });

  const objectiveA = "MISSION-A concurrent write";
  const objectiveB = "MISSION-B concurrent write";
  const [missionA, missionB] = await Promise.all([
    startMission(url, project.id, objectiveA),
    startMission(url, project.id, objectiveB),
  ]);
  const [detailA, detailB] = await Promise.all([
    waitForMission(url, missionA.id),
    waitForMission(url, missionB.id),
  ]);

  assert.equal(perMission.length, 2);
  const recordA = perMission.find((entry) => entry.missionId === missionA.id);
  const recordB = perMission.find((entry) => entry.missionId === missionB.id);
  assert.ok(recordA);
  assert.ok(recordB);

  // Each Leader Session is scoped by its own MCP URL and sees only its Mission.
  assert.notEqual(recordA.mcpUrl, recordB.mcpUrl);
  assert.match(recordA.mcpUrl, new RegExp(`/mcp/missions/${missionA.id}$`));
  assert.match(recordB.mcpUrl, new RegExp(`/mcp/missions/${missionB.id}$`));
  assert.deepEqual(recordA.changedFiles, ["mission-a.txt"]);
  assert.deepEqual(recordB.changedFiles, ["mission-b.txt"]);
  assert.notEqual(recordA.branch, recordB.branch);
  assert.match(recordA.branch, new RegExp(`^kuro/${missionA.id}/`));
  assert.match(recordB.branch, new RegExp(`^kuro/${missionB.id}/`));

  // SQLite state never leaks between Missions.
  assert.deepEqual(
    detailA.workerRuns.map((run) => run.id),
    [recordA.workerRunId],
  );
  assert.deepEqual(
    detailB.workerRuns.map((run) => run.id),
    [recordB.workerRunId],
  );
  assert.equal(detailA.tasks[0]?.objective, `Write the file for ${objectiveA}`);
  assert.equal(detailB.tasks[0]?.objective, `Write the file for ${objectiveB}`);

  const branches = await gitBranches(businessRepo);
  assert.ok(branches.includes(recordA.branch));
  assert.ok(branches.includes(recordB.branch));
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("Commander tools refuse to read a Worker Run from another Mission", async (t) => {
  const observed: { scopeError?: string; foreignRunId?: string } = {};

  const { url, project } = await setup(t, {
    leader: leaderScript(async (tools, request) => {
      if (request.objective.includes("scope probe")) {
        const foreignRunId = observed.foreignRunId;
        assert.ok(foreignRunId);
        try {
          await tools.call("worker_status", { workerRunId: foreignRunId });
        } catch (error) {
          observed.scopeError = error instanceof Error ? error.message : String(error);
        }
        return;
      }
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Mission one work",
        agentId: "coder",
      })) as { workerRunId: string };
      const status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
      assert.equal(status.workerRun.state, "completed");
    }),
  });

  const first = await startMission(url, project.id, "Mission one");
  const firstDetail = await waitForMission(url, first.id);
  const foreignRun = firstDetail.workerRuns[0];
  assert.ok(foreignRun);
  observed.foreignRunId = foreignRun.id;

  const second = await startMission(url, project.id, "scope probe");
  await waitForMission(url, second.id);

  assert.match(observed.scopeError ?? "", /Commander scope violation/);
  assert.match(observed.scopeError ?? "", /belongs to another Mission/);
});

test("a Leader that ends while a Worker Run is still in flight waits for it before completing the Mission", async (t) => {
  const observed: { stateSeenByLeader?: string } = {};

  const { url, project } = await setup(t, {
    codex: async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await writeFile(path.join(request.projectPath, "slow.txt"), "done\n", "utf8");
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Slow delegated work",
        agentId: "coder",
      })) as { workerRunId: string };
      const status = (await tools.call("worker_status", {
        workerRunId: dispatched.workerRunId,
      })) as WorkerStatusBody;
      observed.stateSeenByLeader = status.workerRun.state;
    }),
  });

  const mission = await startMission(url, project.id, "Finish slow work");
  const detail = await waitForMission(url, mission.id);

  assert.equal(observed.stateSeenByLeader, "running");
  assert.equal(detail.workerRuns[0]?.state, "completed");
  assert.equal(detail.changeSets.length, 1);
});

test("a failing setup hook fails the Run with worktree_setup_failed Friction and no pollution", async (t) => {
  const observed: { state?: string } = {};

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    setupHook: "exit 3",
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Work that cannot be prepared",
        agentId: "coder",
      })) as { workerRunId: string };
      const status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
      observed.state = status.workerRun.state;
    }),
  });

  const mission = await startMission(url, project.id, "Broken setup");
  const detail = await waitForMission(url, mission.id, "failed");

  assert.equal(observed.state, "failed");
  assert.deepEqual(
    detail.friction.map((entry) => entry.kind),
    ["worktree_setup_failed"],
  );
  assert.match(detail.friction[0]?.message ?? "", /Worktree setup hook failed/);
  assert.equal(
    (await gitBranches(businessRepo)).filter((branch) => branch.startsWith("kuro/"))
      .length,
    0,
  );
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("the setup hook's .env symlink points at the Project's real file", async (t) => {
  const observed: { linkTarget?: string } = {};
  const { url, project, businessRepo } = await setup(t, {
    codex: async (request) => {
      observed.linkTarget = await execFileAsync("readlink", [
        path.join(request.projectPath, ".env"),
      ]).then((result) => result.stdout.trim());
      await writeFile(path.join(request.projectPath, "x.txt"), "x\n", "utf8");
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Prove the symlink",
        agentId: "coder",
      })) as { workerRunId: string };
      await awaitWorkerTerminal(tools, dispatched.workerRunId);
    }),
  });
  const mission = await startMission(url, project.id, "Symlink proof");
  await waitForMission(url, mission.id);
  assert.equal(observed.linkTarget, path.join(businessRepo, ".env"));
});

/** A raw JSON-RPC POST, exactly as an unprivileged caller could send it. */
async function commanderRequest(
  url: string,
  token: string | null,
  options: { origin?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (options.origin !== undefined) headers.origin = options.origin;
  return fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(
      options.body ?? { jsonrpc: "2.0", id: 1, method: "tools/list" },
    ),
  });
}

test("the Commander endpoint rejects missing, wrong, non-loopback, and post-revocation requests", async (t) => {
  const seen: {
    url: string;
    token: string;
    statuses: Record<string, number>;
  } = { url: "", token: "", statuses: {} };

  const { url, project } = await setup(t, {
    leader: leaderScript(async (tools, request) => {
      const server = request.mcpServers?.[0];
      assert.ok(server?.url);
      const authorization = server.headers?.Authorization ?? "";
      assert.match(authorization, /^Bearer [0-9a-f]{64}$/);
      seen.url = server.url;
      seen.token = authorization.replace(/^Bearer /, "");

      seen.statuses.missing = (await commanderRequest(server.url, null)).status;
      seen.statuses.wrong = (
        await commanderRequest(server.url, "0".repeat(64))
      ).status;
      seen.statuses.foreignOrigin = (
        await commanderRequest(server.url, seen.token, {
          origin: "https://evil.example",
        })
      ).status;
      seen.statuses.loopbackOrigin = (
        await commanderRequest(server.url, seen.token, {
          origin: "http://localhost:1420",
        })
      ).status;
      seen.statuses.valid = (
        await commanderRequest(server.url, seen.token)
      ).status;

      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Delegate one authenticated Task",
        agentId: "coder",
      })) as { workerRunId: string };
      await awaitWorkerTerminal(tools, dispatched.workerRunId);
    }),
  });

  const mission = await startMission(url, project.id, "Authenticated delegation");
  await waitForMission(url, mission.id);

  assert.equal(seen.statuses.missing, 401, "a request without a token is rejected");
  assert.equal(seen.statuses.wrong, 401, "a wrong token is rejected");
  assert.equal(
    seen.statuses.foreignOrigin,
    403,
    "a non-loopback Origin is rejected",
  );
  assert.equal(
    seen.statuses.loopbackOrigin,
    200,
    "the Desktop dev origin is allowed",
  );
  assert.equal(seen.statuses.valid, 200);

  // The Leader turn is over, so the token no longer opens the endpoint.
  const afterTurn = await commanderRequest(seen.url, seen.token);
  assert.equal(afterTurn.status, 403);
  assert.match(await afterTurn.text(), /cannot accept Commander calls/);
});

test("a token minted for one Mission cannot authorize another Mission's Commander endpoint", async (t) => {
  const first: { token: string } = { token: "" };
  const observed: { crossMission?: number } = {};

  const { url, project } = await setup(t, {
    leader: leaderScript(async (tools, request) => {
      const server = request.mcpServers?.[0];
      assert.ok(server?.url);
      if (request.objective.includes("first Mission")) {
        first.token = (server.headers?.Authorization ?? "").replace(
          /^Bearer /,
          "",
        );
      } else {
        // Mission B's URL, presented with Mission A's (still valid) token.
        observed.crossMission = (
          await commanderRequest(server.url, first.token)
        ).status;
      }
      const dispatched = (await tools.call("worker_dispatch", {
        objective: `Work for ${request.objective}`,
        agentId: "coder",
      })) as { workerRunId: string };
      await awaitWorkerTerminal(tools, dispatched.workerRunId);
    }),
  });

  const firstMission = await startMission(url, project.id, "the first Mission");
  await waitForMission(url, firstMission.id);
  const secondMission = await startMission(url, project.id, "the second Mission");
  await waitForMission(url, secondMission.id);

  assert.equal(observed.crossMission, 401);
});

test("a Solo Mission never exposes a Commander surface", async (t) => {
  const root = await makeTempDir("commander-solo");
  t.after(() => removeDir(root));
  const businessRepo = await makeGitRepository(root, "solo-repo");
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [new FakeHarnessAdapter({ id: "claude" })],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();

  const registered = await postJson<ProjectBinding>(`${url}/api/projects`, {
    name: "Solo Project",
    path: businessRepo,
  });
  assert.equal(registered.body.mode, "solo");

  const mission = await startMission(url, registered.body.id, "Solo work");
  await waitForMission(url, mission.id);

  const response = await commanderRequest(
    `${url}/mcp/missions/${mission.id}`,
    "0".repeat(64),
  );
  assert.equal(response.status, 403);
  assert.match(await response.text(), /Solo/);
});

test("a Worker that commits its own changes still produces a full verifiable ChangeSet", async (t) => {
  const observed: {
    status?: WorkerStatusBody;
    artifact?: { changeSet: ChangeSetRecord };
  } = {};

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    codex: async (request) => {
      await writeFile(
        path.join(request.projectPath, "self-committed.txt"),
        "committed by the worker\n",
        "utf8",
      );
      await runGit(request.projectPath, ["add", "--all"]);
      await gitCommit(request.projectPath, "worker: commit inside its worktree");
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Commit the change directly",
        agentId: "coder",
      })) as { workerRunId: string };
      observed.status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
      observed.artifact = (await tools.call("artifact_inspect", {
        workerRunId: dispatched.workerRunId,
      })) as { changeSet: ChangeSetRecord };
    }),
  });

  const mission = await startMission(url, project.id, "Worker-authored commit");
  const detail = await waitForMission(url, mission.id);

  assert.equal(observed.status?.workerRun.state, "completed");
  const changeSet = observed.artifact?.changeSet;
  assert.ok(changeSet, "a clean working tree must not hide a Worker commit");
  assert.notEqual(changeSet.headCommit, changeSet.baseCommit);
  assert.deepEqual(changeSet.changedFiles, ["self-committed.txt"]);
  assert.match(changeSet.patch, /\+committed by the worker/);
  assert.equal(detail.changeSets.length, 1);
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("an untouched setup-hook file or symlink never leaks into the Worker's ChangeSet", async (t) => {
  const observed: { artifact?: { changeSet: ChangeSetRecord } } = {};

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    // Both artifacts are non-ignored: a content-based baseline is the only
    // thing that keeps them out of the Agent's delivery.
    setupHook:
      "printf 'from the setup hook\\n' > generated.txt && ln -s scripts-setup.sh setup-link.txt",
    codex: async (request) => {
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        "export const answer = 1;\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Only the worker's own file belongs to the delivery",
        agentId: "coder",
      })) as { workerRunId: string };
      await awaitWorkerTerminal(tools, dispatched.workerRunId);
      observed.artifact = (await tools.call("artifact_inspect", {
        workerRunId: dispatched.workerRunId,
      })) as { changeSet: ChangeSetRecord };
    }),
  });

  const mission = await startMission(url, project.id, "Setup artifact isolation");
  const detail = await waitForMission(url, mission.id);

  const changeSet = observed.artifact?.changeSet;
  assert.ok(changeSet);
  assert.deepEqual(changeSet.changedFiles, ["src.ts"]);
  assert.doesNotMatch(changeSet.patch, /generated\.txt/);
  assert.doesNotMatch(changeSet.patch, /setup-link\.txt/);
  assert.equal(detail.tasks[0]?.state, "completed");
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("a binary file edit produces a binary-safe ChangeSet patch", async (t) => {
  const observed: { artifact?: { changeSet: ChangeSetRecord } } = {};

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    codex: async (request) => {
      await writeFile(
        path.join(request.projectPath, "blob.bin"),
        Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x10]),
      );
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Deliver a binary artifact",
        agentId: "coder",
      })) as { workerRunId: string };
      await awaitWorkerTerminal(tools, dispatched.workerRunId);
      observed.artifact = (await tools.call("artifact_inspect", {
        workerRunId: dispatched.workerRunId,
      })) as { changeSet: ChangeSetRecord };
    }),
  });

  const mission = await startMission(url, project.id, "Binary delivery");
  await waitForMission(url, mission.id);

  const changeSet = observed.artifact?.changeSet;
  assert.ok(changeSet);
  assert.deepEqual(changeSet.changedFiles, ["blob.bin"]);
  assert.match(
    changeSet.patch,
    /GIT binary patch/,
    "a binary edit must be preserved as a binary patch, not a placeholder",
  );
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("a Worker Run that writes outside its write scope fails, records Friction, and persists no ChangeSet", async (t) => {
  const observed: { status?: WorkerStatusBody } = {};

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    codex: async (request) => {
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        "export const inScope = true;\n",
        "utf8",
      );
      await writeFile(
        path.join(request.projectPath, "outside.txt"),
        "not allowed\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Stay inside the declared write scope",
        writeScope: ["src.ts"],
        agentId: "coder",
      })) as { workerRunId: string };
      observed.status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
    }),
  });

  const mission = await startMission(url, project.id, "Write scope enforcement");
  const detail = await waitForMission(url, mission.id, "failed");

  assert.equal(observed.status?.workerRun.state, "failed");
  assert.equal(observed.status?.workerRun.changeSetId, null);
  assert.match(
    observed.status?.friction[0]?.message ?? "",
    /outside its write scope: outside\.txt/,
  );
  const compiled = await getJson<{ snapshot: { prompt: string } }>(
    `${url}/api/missions/${mission.id}/context-snapshots/${observed.status?.workerRun.contextSnapshotId}`,
  );
  assert.match(
    compiled.body.snapshot.prompt,
    /Write scope \(modify only these paths; any other change is rejected\):/,
    "the Worker must be told its write scope up front",
  );
  assert.match(compiled.body.snapshot.prompt, /- src\.ts/);
  assert.deepEqual(
    detail.friction.map((entry) => entry.kind),
    ["write_scope_violation"],
  );
  assert.equal(detail.changeSets.length, 0);
  assert.equal(
    (await gitBranches(businessRepo)).filter((branch) => branch.startsWith("kuro/"))
      .length,
    0,
    "a rejected attempt must not leave a deliverable branch",
  );
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("dispatch rejects the Leader, non-Squad Agents, active retries, and incomplete dependencies before writing rows", async (t) => {
  const observed: {
    leaderError?: string;
    foreignError?: string;
    retryError?: string;
    dependencyError?: string;
    dependentWorkerRunId?: string;
  } = {};

  const { url, project } = await setup(t, {
    codex: async (request) => {
      await writeFile(
        path.join(request.projectPath, `task-${request.taskId}.txt`),
        "done\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      const capture = async (run: () => Promise<unknown>): Promise<string> => {
        try {
          await run();
          return "no error";
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      };
      observed.leaderError = await capture(() =>
        tools.call("worker_dispatch", {
          objective: "The Leader cannot self-dispatch",
          agentId: "solo-engineer",
        }),
      );
      observed.foreignError = await capture(() =>
        tools.call("worker_dispatch", {
          objective: "An Agent outside the Squad cannot run",
          agentId: "outside-agent",
        }),
      );

      const first = (await tools.call("worker_dispatch", {
        objective: "First Task",
        agentId: "coder",
      })) as { workerRunId: string; taskId: string };
      observed.retryError = await capture(() =>
        tools.call("worker_dispatch", {
          taskId: first.taskId,
          objective: "First Task",
          agentId: "coder",
        }),
      );
      observed.dependencyError = await capture(() =>
        tools.call("worker_dispatch", {
          objective: "Dependent Task",
          agentId: "coder",
          dependsOn: [first.taskId],
        }),
      );
      await awaitWorkerTerminal(tools, first.workerRunId);

      const dependent = (await tools.call("worker_dispatch", {
        objective: "Dependent Task",
        agentId: "coder",
        dependsOn: [first.taskId],
      })) as { workerRunId: string };
      observed.dependentWorkerRunId = dependent.workerRunId;
      await awaitWorkerTerminal(tools, dependent.workerRunId);
    }),
  });

  const mission = await startMission(url, project.id, "Admission validation");
  const detail = await waitForMission(url, mission.id);

  assert.match(observed.leaderError ?? "", /is the Leader/);
  assert.match(observed.foreignError ?? "", /not a subordinate member/);
  assert.match(observed.retryError ?? "", /already has an active Worker Run/);
  assert.match(observed.dependencyError ?? "", /not completed/);

  // Rejected dispatches leave no orphaned Task or Worker Run behind.
  assert.equal(detail.tasks.length, 2);
  assert.equal(detail.workerRuns.length, 2);
  assert.ok(observed.dependentWorkerRunId);
  assert.deepEqual(
    detail.workerRuns.map((run) => run.state),
    ["completed", "completed"],
  );
  const snapshots = await getJson<{ snapshots: { prompt: string }[] }>(
    `${url}/api/missions/${mission.id}/context-snapshots`,
  );
  assert.ok(
    snapshots.body.snapshots.some((snapshot) =>
      snapshot.prompt.includes("Depends on completed Tasks:"),
    ),
    "a dependent Worker Run must be told which Tasks it waited on",
  );
  assert.deepEqual(
    detail.changeSets.map((changeSet) => changeSet.changedFiles),
    [["task-" + detail.tasks[0]?.id + ".txt"], ["task-" + detail.tasks[1]?.id + ".txt"]],
  );
});

test("two Tasks dispatched to the same Agent get unique worktrees, branches, and ChangeSets", async (t) => {
  const observed: {
    runs: { workerRunId: string; branch: string; worktreePath: string }[];
    changeSets: ChangeSetRecord[];
  } = { runs: [], changeSets: [] };

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    codex: async (request) => {
      await writeFile(
        path.join(request.projectPath, `concurrent-${request.taskId}.txt`),
        "same agent, different Task\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      const dispatches = (await Promise.all([
        tools.call("worker_dispatch", {
          objective: "Concurrent Task A",
          agentId: "coder",
        }),
        tools.call("worker_dispatch", {
          objective: "Concurrent Task B",
          agentId: "coder",
        }),
      ])) as { workerRunId: string }[];

      for (const dispatch of dispatches) {
        const status = await awaitWorkerTerminal(tools, dispatch.workerRunId);
        assert.equal(status.workerRun.state, "completed");
        observed.runs.push({
          workerRunId: dispatch.workerRunId,
          branch: status.workerRun.branch ?? "",
          worktreePath: status.workerRun.worktreePath ?? "",
        });
        observed.changeSets.push(
          (
            (await tools.call("artifact_inspect", {
              workerRunId: dispatch.workerRunId,
            })) as { changeSet: ChangeSetRecord }
          ).changeSet,
        );
      }
    }),
  });

  const mission = await startMission(url, project.id, "Same Agent concurrency");
  await waitForMission(url, mission.id);

  assert.equal(observed.runs.length, 2);
  const [first, second] = observed.runs;
  assert.ok(first && second);
  assert.notEqual(first.branch, second.branch);
  assert.notEqual(first.worktreePath, second.worktreePath);
  for (const run of observed.runs) {
    assert.match(run.branch, new RegExp(`^kuro/${mission.id}/`));
    assert.ok(
      run.branch.endsWith(run.workerRunId),
      "the branch must be keyed by the Worker Run, not the Agent",
    );
  }
  assert.equal(new Set(observed.changeSets.map((cs) => cs.id)).size, 2);
  const branches = await gitBranches(businessRepo);
  for (const run of observed.runs) assert.ok(branches.includes(run.branch));
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("a setup hook that leaves a background child holding stdout is terminated by a short timeout", async (t) => {
  const observed: { elapsedMs?: number; status?: WorkerStatusBody } = {};

  const { url, project } = await setup(t, {
    worktreeSetupTimeoutMs: 100,
    // The background sleep inherits the hook's stdout pipe: resolving on
    // `close` would wait for it, resolving on `exit` after a group kill must not.
    setupHook: "sleep 30 & echo started; wait",
    leader: leaderScript(async (tools) => {
      const startedAt = Date.now();
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Setup that hangs on a descendant",
        agentId: "coder",
      })) as { workerRunId: string };
      observed.status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
      observed.elapsedMs = Date.now() - startedAt;
    }),
  });

  const mission = await startMission(url, project.id, "Setup hook termination");
  await waitForMission(url, mission.id, "failed");

  assert.equal(observed.status?.workerRun.state, "failed");
  assert.deepEqual(
    observed.status?.friction.map((entry) => entry.kind),
    ["worktree_setup_failed"],
  );
  assert.ok(
    (observed.elapsedMs ?? Number.POSITIVE_INFINITY) < 3_000,
    `setup hook termination took ${observed.elapsedMs}ms; it must not wait for the descendant`,
  );
});

test("worker_status keeps historical permissionMode and summary instead of live Home Repo state", async (t) => {
  const observed: { before?: WorkerStatusBody; after?: WorkerStatusBody } = {};

  const { url, project, daemon } = await setup(t, {
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Historical status evidence",
        agentId: "coder",
      })) as { workerRunId: string };
      observed.before = await awaitWorkerTerminal(tools, dispatched.workerRunId);

      // The user edits the Agent document while the Mission is still running.
      const agentPath = path.join(
        daemon.homeRepo.path,
        "agents",
        "coder.md",
      );
      const raw = await readFile(agentPath, "utf8");
      await writeFile(
        agentPath,
        raw.replace("permissionMode: workspace-write", "permissionMode: read-only"),
        "utf8",
      );
      observed.after = (await tools.call("worker_status", {
        workerRunId: dispatched.workerRunId,
      })) as WorkerStatusBody;
    }),
  });

  const mission = await startMission(url, project.id, "Immutable worker evidence");
  await waitForMission(url, mission.id);

  assert.equal(observed.before?.workerRun.state, "completed");
  assert.ok(observed.before?.workerRun.summary, "the summary must be persisted");
  assert.equal(observed.after?.workerRun.summary, observed.before?.workerRun.summary);
  assert.equal(observed.after?.workerRun.permissionMode, "workspace-write");
});

test("every Worker Run attempt links to an immutable Context Snapshot, even when setup fails", async (t) => {
  const observed: { status?: WorkerStatusBody } = {};

  const { url, project } = await setup(t, {
    setupHook: "exit 7",
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Attempt whose setup hook fails",
        agentId: "coder",
      })) as { workerRunId: string };
      observed.status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
    }),
  });

  const mission = await startMission(url, project.id, "Setup failure provenance");
  const detail = await waitForMission(url, mission.id, "failed");

  assert.equal(observed.status?.workerRun.state, "failed");
  const snapshotId = observed.status?.workerRun.contextSnapshotId;
  assert.ok(snapshotId, "a failed attempt still carries its Context Snapshot");
  const snapshots = await getJson<{ snapshots: { id: string }[] }>(
    `${url}/api/missions/${mission.id}/context-snapshots`,
  );
  assert.ok(
    snapshots.body.snapshots.some((snapshot) => snapshot.id === snapshotId),
    "the attempt's snapshot must be exposed as Mission provenance",
  );
  assert.equal(detail.workerRuns[0]?.contextSnapshotId, snapshotId);
});

test("a cancellation clears the timeout so it is never recorded as timed out", async (t) => {
  const observed: {
    cancelResult?: { cancelled: boolean; workerRun: { state: string } };
    status?: WorkerStatusBody;
  } = {};

  const { url, project } = await setup(t, {
    codex: hangingWorker(),
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Cancelled before its timeout",
        agentId: "coder",
        timeoutMs: 1_500,
      })) as { workerRunId: string };
      await new Promise((resolve) => setTimeout(resolve, 50));
      observed.cancelResult = (await tools.call("worker_cancel", {
        workerRunId: dispatched.workerRunId,
        reason: "the Leader cancelled first",
      })) as { cancelled: boolean; workerRun: { state: string } };
      observed.status = (await tools.call("worker_status", {
        workerRunId: dispatched.workerRunId,
      })) as WorkerStatusBody;
    }),
  });

  const mission = await startMission(url, project.id, "Cancellation wins");
  await waitForMission(url, mission.id, "failed");

  assert.equal(observed.cancelResult?.cancelled, true);
  assert.equal(observed.cancelResult?.workerRun.state, "cancelled");
  assert.equal(observed.status?.workerRun.state, "cancelled");
  assert.deepEqual(
    observed.status?.friction.map((entry) => entry.kind),
    ["worker_cancelled"],
  );
});

test("a Worker Run never overwrites the Leader's native session handle, and a follow-up turn is authenticated and settled", async (t) => {
  const observed: {
    followUp?: { authorization?: string; dispatched?: boolean; squadLeader?: string };
  } = {};
  let leaderTurns = 0;

  const leaderAdapter: HarnessAdapter = {
    descriptor: descriptorFor(specFor("claude"), {
      installed: true,
      version: "test",
      binaryPath: null,
    }),
    async *run(request, signal) {
      if (request.workerRunId !== null) {
        // A Claude Worker Run reports its own session handle.
        yield { type: "session_started", sessionId: "worker-session" };
        await writeFile(
          path.join(request.projectPath, "worker.txt"),
          "worker\n",
          "utf8",
        );
        yield { type: "completed", summary: "worker done" };
        return;
      }
      leaderTurns += 1;
      yield { type: "session_started", sessionId: "leader-session" };
      const turn = leaderTurns;
      const script = leaderScript(async (tools, leaderRequest) => {
        if (turn === 1) {
          const dispatched = (await tools.call("worker_dispatch", {
            objective: "First delegated Task",
            agentId: "coder",
            harnessId: "claude",
          })) as { workerRunId: string };
          await awaitWorkerTerminal(tools, dispatched.workerRunId);
          return;
        }
        observed.followUp = {
          authorization: leaderRequest.mcpServers?.[0]?.headers?.Authorization,
        };
        const squad = (await tools.call("squad_list")) as SquadListBody;
        observed.followUp.squadLeader = squad.leaderAgentId;
        const dispatched = (await tools.call("worker_dispatch", {
          objective: "Follow-up delegated Task",
          agentId: "coder",
          harnessId: "claude",
        })) as { workerRunId: string };
        await awaitWorkerTerminal(tools, dispatched.workerRunId);
        observed.followUp.dispatched = true;
      });
      // The script opens its own MCP client with the request's bearer header.
      await script(request, { signal });
      yield { type: "completed", summary: "leader turn done" };
    },
  };

  const { url, project, daemon } = await setup(t, {
    claudeAdapter: leaderAdapter,
    // The coder is rerouted onto Claude so a Claude Worker Run really runs.
    codex: writingWorker("coder.txt", "coder\n"),
  });

  const mission = await startMission(url, project.id, "Leader session isolation");
  await waitForMission(url, mission.id);

  assert.equal(
    daemon.store.getHarnessSession(mission.id, "claude"),
    "leader-session",
    "a Worker Run must never replace the Leader's cached session handle",
  );

  const followUp = await postJson<{ failure: string | null }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "Follow up on the delivered work" },
  );
  assert.equal(followUp.status, 200);
  assert.equal(followUp.body.failure, null);
  assert.match(observed.followUp?.authorization ?? "", /^Bearer [0-9a-f]{64}$/);
  assert.equal(observed.followUp?.squadLeader, "solo-engineer");
  assert.equal(observed.followUp?.dispatched, true);
  assert.equal(
    daemon.store.getHarnessSession(mission.id, "claude"),
    "leader-session",
  );
  assert.equal(
    daemon.store
      .listWorkerRuns(mission.id)
      .filter((workerRun) => workerRun.state === "completed").length,
    2,
    "the follow-up turn waited for the Worker Run it dispatched",
  );
});

test("two simultaneous retries of one Task admit exactly one Worker Run", async (t) => {
  let releaseRetry!: () => void;
  const retryGate = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  let invocations = 0;
  const observed: {
    fulfilled: number;
    rejected: string[];
    runningRuns: number;
  } = { fulfilled: 0, rejected: [], runningRuns: 0 };

  const { url, project } = await setup(t, {
    codex: async (request) => {
      invocations += 1;
      if (invocations === 1) {
        throw new Error("first attempt failed on purpose");
      }
      // Hold the winning retry open so the losing retry's admission is
      // guaranteed to race a genuinely in-flight Worker Run.
      await retryGate;
      await writeFile(
        path.join(request.projectPath, "retried.txt"),
        "retried\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      const first = (await tools.call("worker_dispatch", {
        objective: "Task admitted exactly once",
        agentId: "coder",
      })) as { taskId: string; workerRunId: string };
      const firstStatus = await awaitWorkerTerminal(tools, first.workerRunId);
      assert.equal(firstStatus.workerRun.state, "failed");

      // Two simultaneous retries of the SAME Task. `admit()` awaits the Home
      // Repo, so both can pass it; the registration transaction is what keeps
      // exactly one of them.
      const results = await Promise.allSettled([
        tools.call("worker_dispatch", {
          taskId: first.taskId,
          objective: "Task admitted exactly once",
          agentId: "coder",
        }),
        tools.call("worker_dispatch", {
          taskId: first.taskId,
          objective: "Task admitted exactly once",
          agentId: "coder",
        }),
      ]);
      for (const result of results) {
        if (result.status === "fulfilled") {
          observed.fulfilled += 1;
        } else {
          observed.rejected.push(
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason),
          );
        }
      }
    }),
  });

  const mission = await startMission(url, project.id, "One retry wins");
  // Release the winner only once SQLite shows the retry attempt in flight.
  await waitFor(
    async () => {
      const detail = await getJson<MissionDetail>(
        `${url}/api/missions/${mission.id}`,
      );
      const running = detail.body.workerRuns.filter(
        (workerRun) => workerRun.state === "running",
      );
      observed.runningRuns = running.length;
      return running.length > 0 && detail.body.workerRuns.length === 2
        ? detail.body
        : null;
    },
    { label: "the winning retry to be in flight" },
  );
  releaseRetry();
  const detail = await waitForMission(url, mission.id);

  assert.equal(observed.fulfilled, 1, "exactly one retry may be admitted");
  assert.equal(observed.rejected.length, 1, "the other retry must be rejected");
  assert.match(
    observed.rejected[0] ?? "",
    /already has an active Worker Run/,
    "the rejection must come from the in-transaction attempt check",
  );
  assert.equal(
    detail.workerRuns.length,
    2,
    "the rejected retry must not insert a Worker Run",
  );
  assert.deepEqual(
    detail.workerRuns.map((workerRun) => workerRun.state),
    ["failed", "completed"],
  );
  assert.equal(detail.tasks.length, 1, "both retries target the same Task");
  assert.equal(detail.tasks[0]?.state, "completed");
  assert.deepEqual(
    detail.changeSets.map((changeSet) => changeSet.changedFiles),
    [["retried.txt"]],
  );
});

test("a Commander token from an earlier Leader turn cannot execute tools after that turn exits", async (t) => {
  const observed: {
    turn1?: { url: string; token: string; sessionId: string };
    turn2Status?: number;
    turn2Body?: string;
    dispatched?: boolean;
  } = {};
  let leaderTurns = 0;

  const leaderAdapter: HarnessAdapter = {
    descriptor: descriptorFor(specFor("claude"), {
      installed: true,
      version: "test",
      binaryPath: null,
    }),
    async *run(request, signal) {
      if (request.workerRunId !== null) {
        yield { type: "session_started", sessionId: "worker-session" };
        await writeFile(
          path.join(request.projectPath, "turn-two.txt"),
          "delivered by turn two\n",
          "utf8",
        );
        yield { type: "completed", summary: "worker done" };
        return;
      }
      leaderTurns += 1;
      const turn = leaderTurns;
      yield { type: "session_started", sessionId: "leader-session" };
      const script = leaderScript(async (tools, leaderRequest) => {
        const server = leaderRequest.mcpServers?.[0];
        assert.ok(server?.url);
        const authorization = server.headers?.Authorization ?? "";
        if (turn === 1) {
          observed.turn1 = {
            url: server.url,
            token: authorization.replace(/^Bearer /, ""),
            sessionId: authorization,
          };
          // End Turn 1 without dispatching anything.
          return;
        }
        assert.ok(observed.turn1, "Turn 1 must have captured its token");
        // Turn 2 is active and has re-opened admission. Turn 1's token must
        // still be dead, both at the HTTP entry and at the tool handler.
        const replayed = await commanderRequest(
          observed.turn1.url,
          observed.turn1.token,
        );
        observed.turn2Status = replayed.status;
        observed.turn2Body = await replayed.text();
        const dispatched = (await tools.call("worker_dispatch", {
          objective: "Turn two work",
          agentId: "coder",
          harnessId: "claude",
        })) as { workerRunId: string };
        await awaitWorkerTerminal(tools, dispatched.workerRunId);
        observed.dispatched = true;
      });
      await script(request, { signal });
      yield { type: "completed", summary: "leader turn done" };
    },
  };

  const { url, project } = await setup(t, {
    claudeAdapter: leaderAdapter,
  });

  const mission = await startMission(url, project.id, "Session-bound tools");
  await waitForMission(url, mission.id);

  const followUp = await postJson<{ failure: string | null }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "Second Leader turn" },
  );
  assert.equal(followUp.status, 200);
  assert.equal(followUp.body.failure, null);
  assert.equal(leaderTurns, 2);
  assert.equal(observed.dispatched, true);
  assert.equal(
    observed.turn2Status,
    401,
    `Turn 1's token must be rejected during Turn 2: ${observed.turn2Body ?? ""}`,
  );
  assert.match(observed.turn2Body ?? "", /Invalid or expired Commander token/);
  assert.ok(observed.turn1?.sessionId);
});

test("a Squad follow-up cannot switch to a Harness that does not support MCP tools", async (t) => {
  const { url, project } = await setup(t, {
    leader: leaderScript(async () => {}),
  });

  const mission = await startMission(url, project.id, "Squad follow-up guard");
  await waitForMission(url, mission.id);
  const before = await getJson<{ turns: unknown[] }>(
    `${url}/api/missions/${mission.id}/turns`,
  );

  const rejected = await postJson<{ error: { code: string; message: string } }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "Switch to Codex", harnessId: "codex" },
  );
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, "harness_unavailable");
  assert.match(rejected.body.error.message, /does not support MCP tools/);

  // The rejected switch never starts a dead-end turn.
  const after = await getJson<{ turns: unknown[] }>(
    `${url}/api/missions/${mission.id}/turns`,
  );
  assert.equal(after.body.turns.length, before.body.turns.length);
});

test("a committed rename from an out-of-scope source into the write scope is rejected", async (t) => {
  const observed: { status?: WorkerStatusBody } = {};

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    codex: async (request) => {
      await runGit(request.projectPath, ["mv", "src.ts", "renamed.ts"]);
      await gitCommit(request.projectPath, "worker: rename into the write scope");
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Rename the source into the write scope",
        writeScope: ["renamed.ts"],
        agentId: "coder",
      })) as { workerRunId: string };
      observed.status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
    }),
  });

  const mission = await startMission(url, project.id, "Rename scope enforcement");
  const detail = await waitForMission(url, mission.id, "failed");

  assert.equal(observed.status?.workerRun.state, "failed");
  assert.match(
    observed.status?.friction[0]?.message ?? "",
    /outside its write scope: src\.ts/,
    "the deleted rename source must be checked against the write scope",
  );
  assert.equal(detail.changeSets.length, 0);
  assert.equal(
    (await gitBranches(businessRepo)).filter((branch) => branch.startsWith("kuro/"))
      .length,
    0,
  );
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("a staged rename is preserved with both paths in the ChangeSet", async (t) => {
  const observed: { artifact?: { changeSet: ChangeSetRecord } } = {};

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    codex: async (request) => {
      // Staged only: the Daemon must commit BOTH sides of the rename.
      await runGit(request.projectPath, ["mv", "src.ts", "moved.ts"]);
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Rename the source file",
        agentId: "coder",
      })) as { workerRunId: string };
      await awaitWorkerTerminal(tools, dispatched.workerRunId);
      observed.artifact = (await tools.call("artifact_inspect", {
        workerRunId: dispatched.workerRunId,
      })) as { changeSet: ChangeSetRecord };
    }),
  });

  const mission = await startMission(url, project.id, "Staged rename delivery");
  await waitForMission(url, mission.id);

  const changeSet = observed.artifact?.changeSet;
  assert.ok(changeSet);
  assert.deepEqual([...changeSet.changedFiles].sort(), ["moved.ts", "src.ts"]);
  assert.equal(changeSet.diffStat.filesChanged, 2);
  assert.match(
    changeSet.patch,
    /rename from src\.ts/,
    "the rename source deletion must be in the patch",
  );
  assert.match(changeSet.patch, /rename to moved\.ts/);
  assert.equal(
    await runGit(businessRepo, ["show", `${changeSet.headCommit}:moved.ts`]),
    "export const answer = 42;",
    "the renamed file keeps its content on the worker branch",
  );
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("a worker file inside a setup-created untracked directory never stages its untouched siblings", async (t) => {
  const observed: { artifact?: { changeSet: ChangeSetRecord } } = {};

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    setupHook:
      "mkdir -p generated && printf 'setup one\\n' > generated/one.txt && printf 'setup two\\n' > generated/two.txt",
    codex: async (request) => {
      await writeFile(
        path.join(request.projectPath, "generated", "worker.txt"),
        "worker delivery\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Only the new file is delivered",
        writeScope: ["generated/worker.txt"],
        agentId: "coder",
      })) as { workerRunId: string };
      await awaitWorkerTerminal(tools, dispatched.workerRunId);
      observed.artifact = (await tools.call("artifact_inspect", {
        workerRunId: dispatched.workerRunId,
      })) as { changeSet: ChangeSetRecord };
    }),
  });

  const mission = await startMission(url, project.id, "Untracked directory baseline");
  const detail = await waitForMission(url, mission.id);

  const changeSet = observed.artifact?.changeSet;
  assert.ok(changeSet);
  assert.deepEqual(changeSet.changedFiles, ["generated/worker.txt"]);
  assert.doesNotMatch(changeSet.patch, /setup one/);
  assert.doesNotMatch(changeSet.patch, /setup two/);
  assert.match(changeSet.patch, /\+worker delivery/);
  assert.equal(detail.tasks[0]?.state, "completed");
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("a worker that commits everything itself cannot leak untouched setup artifacts into the ChangeSet or branch history", async (t) => {
  const observed: { artifact?: { changeSet: ChangeSetRecord } } = {};

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    setupHook:
      "mkdir -p generated && printf 'setup artifact\\n' > generated/setup.txt && printf 'setup tracked edit\\n' >> README.md",
    codex: async (request) => {
      await writeFile(
        path.join(request.projectPath, "generated", "worker.txt"),
        "worker delivery\n",
        "utf8",
      );
      await runGit(request.projectPath, ["add", "--all"]);
      await gitCommit(request.projectPath, "worker: commit everything");
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Commit only the worker's own file",
        agentId: "coder",
      })) as { workerRunId: string };
      await awaitWorkerTerminal(tools, dispatched.workerRunId);
      observed.artifact = (await tools.call("artifact_inspect", {
        workerRunId: dispatched.workerRunId,
      })) as { changeSet: ChangeSetRecord };
    }),
  });

  const mission = await startMission(url, project.id, "Setup artifact self-commit");
  await waitForMission(url, mission.id);

  const changeSet = observed.artifact?.changeSet;
  assert.ok(changeSet);
  assert.deepEqual(changeSet.changedFiles, ["generated/worker.txt"]);
  assert.doesNotMatch(
    changeSet.patch,
    /setup artifact|setup tracked edit/,
    "neither untracked nor tracked untouched setup edits may appear in the patch",
  );
  assert.match(changeSet.patch, /\+worker delivery/);
  // Verify the entire retained worker branch commit history is clean too — no
  // intermediate parent commit may retain the leaked setup artifact.
  const branchHistory = await runGit(businessRepo, [
    "log",
    "-p",
    `${changeSet.baseCommit}..${changeSet.headCommit}`,
  ]);
  assert.doesNotMatch(
    branchHistory,
    /setup artifact|setup tracked edit/,
    "the retained worker branch history must not contain leaked setup artifacts",
  );
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("a repository-local textconv driver cannot turn a binary edit into a text patch", async (t) => {
  const observed: { artifact?: { changeSet: ChangeSetRecord } } = {};

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    prepareRepo: async (repo) => {
      await writeFile(path.join(repo, ".gitattributes"), "*.bin diff=kurobinary\n", "utf8");
      await runGit(repo, ["add", ".gitattributes"]);
      await gitCommit(repo, "chore: configure a textconv driver");
      await runGit(repo, ["config", "diff.kurobinary.textconv", "cat"]);
    },
    codex: async (request) => {
      await writeFile(
        path.join(request.projectPath, "blob.bin"),
        Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x10]),
      );
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Deliver a binary artifact",
        agentId: "coder",
      })) as { workerRunId: string };
      await awaitWorkerTerminal(tools, dispatched.workerRunId);
      observed.artifact = (await tools.call("artifact_inspect", {
        workerRunId: dispatched.workerRunId,
      })) as { changeSet: ChangeSetRecord };
    }),
  });

  const mission = await startMission(url, project.id, "Textconv-resistant delivery");
  await waitForMission(url, mission.id);

  const changeSet = observed.artifact?.changeSet;
  assert.ok(changeSet);
  assert.deepEqual(changeSet.changedFiles, ["blob.bin"]);
  assert.match(
    changeSet.patch,
    /GIT binary patch/,
    "--no-textconv must keep a repo-local textconv driver out of the patch",
  );
  assert.doesNotMatch(changeSet.patch, /--- \/dev\/null/);
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("a Worker Run that exceeds its deadline during commit/capture settles as timed out", async (t) => {
  const observed: {
    status?: WorkerStatusBody;
    workerReturned: boolean;
    workerFinishedAt?: number;
  } = { workerReturned: false };

  // Write a real incompressible binary payload so Git's `add` + `commit` +
  // `diff --binary` genuinely takes longer than the remaining deadline without
  // mocking or monkey-patching WorktreeManager.
  const { randomBytes } = await import("node:crypto");
  const payload = randomBytes(16 * 1024 * 1024);

  const { url, project } = await setup(t, {
    codex: async (request) => {
      await writeFile(path.join(request.projectPath, "heavy.bin"), payload);
      observed.workerReturned = true;
      observed.workerFinishedAt = Date.now();
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Deliver a heavy binary payload right at the deadline",
        agentId: "coder",
        timeoutMs: 250,
      })) as { workerRunId: string };
      observed.status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
    }),
  });

  const mission = await startMission(url, project.id, "Slow capture");
  const detail = await waitForMission(url, mission.id, "failed");

  assert.equal(
    observed.workerReturned,
    true,
    "the Harness finished and capture genuinely began before timing out",
  );
  assert.equal(observed.status?.workerRun.state, "timed_out");
  assert.equal(observed.status?.workerRun.changeSetId, null);
  assert.deepEqual(
    observed.status?.friction.map((entry) => entry.kind),
    ["worker_timed_out"],
  );
  assert.match(
    observed.status?.friction[0]?.message ?? "",
    /timed out after 250ms/,
  );
  assert.equal(detail.changeSets.length, 0, "a timed-out capture persists no ChangeSet");
});

test("a failing attempt still commits failed state and Friction when worktree cleanup itself fails", async (t) => {
  const observed: { status?: WorkerStatusBody } = {};
  let repoToDelete = "";

  const { url, project, businessRepo } = await setup(t, {
    codex: async () => {
      // Remove the real target repository's `.git` directory mid-run so the
      // real `WorktreeManager.discard` fails without any stubbing.
      await rm(path.join(repoToDelete, ".git"), { recursive: true, force: true });
      throw new Error("worker blew up");
    },
    leader: leaderScript(async (tools) => {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Work that fails and cannot be cleaned up",
        agentId: "coder",
      })) as { workerRunId: string };
      observed.status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
    }),
  });
  repoToDelete = businessRepo;

  const mission = await startMission(url, project.id, "Resilient failure settlement");
  const detail = await waitForMission(url, mission.id, "failed");

  assert.equal(observed.status?.workerRun.state, "failed");
  assert.match(observed.status?.friction[0]?.message ?? "", /worker blew up/);
  assert.deepEqual(
    observed.status?.friction.map((entry) => entry.kind),
    ["worker_failed"],
  );
  assert.equal(detail.friction.length, 1);
  assert.equal(detail.workerRuns[0]?.state, "failed");
  assert.equal(detail.tasks[0]?.state, "failed");
});
