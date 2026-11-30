import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  ChangeSetRecord,
  HarnessRunRequest,
  MissionDetail,
  MissionRecord,
  ProjectBinding,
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
    const transport = new StreamableHTTPClientTransport(new URL(server.url));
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
  defaultWorkerTimeoutMs?: number;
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
    adapters: [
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
    await readFile(target);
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
    "squad_list",
    "worker_cancel",
    "worker_dispatch",
    "worker_status",
  ]);
  assert.equal(observed.squad?.missionId, mission.id);
  assert.equal(observed.squad?.missionState, "executing");
  assert.equal(observed.squad?.squadId, "starter-squad");
  assert.equal(observed.squad?.leaderAgentId, "solo-engineer");
  assert.deepEqual(
    observed.squad?.members.map((member) => `${member.agentId}:${member.harnessId}`),
    ["solo-engineer:claude", "code-reviewer:codex"],
  );
  assert.equal(
    observed.squad?.members.every(
      (member) => member.permissionMode === "workspace-write",
    ),
    true,
  );

  // The Leader Session receives exactly one Mission-scoped Commander endpoint.
  assert.equal(observed.requests.length, 1);
  assert.equal(observed.requests[0]?.permissionMode, "read-only");
  assert.equal(observed.requests[0]?.mcpServers?.length, 1);
  assert.match(
    observed.requests[0]?.mcpServers?.[0]?.url ?? "",
    new RegExp(`/mcp/missions/${mission.id}$`),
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
        agentId: "code-reviewer",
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
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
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
        agentId: "code-reviewer",
      })) as { workerRunId: string; taskId: string };
      const firstStatus = await awaitWorkerTerminal(tools, first.workerRunId);

      const second = (await tools.call("worker_dispatch", {
        taskId: first.taskId,
        objective: "Deliver the rerouted change",
        agentId: "researcher",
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
    ["code-reviewer", "researcher"],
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

  const { url, project, businessRepo, businessBefore } = await setup(t, {
    codex: hangingWorker(),
    leader: leaderScript(async (tools) => {
      const run = (await tools.call("worker_dispatch", {
        objective: "Work that the Leader will cancel",
        agentId: "code-reviewer",
      })) as { workerRunId: string };
      await new Promise((resolve) => setTimeout(resolve, 120));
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
        agentId: "code-reviewer",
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
        agentId: "code-reviewer",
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
        agentId: "code-reviewer",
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
        agentId: "code-reviewer",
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
        agentId: "code-reviewer",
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
        agentId: "code-reviewer",
      })) as { workerRunId: string };
      await awaitWorkerTerminal(tools, dispatched.workerRunId);
    }),
  });
  const mission = await startMission(url, project.id, "Symlink proof");
  await waitForMission(url, mission.id);
  assert.equal(observed.linkTarget, path.join(businessRepo, ".env"));
});
