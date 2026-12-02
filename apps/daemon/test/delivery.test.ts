import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InvalidMissionTransitionError } from "@kuro/core";
import type {
  ChangeSetRecord,
  CrossMissionFileOverlap,
  HarnessRunRequest,
  MissionAcceptanceView,
  MissionDetail,
  MissionIntegrationRecord,
  MissionPlanRecord,
  MissionRecord,
  ProjectBinding,
} from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
import { createHttpApp } from "../src/http.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  putJson,
  readMissionSse,
  removeDir,
  repositoryFingerprint,
  runGit,
  waitFor,
} from "./helpers.ts";

interface LeaderTools {
  listTools(): Promise<string[]>;
  call(name: string, args?: Record<string, unknown>): Promise<unknown>;
  /** Calls a tool that is expected to be refused, returning its message. */
  callExpectError(name: string, args?: Record<string, unknown>): Promise<string>;
}

interface WorkerStatus {
  workerRun: {
    workerRunId: string;
    taskId: string;
    state: string;
    attempt: number;
    changeSetId: string | null;
    permissionMode: string;
  };
  changeSet: ChangeSetRecord | null;
  friction: { kind: string; message: string }[];
}

type RunScript = (
  request: HarnessRunRequest,
  context: { signal: AbortSignal | undefined },
) => void | Promise<void>;

/**
 * A scripted Leader Session talking to the real Commander MCP endpoint through
 * the real MCP client, exactly as an external Harness would.
 */
function leaderScript(
  body: (tools: LeaderTools, request: HarnessRunRequest) => Promise<void>,
): RunScript {
  return async (request) => {
    const server = request.mcpServers?.[0];
    assert.ok(server, "a Squad Leader Session must receive the Commander endpoint");
    const client = new Client({ name: "fake-delivery-leader", version: "0.0.0" });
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
        async callExpectError(name, args = {}) {
          try {
            await this.call(name, args);
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
          throw new Error(`Commander tool ${name} was expected to be refused`);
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

interface SetupOptions {
  leader?: RunScript;
  /** Writable second Agent sharing the codex Harness with the Reviewer. */
  coder?: RunScript;
  reviewer?: RunScript;
  maxReworkAttempts?: number;
  planApprovalTimeoutMs?: number;
}

async function setup(t: TestContext, options: SetupOptions = {}) {
  const root = await makeTempDir("delivery");
  t.after(() => removeDir(root));
  const businessRepo = await makeGitRepository(root, "delivery-repo");

  const coder =
    options.coder ??
    (async (request: HarnessRunRequest) => {
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        "export const answer = 43;\n",
        "utf8",
      );
    });
  const reviewer = options.reviewer ?? (async () => {});
  const leader = options.leader ?? leaderScript(async () => {});

  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    defaultWorkerTimeoutMs: 10_000,
    ...(options.maxReworkAttempts !== undefined
      ? { maxReworkAttempts: options.maxReworkAttempts }
      : {}),
    ...(options.planApprovalTimeoutMs !== undefined
      ? { planApprovalTimeoutMs: options.planApprovalTimeoutMs }
      : {}),
    adapters: [
      new FakeHarnessAdapter({ id: "claude", onRun: leader }),
      new FakeHarnessAdapter({
        id: "codex",
        onRun: async (request, context) => {
          if (request.agentId === "code-reviewer") {
            await reviewer(request, context);
            return;
          }
          await coder(request, context);
        },
      }),
      new FakeHarnessAdapter({ id: "opencode" }),
      new FakeHarnessAdapter({ id: "pi" }),
    ],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();

  const before = await repositoryFingerprint(businessRepo);
  const project = await postJson<ProjectBinding>(`${url}/api/projects`, {
    name: "Delivery Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  assert.equal(project.body.mode, "squad");

  return { daemon, url, root, businessRepo, businessBefore: before, project: project.body };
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
  state: MissionRecord["state"],
  timeoutMs = 20_000,
): Promise<MissionDetail> {
  return waitFor(
    async () => {
      const response = await getJson<MissionDetail>(
        `${url}/api/missions/${missionId}`,
      );
      return response.body.mission.state === state ? response.body : null;
    },
    {
      label: `Mission ${missionId} to reach ${state}`,
      timeoutMs,
    },
  );
}

async function waitForPendingPlan(
  url: string,
  missionId: string,
  revision: number,
): Promise<MissionPlanRecord> {
  try {
    return await waitFor(
      async () => {
        const response = await getJson<{
          plan: MissionPlanRecord | null;
          plans: MissionPlanRecord[];
        }>(`${url}/api/missions/${missionId}/plans`);
        const plan = response.body.plan;
        return plan && plan.state === "pending" && plan.revision === revision
          ? plan
          : null;
      },
      { label: `plan revision ${revision} to await approval` },
    );
  } catch (error) {
    const detail = await getJson<MissionDetail>(
      `${url}/api/missions/${missionId}`,
    );
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}: ${JSON.stringify({
        state: detail.body.mission.state,
        failureReason: detail.body.mission.failureReason,
        plans: detail.body.plans,
        events: detail.body.events.map((event) => event.type),
      })}`,
    );
  }
}

async function awaitWorkerTerminal(
  tools: LeaderTools,
  workerRunId: string,
  timeoutMs = 20_000,
): Promise<WorkerStatus> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = (await tools.call("worker_status", {
      workerRunId,
    })) as WorkerStatus;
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

async function dispatchAndWait(
  tools: LeaderTools,
  args: Record<string, unknown>,
): Promise<WorkerStatus> {
  const dispatched = (await tools.call("worker_dispatch", args)) as {
    workerRunId: string;
  };
  const status = await awaitWorkerTerminal(tools, dispatched.workerRunId);
  assert.equal(
    status.workerRun.state,
    "completed",
    `Worker Run must complete: ${JSON.stringify(status.friction)}`,
  );
  return status;
}

async function gitBranches(repo: string): Promise<string[]> {
  return (await runGit(repo, ["branch", "--format=%(refname:short)"]))
    .split("\n")
    .filter((line) => line.length > 0);
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

test("plan_submit gates execution: reject and edit return to planning, approve executes", async (t) => {
  const decisions: string[] = [];
  const { daemon, url, project, businessRepo } = await setup(t, {
    coder: async (request) => {
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        "export const answer = 44;\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      const plan = {
        summary: "Split the change between the coder and the researcher",
        dispatches: [
          {
            agentId: "coder",
            objective: "Implement the change",
            writeScope: ["src.ts"],
            estimatedCostTier: "low",
          },
          {
            agentId: "researcher",
            objective: "Confirm the change is documented",
            estimatedCostTier: "low",
          },
        ],
      };
      const first = (await tools.call("plan_submit", plan)) as {
        decision: string;
      };
      decisions.push(first.decision);
      const second = (await tools.call("plan_submit", plan)) as {
        decision: string;
      };
      decisions.push(second.decision);
      const third = (await tools.call("plan_submit", plan)) as {
        decision: string;
        missionState: string;
      };
      decisions.push(third.decision);
      if (third.decision !== "approved") return;
      await dispatchAndWait(tools, {
        objective: "Implement the change",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
    }),
  });

  const mission = await startMission(url, project.id, "Deliver a reviewed change");

  // Revision 1: the user rejects the plan.
  await waitForPendingPlan(url, mission.id, 1);
  // No Worker Run may slip past the approval gate.
  await assert.rejects(
    daemon.dispatch.dispatch(mission.id, {
      objective: "Bypass the gate",
      acceptanceCriteria: [],
      writeScope: [],
      dependsOn: [],
      agentId: "coder",
    }),
    /awaiting_approval/,
  );
  const rejected = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions/${mission.id}/plan/reject`,
    { reason: "Too broad, narrow it down" },
  );
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.mission.state, "planning");

  // Revision 2: the user edits the plan, and the Leader submits it again.
  await waitForPendingPlan(url, mission.id, 2);
  const edited = await putJson<{ plan: MissionPlanRecord; mission: MissionRecord }>(
    `${url}/api/missions/${mission.id}/plan`,
    {
      summary: "Narrow the change to src.ts only",
      dispatches: [
        {
          agentId: "coder",
          objective: "Only touch src.ts",
          writeScope: ["src.ts"],
          estimatedCostTier: "low",
        },
      ],
    },
  );
  assert.equal(edited.status, 200);
  assert.equal(edited.body.mission.state, "planning");
  assert.equal(edited.body.plan.state, "superseded");
  assert.equal(edited.body.plan.summary, "Narrow the change to src.ts only");

  // Revision 3: the user approves, the waiting plan_submit resolves, and the
  // Leader may finally dispatch.
  const pending = await waitForPendingPlan(url, mission.id, 3);
  assert.equal(pending.state, "pending");
  const approved = await postJson<{
    mission: MissionRecord;
    decided: boolean;
    resumed: boolean;
  }>(`${url}/api/missions/${mission.id}/plan/approve`, { note: "Proceed" });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.mission.state, "executing");
  assert.equal(approved.body.decided, true);
  assert.equal(approved.body.resumed, false);

  // The plan was gated; the Leader never integrated, so this Mission keeps the
  // pre-delivery direct completion instead of entering the acceptance boundary.
  const detail = await waitForMission(url, mission.id, "completed");
  assert.deepEqual(decisions, ["rejected", "edited", "approved"]);
  assert.equal(detail.plans.length, 3);
  assert.equal(detail.plans[2]?.revision, 3);
  assert.equal(detail.plans[2]?.state, "approved");
  assert.equal(detail.plans[2]?.decisionNote, "Proceed");
  assert.equal(detail.integration, null);

  const eventTypes = detail.events.map((event) => event.type);
  for (const type of [
    "mission.plan_submitted",
    "mission.plan_rejected",
    "mission.plan_edited",
    "mission.plan_approved",
  ]) {
    assert.ok(eventTypes.includes(type as never), `missing ${type}`);
  }
  assert.deepEqual(await repositoryFingerprint(businessRepo).then((f) => f.status), "");
});

test("an approved plan resumes the Leader Session after plan_submit timed out", async (t) => {
  let leaderCalls = 0;
  const observed: { decision?: string; resumedObjective?: string } = {};

  const { url, project, daemon } = await setup(t, {
    planApprovalTimeoutMs: 150,
    leader: leaderScript(async (tools, request) => {
      leaderCalls += 1;
      if (leaderCalls === 1) {
        const result = (await tools.call("plan_submit", {
          summary: "Dispatch the coder",
          dispatches: [
            {
              agentId: "coder",
              objective: "Implement the change",
              writeScope: ["src.ts"],
              estimatedCostTier: "low",
            },
          ],
        })) as { decision: string };
        observed.decision = result.decision;
        return;
      }
      observed.resumedObjective = request.objective;
      await dispatchAndWait(tools, {
        objective: "Implement the change",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
    }),
  });

  const mission = await startMission(url, project.id, "Deliver after a durable approval");
  await waitFor(
    async () => (observed.decision === "pending" ? true : null),
    { label: "plan_submit to time out as pending", timeoutMs: 10_000 },
  );
  // Give the Leader turn time to finish so the approval has no live waiter.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const waiting = await getJson<MissionDetail>(
    `${url}/api/missions/${mission.id}`,
  );
  assert.equal(waiting.body.mission.state, "awaiting_approval");
  assert.equal(waiting.body.plans[0]?.state, "pending");

  const approved = await postJson<{ resumed: boolean; mission: MissionRecord }>(
    `${url}/api/missions/${mission.id}/plan/approve`,
    {},
  );
  assert.equal(approved.status, 200);
  assert.equal(approved.body.mission.state, "executing");
  assert.equal(approved.body.resumed, true);

  const detail = await waitForMission(url, mission.id, "completed");
  assert.equal(leaderCalls, 2, "approval must re-enter the Leader Session");
  assert.match(observed.resumedObjective ?? "", /approved the following dispatch plan/);
  assert.equal(detail.plans.length, 1);
  assert.equal(detail.plans[0]?.state, "approved");
  assert.equal(detail.changeSets.length, 1);
  assert.equal(daemon.recovery.missions, 0);
});

test("a Mission that produces no ChangeSet completes without an acceptance boundary", async (t) => {
  const { url, project } = await setup(t, {
    leader: leaderScript(async (tools) => {
      const completed = (await tools.call("mission_complete", {
        summary: "Nothing to deliver",
      })) as { missionState: string };
      assert.equal(completed.missionState, "completed");
    }),
  });

  const mission = await startMission(url, project.id, "Investigate only");
  const detail = await waitForMission(url, mission.id, "completed");
  assert.equal(detail.changeSets.length, 0);
  assert.equal(detail.integration, null);
  assert.equal(detail.acceptance, null);
  assert.ok(
    detail.events.some((event) => event.type === "mission.completed"),
  );
});

test("a rejected read-only review triggers bounded rework attempts and structured Friction", async (t) => {
  let coderRuns = 0;
  const observed: {
    results: {
      reworkAllowed: boolean;
      reworkWorkerRunId: string | null;
      budgetExhausted: boolean;
      reworkAttempts: number;
    }[];
    writableReviewerError: string;
  } = { results: [], writableReviewerError: "" };

  const { url, project } = await setup(t, {
    maxReworkAttempts: 2,
    coder: async (request) => {
      coderRuns += 1;
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        `export const answer = ${42 + coderRuns};\n`,
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      const first = await dispatchAndWait(tools, {
        objective: "Implement the endpoint",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
      const review = await dispatchAndWait(tools, {
        objective: "Audit the implementation",
        agentId: "code-reviewer",
      });

      // A writable Worker Run is never valid Reviewer evidence.
      observed.writableReviewerError = await tools.callExpectError(
        "mission_verify",
        {
          verdict: "rejected",
          summary: "Rejected by a writable run",
          changeSetId: first.changeSet?.id,
          reviewerWorkerRunId: first.workerRun.workerRunId,
        },
      );

      let changeSetId = first.changeSet?.id ?? "";
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const result = (await tools.call("mission_verify", {
          verdict: "rejected",
          summary: `Rejection ${attempt}: the change is incomplete`,
          findings: [`Fix finding ${attempt}`],
          changeSetId,
          reviewerWorkerRunId: review.workerRun.workerRunId,
        })) as {
          reworkAllowed: boolean;
          reworkWorkerRunId: string | null;
          budgetExhausted: boolean;
          reworkAttempts: number;
        };
        observed.results.push(result);
        if (result.reworkWorkerRunId !== null) {
          await awaitWorkerTerminal(tools, result.reworkWorkerRunId);
          const artifact = (await tools.call("artifact_inspect", {
            taskId: first.workerRun.taskId,
          })) as { changeSet: ChangeSetRecord };
          changeSetId = artifact.changeSet.id;
        }
      }
    }),
  });

  const mission = await startMission(url, project.id, "Deliver a reviewed change");
  const detail = await waitForMission(url, mission.id, "awaiting_acceptance");

  assert.match(
    observed.writableReviewerError,
    /read-only/,
    "a workspace-write Worker Run must never be cited as Reviewer evidence",
  );
  assert.deepEqual(
    observed.results.map((result) => result.reworkAllowed),
    [true, true, false],
  );
  assert.equal(observed.results[2]?.budgetExhausted, true);
  assert.deepEqual(
    observed.results.map((result) => result.reworkAttempts),
    [1, 2, 3],
  );
  assert.equal(coderRuns, 3, "one initial attempt plus two rework attempts");

  const coderRunsRecorded = detail.workerRuns.filter(
    (run) => run.agentId === "coder",
  );
  assert.equal(coderRunsRecorded.length, 3);
  assert.deepEqual(
    coderRunsRecorded.map((run) => run.attempt),
    [1, 2, 3],
  );
  const reviewerRuns = detail.workerRuns.filter(
    (run) => run.agentId === "code-reviewer",
  );
  assert.equal(reviewerRuns.length, 1);
  assert.equal(reviewerRuns[0]?.permissionMode, "read-only");

  const kinds = detail.friction.map((friction) => friction.kind);
  assert.equal(kinds.filter((kind) => kind === "review_rejected").length, 3);
  assert.ok(kinds.includes("rework_budget_exhausted"));
  assert.match(
    detail.friction.find((friction) => friction.kind === "rework_budget_exhausted")
      ?.message ?? "",
    /after 3 rejection\(s\)/,
    "the exhausting rejection is counted in the budget message",
  );
  assert.equal(detail.reviews.length, 3);
  assert.deepEqual(
    detail.reviews.map((review) => review.verdict),
    ["rejected", "rejected", "rejected"],
  );
  assert.equal(detail.mission.state, "awaiting_acceptance");

  // Handing the decision to the user must be actionable: the exhausted Mission
  // reaches acceptance with a real merged integration of the latest ChangeSets,
  // never with `integration: null` (which no handoff could ever accept).
  assert.ok(detail.integration, "budget exhaustion must still integrate");
  assert.equal(detail.integration?.state, "merged");
  assert.deepEqual(detail.integration?.mergedChangeSetIds, [
    detail.changeSets.at(-1)?.id,
  ]);
  const acceptance = await getJson<MissionAcceptanceView>(
    `${url}/api/missions/${mission.id}/acceptance`,
  );
  assert.deepEqual(acceptance.body.availableActions, [
    "merge",
    "keep_branch",
    "pr_handoff",
    "polish",
  ]);
  assert.deepEqual(acceptance.body.blockedReasons, []);
});

test("integration merges only the latest ChangeSet of a reworked Task", async (t) => {
  let coderRuns = 0;
  const observed: {
    mergedChangeSetIds?: string[];
    latestChangeSetId?: string;
    content?: string;
  } = {};

  const { url, project } = await setup(t, {
    maxReworkAttempts: 3,
    coder: async (request) => {
      coderRuns += 1;
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        `export const answer = ${42 + coderRuns};\n`,
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      const first = await dispatchAndWait(tools, {
        objective: "Implement the endpoint",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
      const review = await dispatchAndWait(tools, {
        objective: "Audit the implementation",
        agentId: "code-reviewer",
      });
      const rejected = (await tools.call("mission_verify", {
        verdict: "rejected",
        summary: "The first attempt is incomplete",
        findings: ["Handle the empty case"],
        changeSetId: first.changeSet?.id,
        reviewerWorkerRunId: review.workerRun.workerRunId,
      })) as { reworkWorkerRunId: string | null };
      assert.ok(rejected.reworkWorkerRunId);
      await awaitWorkerTerminal(tools, rejected.reworkWorkerRunId);

      const latest = (await tools.call("artifact_inspect", {
        taskId: first.workerRun.taskId,
      })) as { changeSet: ChangeSetRecord };
      observed.latestChangeSetId = latest.changeSet.id;

      const integrated = (await tools.call("mission_integrate")) as {
        merged: boolean;
        integration: MissionIntegrationRecord;
      };
      assert.equal(integrated.merged, true);
      observed.mergedChangeSetIds = integrated.integration.mergedChangeSetIds;
      const worktreePath = integrated.integration.worktreePath;
      assert.ok(worktreePath);
      observed.content = await readFile(
        path.join(worktreePath, "src.ts"),
        "utf8",
      );
      await tools.call("mission_verify", {
        verdict: "approved",
        summary: "The reworked delivery is complete",
        integrated: true,
      });
      await tools.call("mission_complete", {});
    }),
  });

  const mission = await startMission(url, project.id, "Deliver a reworked change");
  const detail = await waitForMission(url, mission.id, "awaiting_acceptance");
  assert.equal(detail.changeSets.length, 2, "both attempts stay auditable");
  assert.deepEqual(observed.mergedChangeSetIds, [observed.latestChangeSetId]);
  assert.match(observed.content ?? "", /answer = 44/);
  assert.deepEqual(detail.integration?.changedFiles, ["src.ts"]);
});

test("multiple ChangeSets integrate cleanly, and a clean primary checkout accepts the merge", async (t) => {
  const { url, project, businessRepo, businessBefore } = await setup(t, {
    coder: async (request) => {
      if (request.objective.includes("test.txt")) {
        await writeFile(
          path.join(request.projectPath, "test.txt"),
          "verified\n",
          "utf8",
        );
        return;
      }
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        "export const answer = 45;\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      await dispatchAndWait(tools, {
        objective: "Write src.ts",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
      await dispatchAndWait(tools, {
        objective: "Write test.txt",
        writeScope: ["test.txt"],
        agentId: "coder",
      });
      const integrated = (await tools.call("mission_integrate")) as {
        merged: boolean;
        integration: MissionIntegrationRecord;
      };
      assert.equal(integrated.merged, true);
      const verified = (await tools.call("mission_verify", {
        verdict: "approved",
        summary: "The integrated delivery matches the objective",
        integrated: true,
      })) as { reworkAllowed: boolean };
      assert.equal(verified.reworkAllowed, false);
      const completed = (await tools.call("mission_complete", {
        summary: "Ready for acceptance",
      })) as { missionState: string };
      assert.equal(completed.missionState, "awaiting_acceptance");
    }),
  });

  const mission = await startMission(url, project.id, "Deliver two files");
  const detail = await waitForMission(url, mission.id, "awaiting_acceptance");

  const integration = detail.integration;
  assert.ok(integration);
  assert.equal(integration.state, "merged");
  assert.equal(integration.branch, `kuro/${mission.id}/integration`);
  assert.deepEqual(integration.changedFiles, ["src.ts", "test.txt"]);
  assert.equal(integration.mergedChangeSetIds.length, 2);
  assert.ok(integration.worktreePath);
  assert.ok(await exists(integration.worktreePath ?? ""));

  // The per-Worker-Run delivery branches exist while the Mission is reviewable...
  const workerBranches = detail.changeSets.map((changeSet) => changeSet.branch);
  assert.equal(workerBranches.length, 2);
  const branchesBefore = await gitBranches(businessRepo);
  for (const branch of workerBranches) {
    assert.ok(branchesBefore.includes(branch), `missing worker branch ${branch}`);
  }

  const acceptance = await getJson<MissionAcceptanceView>(
    `${url}/api/missions/${mission.id}/acceptance`,
  );
  assert.equal(acceptance.status, 200);
  assert.equal(acceptance.body.primaryDirty, false);
  assert.equal(acceptance.body.primaryBranch, "main");
  assert.deepEqual(acceptance.body.availableActions, [
    "merge",
    "keep_branch",
    "pr_handoff",
    "polish",
  ]);
  assert.equal(acceptance.body.integrationWorktreePath, integration.worktreePath);

  // The acceptance boundary closes the SSE stream with terminal events.
  const streamPromise = readMissionSse(
    `${url}/api/missions/${mission.id}/events?after=0`,
  );

  const merged = await postJson<{
    mission: MissionRecord;
    acceptance: { strategy: string; commit: string | null };
    cleanup: { worktreeRemoved: boolean; branchDeleted: boolean };
  }>(`${url}/api/missions/${mission.id}/acceptance/merge`, {});
  assert.equal(merged.status, 200);
  assert.equal(merged.body.mission.state, "completed");
  assert.equal(merged.body.acceptance.strategy, "merge");
  assert.ok(merged.body.acceptance.commit);
  assert.deepEqual(merged.body.cleanup, {
    worktreeRemoved: true,
    branchDeleted: true,
  });

  const stream = await streamPromise;
  const types = stream.events.map((event) => event.type);
  assert.ok(types.includes("mission.integrated"));
  assert.ok(types.includes("mission.review_recorded"));
  assert.ok(types.includes("mission.accepted"));
  assert.equal(stream.events.at(-1)?.type, "mission.completed");

  assert.equal(await exists(integration.worktreePath ?? ""), false);
  assert.ok(!(await gitBranches(businessRepo)).includes(integration.branch));
  // ...and a completed Mission leaves no per-Worker-Run delivery branches behind.
  const branchesAfter = await gitBranches(businessRepo);
  for (const branch of [...workerBranches, integration.branch]) {
    assert.ok(
      !branchesAfter.includes(branch),
      `accepted Mission must not keep delivery branch ${branch}`,
    );
  }
  assert.equal(
    await readFile(path.join(businessRepo, "test.txt"), "utf8"),
    "verified\n",
  );
  assert.match(
    await readFile(path.join(businessRepo, "src.ts"), "utf8"),
    /answer = 45/,
  );
  assert.notDeepEqual(await repositoryFingerprint(businessRepo), businessBefore);

  const final = await getJson<MissionDetail>(`${url}/api/missions/${mission.id}`);
  assert.equal(final.body.acceptance?.strategy, "merge");
});

test("overlapping ChangeSets and concurrent Missions are reported without leaving a stale branch", async (t) => {
  let writes = 0;
  const { url, project, businessRepo } = await setup(t, {
    coder: async (request) => {
      writes += 1;
      await writeFile(
        path.join(request.projectPath, "shared.ts"),
        `export const shared = ${writes};\n`,
        "utf8",
      );
    },
    leader: leaderScript(async (tools, request) => {
      await dispatchAndWait(tools, {
        objective: "Write the shared module",
        writeScope: ["shared.ts"],
        agentId: "coder",
      });
      if (request.objective.includes("two writers")) {
        await dispatchAndWait(tools, {
          objective: "Revise the shared module again",
          writeScope: ["shared.ts"],
          agentId: "coder",
        });
      }
      const integrated = (await tools.call("mission_integrate")) as {
        merged: boolean;
        integration: MissionIntegrationRecord;
        warnings: string[];
      };
      if (request.objective.includes("two writers")) {
        assert.equal(integrated.merged, false);
        return;
      }
      assert.equal(integrated.merged, true);
      await tools.call("mission_verify", {
        verdict: "approved",
        summary: "Integrated delivery reviewed",
        integrated: true,
      });
      await tools.call("mission_complete", {});
    }),
  });

  const first = await startMission(url, project.id, "First mission writes the module");
  const firstDetail = await waitForMission(url, first.id, "awaiting_acceptance");
  assert.equal(firstDetail.integration?.state, "merged");

  const second = await startMission(
    url,
    project.id,
    "Second mission with two writers on one file",
  );
  const secondDetail = await waitForMission(url, second.id, "awaiting_acceptance");
  const integration = secondDetail.integration;
  assert.ok(integration);
  assert.equal(integration.state, "conflict");
  assert.equal(integration.worktreePath, null);
  assert.equal(integration.mergedChangeSetIds.length, 0);
  assert.equal(integration.conflicts.length, 1);
  assert.equal(integration.conflicts[0]?.kind, "file_overlap");
  assert.equal(integration.conflicts[0]?.path, "shared.ts");
  assert.equal(integration.conflicts[0]?.changeSetIds.length, 2);
  assert.deepEqual(
    integration.crossMissionOverlaps.map(
      (overlap: CrossMissionFileOverlap) => `${overlap.missionId}:${overlap.path}`,
    ),
    [`${first.id}:shared.ts`],
  );
  assert.ok(!(await gitBranches(businessRepo)).includes(integration.branch));

  const acceptance = await getJson<MissionAcceptanceView>(
    `${url}/api/missions/${second.id}/acceptance`,
  );
  assert.equal(acceptance.body.integrationState, "conflict");
  assert.deepEqual(acceptance.body.availableActions, ["polish"]);
  assert.ok(
    acceptance.body.blockedReasons.some((reason) => reason.includes("No merged integration")),
  );

  const refused = await postJson<{ error: { code: string } }>(
    `${url}/api/missions/${second.id}/acceptance/merge`,
    {},
  );
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "integration_unavailable");
});

test("a real Git merge conflict is aborted, reported, and leaves no integration branch", async (t) => {
  const { url, project, businessRepo } = await setup(t, {
    coder: async (request) => {
      if (request.objective.includes("nested")) {
        await mkdir(path.join(request.projectPath, "thing"), { recursive: true });
        await writeFile(
          path.join(request.projectPath, "thing", "inner"),
          "nested\n",
          "utf8",
        );
        return;
      }
      await writeFile(path.join(request.projectPath, "thing"), "outer\n", "utf8");
    },
    leader: leaderScript(async (tools) => {
      await dispatchAndWait(tools, {
        objective: "Create the outer file",
        writeScope: ["thing"],
        agentId: "coder",
      });
      await dispatchAndWait(tools, {
        objective: "Create the nested path",
        writeScope: ["thing/inner"],
        agentId: "coder",
      });
      const integrated = (await tools.call("mission_integrate")) as {
        merged: boolean;
        integration: MissionIntegrationRecord;
      };
      assert.equal(integrated.merged, false);
      assert.equal(integrated.integration.conflicts[0]?.kind, "git_conflict");
    }),
  });

  const mission = await startMission(url, project.id, "Create conflicting file shapes");
  const detail = await waitForMission(url, mission.id, "awaiting_acceptance");
  const integration = detail.integration;
  assert.ok(integration);
  assert.equal(integration.state, "conflict");
  assert.ok(
    integration.conflicts.some((conflict) => conflict.kind === "git_conflict"),
    "the refused merge must report the Git conflict",
  );
  assert.equal(integration.worktreePath, null);
  assert.ok(!(await gitBranches(businessRepo)).includes(integration.branch));
  assert.ok(
    (await repositoryFingerprint(businessRepo)).files.every(
      (file) => !file.endsWith(path.join("thing", "inner")),
    ),
    "a failed integration must never write into the primary checkout",
  );
});

test("a dirty primary checkout refuses the merge and offers branch handoff, then polish re-enters execution", async (t) => {
  let leaderCalls = 0;
  const { url, project, businessRepo } = await setup(t, {
    coder: async (request) => {
      if (request.objective.includes("polish")) {
        await writeFile(
          path.join(request.projectPath, "polish.txt"),
          "polished\n",
          "utf8",
        );
        return;
      }
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        "export const answer = 46;\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      leaderCalls += 1;
      if (leaderCalls === 1) {
        await dispatchAndWait(tools, {
          objective: "Write src.ts",
          writeScope: ["src.ts"],
          agentId: "coder",
        });
      } else {
        await dispatchAndWait(tools, {
          objective: "Apply the polish request",
          writeScope: ["polish.txt"],
          agentId: "coder",
        });
      }
      await tools.call("mission_integrate");
      await tools.call("mission_verify", {
        verdict: "approved",
        summary: "Reviewed",
        integrated: true,
      });
      await tools.call("mission_complete", {});
    }),
  });

  const mission = await startMission(url, project.id, "Deliver and polish");
  await waitForMission(url, mission.id, "awaiting_acceptance");

  // The developer's own uncommitted work must never be clobbered.
  await writeFile(path.join(businessRepo, "notes-dirty.txt"), "mine\n", "utf8");

  const acceptance = await getJson<MissionAcceptanceView>(
    `${url}/api/missions/${mission.id}/acceptance`,
  );
  assert.equal(acceptance.body.primaryDirty, true);
  assert.deepEqual(acceptance.body.primaryModifiedFiles, ["notes-dirty.txt"]);
  assert.deepEqual(acceptance.body.availableActions, [
    "keep_branch",
    "pr_handoff",
    "polish",
  ]);

  const merge = await postJson<{ error: { code: string } }>(
    `${url}/api/missions/${mission.id}/acceptance/merge`,
    {},
  );
  assert.equal(merge.status, 409);
  assert.equal(merge.body.error.code, "primary_checkout_dirty");

  // A follow-up polish request runs inside the same Mission and re-integrates.
  const polish = await postJson<{ polishStarted: boolean }>(
    `${url}/api/missions/${mission.id}/acceptance/polish`,
    { message: "Please add polish.txt" },
  );
  assert.equal(polish.status, 202);
  assert.equal(polish.body.polishStarted, true);

  const polished = await waitFor(
    async () => {
      const response = await getJson<MissionDetail>(
        `${url}/api/missions/${mission.id}`,
      );
      const integration = response.body.integration;
      return response.body.mission.state === "awaiting_acceptance" &&
        integration?.state === "merged" &&
        integration.changedFiles.includes("polish.txt")
        ? response.body
        : null;
    },
    { label: "Mission to return to acceptance after polish", timeoutMs: 20_000 },
  );
  assert.equal(polished.reviews.length, 2);
  const integrationWorktree = polished.integration?.worktreePath;
  assert.ok(integrationWorktree);
  assert.ok(await exists(integrationWorktree));

  const kept = await postJson<{
    mission: MissionRecord;
    acceptance: { strategy: string; branch: string };
    cleanup: { worktreeRemoved: boolean; branchDeleted: boolean };
  }>(`${url}/api/missions/${mission.id}/acceptance/keep-branch`, {
    note: "Keeping the branch while my checkout is dirty",
  });
  assert.equal(kept.status, 200);
  assert.equal(kept.body.mission.state, "completed");
  assert.equal(kept.body.acceptance.strategy, "keep_branch");
  assert.equal(kept.body.cleanup.branchDeleted, false);
  assert.equal(await exists(integrationWorktree), false);
  assert.ok((await gitBranches(businessRepo)).includes(kept.body.acceptance.branch));

  const after = await repositoryFingerprint(businessRepo);
  assert.equal(after.status, "?? notes-dirty.txt");
  assert.equal(await readFile(path.join(businessRepo, "notes-dirty.txt"), "utf8"), "mine\n");
  assert.equal(
    await readFile(path.join(businessRepo, "src.ts"), "utf8"),
    "export const answer = 42;\n",
    "the primary checkout must never receive the integration before acceptance",
  );
});

test("a PR handoff keeps the integration branch when the primary checkout is dirty", async (t) => {
  const { url, project, businessRepo } = await setup(t, {
    leader: leaderScript(async (tools) => {
      await dispatchAndWait(tools, {
        objective: "Write src.ts",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
      await tools.call("mission_integrate");
      await tools.call("mission_verify", {
        verdict: "approved",
        summary: "Reviewed",
        integrated: true,
      });
      await tools.call("mission_complete", {});
    }),
  });

  const mission = await startMission(url, project.id, "Hand off a pull request");
  const detail = await waitForMission(url, mission.id, "awaiting_acceptance");
  await writeFile(path.join(businessRepo, "wip.txt"), "wip\n", "utf8");

  const handoff = await postJson<{
    mission: MissionRecord;
    acceptance: { strategy: string; branch: string };
    pullRequest: {
      headBranch: string;
      baseBranch: string;
      title: string;
      body: string;
      manual: boolean;
    } | null;
  }>(`${url}/api/missions/${mission.id}/acceptance/pr-handoff`, {
    title: "Kuro delivery",
  });
  assert.equal(handoff.status, 200);
  assert.equal(handoff.body.mission.state, "completed");
  assert.equal(handoff.body.acceptance.strategy, "pr_handoff");
  assert.ok(handoff.body.pullRequest);
  assert.equal(handoff.body.pullRequest.headBranch, handoff.body.acceptance.branch);
  assert.equal(handoff.body.pullRequest.baseBranch, "main");
  assert.equal(handoff.body.pullRequest.manual, true);
  assert.match(handoff.body.pullRequest.body, /src\.ts/);
  assert.ok(
    (await gitBranches(businessRepo)).includes(handoff.body.acceptance.branch),
    "the PR head branch must survive the handoff",
  );
  // Only the integration branch survives a handoff: the per-Worker-Run delivery
  // branches are deleted once the delivery is accepted.
  const branchesAfter = await gitBranches(businessRepo);
  for (const branch of detail.changeSets.map((changeSet) => changeSet.branch)) {
    assert.ok(
      !branchesAfter.includes(branch),
      `accepted Mission must not keep delivery branch ${branch}`,
    );
  }
  assert.equal(await readFile(path.join(businessRepo, "wip.txt"), "utf8"), "wip\n");
});

// ---------------------------------------------------------------------------
// Durable plan decisions: reject, edit, and the unwinding-turn race (N5).
// ---------------------------------------------------------------------------

/** A promise a test resolves by hand, so a Leader turn can be held open. */
function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const BROAD_PLAN = {
  summary: "Split the change between the coder and the researcher",
  dispatches: [
    {
      agentId: "coder",
      objective: "Implement the change",
      writeScope: ["src.ts"],
      estimatedCostTier: "low",
    },
  ],
};

test("a rejected plan resumes the Leader in planning so it can resubmit and complete", async (t) => {
  let leaderCalls = 0;
  const observed: { decisions: string[]; resumedObjective: string } = {
    decisions: [],
    resumedObjective: "",
  };
  const { url, project } = await setup(t, {
    planApprovalTimeoutMs: 1000,
    leader: leaderScript(async (tools, request) => {
      leaderCalls += 1;
      if (leaderCalls === 1) {
        const first = (await tools.call("plan_submit", BROAD_PLAN)) as {
          decision: string;
        };
        observed.decisions.push(first.decision);
        return;
      }
      observed.resumedObjective = request.objective;
      const second = (await tools.call("plan_submit", {
        summary: "Narrow the change to src.ts only",
        dispatches: BROAD_PLAN.dispatches,
      })) as { decision: string };
      observed.decisions.push(second.decision);
      if (second.decision !== "approved") return;
      await dispatchAndWait(tools, {
        objective: "Implement the change",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
    }),
  });

  const mission = await startMission(url, project.id, "Deliver after a durable rejection");
  await waitFor(
    async () => (observed.decisions[0] === "pending" ? true : null),
    { label: "plan_submit to time out as pending", timeoutMs: 10_000 },
  );
  // The first Leader turn finishes before the rejection arrives, so no live
  // `plan_submit` call is waiting: only the Daemon can resume the Leader.
  await waitFor(
    async () => {
      const response = await getJson<MissionDetail>(
        `${url}/api/missions/${mission.id}`,
      );
      return response.body.mission.state === "awaiting_approval" ? true : null;
    },
    { label: "the first Leader turn to finish" },
  );

  const rejected = await postJson<{
    mission: MissionRecord;
    decided: boolean;
    resumed: boolean;
  }>(`${url}/api/missions/${mission.id}/plan/reject`, {
    reason: "Too broad, narrow it to src.ts",
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.mission.state, "planning");
  assert.equal(rejected.body.decided, false);
  assert.equal(rejected.body.resumed, true);

  // The resumed Leader must go back through the same approval gate.
  await waitForPendingPlan(url, mission.id, 2);
  const approved = await postJson<{
    mission: MissionRecord;
    decided: boolean;
    resumed: boolean;
  }>(`${url}/api/missions/${mission.id}/plan/approve`, {
    note: "Now it is narrow enough",
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.decided, true);
  assert.equal(approved.body.resumed, false);

  const detail = await waitForMission(url, mission.id, "completed");
  assert.equal(leaderCalls, 2, "a rejection must re-enter the Leader Session");
  assert.deepEqual(observed.decisions, ["pending", "approved"]);
  assert.match(observed.resumedObjective, /rejected the following dispatch plan/);
  assert.match(observed.resumedObjective, /Too broad, narrow it to src\.ts/);
  assert.equal(detail.changeSets.length, 1);
  assert.equal(detail.mission.failureReason, null);
});

test("an edited plan resumes the Leader with the user's dispatches so it can resubmit and complete", async (t) => {
  let leaderCalls = 0;
  const observed: { decisions: string[]; resumedObjective: string } = {
    decisions: [],
    resumedObjective: "",
  };
  const { url, project } = await setup(t, {
    planApprovalTimeoutMs: 1000,
    leader: leaderScript(async (tools, request) => {
      leaderCalls += 1;
      if (leaderCalls === 1) {
        const first = (await tools.call("plan_submit", BROAD_PLAN)) as {
          decision: string;
        };
        observed.decisions.push(first.decision);
        return;
      }
      observed.resumedObjective = request.objective;
      // Resubmit exactly what the user edited the plan to, then execute it.
      const second = (await tools.call("plan_submit", {
        summary: "Narrow the change to src.ts only",
        dispatches: [
          {
            agentId: "coder",
            objective: "Only touch src.ts",
            writeScope: ["src.ts"],
            estimatedCostTier: "low",
          },
        ],
      })) as { decision: string };
      observed.decisions.push(second.decision);
      if (second.decision !== "approved") return;
      await dispatchAndWait(tools, {
        objective: "Only touch src.ts",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
    }),
  });

  const mission = await startMission(url, project.id, "Deliver after a durable edit");
  await waitFor(
    async () => (observed.decisions[0] === "pending" ? true : null),
    { label: "plan_submit to time out as pending", timeoutMs: 10_000 },
  );
  await waitFor(
    async () => {
      const response = await getJson<MissionDetail>(
        `${url}/api/missions/${mission.id}`,
      );
      return response.body.mission.state === "awaiting_approval" ? true : null;
    },
    { label: "the first Leader turn to finish" },
  );

  const edited = await putJson<{
    mission: MissionRecord;
    plan: MissionPlanRecord;
    decided: boolean;
    resumed: boolean;
  }>(`${url}/api/missions/${mission.id}/plan`, {
    summary: "Narrow the change to src.ts only",
    dispatches: [
      {
        agentId: "coder",
        objective: "Only touch src.ts",
        writeScope: ["src.ts"],
        estimatedCostTier: "low",
      },
    ],
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.mission.state, "planning");
  assert.equal(edited.body.decided, false);
  assert.equal(edited.body.resumed, true);

  await waitForPendingPlan(url, mission.id, 2);
  const approved = await postJson<{ decided: boolean; resumed: boolean }>(
    `${url}/api/missions/${mission.id}/plan/approve`,
    {},
  );
  assert.equal(approved.body.decided, true);
  assert.equal(approved.body.resumed, false);

  const detail = await waitForMission(url, mission.id, "completed");
  assert.equal(leaderCalls, 2, "an edit must re-enter the Leader Session");
  assert.match(observed.resumedObjective, /edited the following dispatch plan/);
  assert.match(observed.resumedObjective, /Only touch src\.ts/);
  assert.deepEqual(observed.decisions, ["pending", "approved"]);
  assert.equal(detail.changeSets.length, 1);
  assert.equal(detail.plans.length, 2);
});

test("a plan decision that lands while the timed-out Leader turn is still unwinding is not lost", async (t) => {
  const gate = createDeferred();
  let leaderCalls = 0;
  const observed: { decision?: string; dispatches: number } = { dispatches: 0 };
  const { url, project } = await setup(t, {
    planApprovalTimeoutMs: 1000,
    leader: leaderScript(async (tools, request) => {
      leaderCalls += 1;
      if (leaderCalls === 1) {
        const result = (await tools.call("plan_submit", BROAD_PLAN)) as {
          decision: string;
        };
        observed.decision = result.decision;
        // Hold the turn open: the approval now lands while it is unwinding.
        await gate.promise;
        return;
      }
      assert.match(request.objective, /approved the following dispatch plan/);
      await dispatchAndWait(tools, {
        objective: "Implement the change",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
      observed.dispatches += 1;
    }),
  });

  const mission = await startMission(url, project.id, "Race a plan decision");
  await waitFor(
    async () => (observed.decision === "pending" ? true : null),
    { label: "plan_submit to time out as pending", timeoutMs: 10_000 },
  );

  // The original Leader turn is still inside the Harness when the decision
  // arrives, so the Daemon has to queue the resume instead of dropping it.
  const approved = await postJson<{
    mission: MissionRecord;
    decided: boolean;
    resumed: boolean;
  }>(`${url}/api/missions/${mission.id}/plan/approve`, {});
  assert.equal(approved.status, 200);
  assert.equal(approved.body.decided, false);
  assert.equal(approved.body.resumed, true);
  assert.equal(approved.body.mission.state, "executing");
  gate.resolve();

  const detail = await waitForMission(url, mission.id, "completed");
  assert.equal(leaderCalls, 2, "the queued decision must resume the Leader");
  assert.equal(observed.dispatches, 1);
  assert.equal(detail.changeSets.length, 1);
  assert.equal(detail.mission.failureReason, null);
  const types = detail.events.map((event) => event.type);
  assert.ok(!types.includes("mission.failed"));
  // The unwinding turn must neither fail the Mission nor complete it before the
  // resumed turn actually ran the dispatched work.
  const started = types.indexOf("worker_run.started");
  const completed = types.indexOf("mission.completed");
  assert.ok(started >= 0, "the resumed turn must dispatch a Worker Run");
  assert.ok(
    started < completed,
    "the Mission must not complete before the resumed turn dispatched work",
  );
});

// ---------------------------------------------------------------------------
// Acceptance freshness (B2).
// ---------------------------------------------------------------------------

test("a rework ChangeSet makes the integration stale until mission_integrate is re-run", async (t) => {
  let coderRuns = 0;
  const observed: {
    refused: string;
    latestChangeSetId: string;
    mergedChangeSetIds: string[];
    content: string;
  } = {
    refused: "",
    latestChangeSetId: "",
    mergedChangeSetIds: [],
    content: "",
  };
  const { url, project, businessRepo } = await setup(t, {
    coder: async (request) => {
      coderRuns += 1;
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        `export const answer = ${42 + coderRuns};\n`,
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      const first = await dispatchAndWait(tools, {
        objective: "Implement the endpoint",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
      await tools.call("mission_integrate");
      const review = await dispatchAndWait(tools, {
        objective: "Audit the implementation",
        agentId: "code-reviewer",
      });
      const rejected = (await tools.call("mission_verify", {
        verdict: "rejected",
        summary: "The first attempt is incomplete",
        findings: ["Handle the empty case"],
        changeSetId: first.changeSet?.id,
        reviewerWorkerRunId: review.workerRun.workerRunId,
      })) as { reworkWorkerRunId: string | null };
      assert.ok(rejected.reworkWorkerRunId);
      await awaitWorkerTerminal(tools, rejected.reworkWorkerRunId);
      const latest = (await tools.call("artifact_inspect", {
        taskId: first.workerRun.taskId,
      })) as { changeSet: ChangeSetRecord };
      observed.latestChangeSetId = latest.changeSet.id;

      // The recorded integration predates the rework: completing now would
      // accept a delivery that silently omits the latest ChangeSet.
      observed.refused = await tools.callExpectError("mission_complete", {
        summary: "Ready for acceptance",
      });

      const integrated = (await tools.call("mission_integrate")) as {
        merged: boolean;
        integration: MissionIntegrationRecord;
      };
      assert.equal(integrated.merged, true);
      observed.mergedChangeSetIds = integrated.integration.mergedChangeSetIds;
      const worktreePath = integrated.integration.worktreePath;
      observed.content = worktreePath
        ? await readFile(path.join(worktreePath, "src.ts"), "utf8")
        : "";
      await tools.call("mission_verify", {
        verdict: "approved",
        summary: "The rework is complete",
        integrated: true,
      });
      await tools.call("mission_complete", {});
    }),
  });

  const mission = await startMission(url, project.id, "Deliver a reworked change");
  const detail = await waitForMission(url, mission.id, "awaiting_acceptance");

  assert.match(observed.refused, /stale/);
  assert.match(observed.refused, /mission_integrate/);
  assert.deepEqual(observed.mergedChangeSetIds, [observed.latestChangeSetId]);
  assert.match(observed.content, /answer = 44/);
  assert.deepEqual(detail.integration?.mergedChangeSetIds, [
    detail.changeSets.at(-1)?.id,
  ]);

  // The re-integrated delivery accepts the reworked file, not the first attempt.
  const merged = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions/${mission.id}/acceptance/merge`,
    {},
  );
  assert.equal(merged.status, 200);
  assert.equal(merged.body.mission.state, "completed");
  assert.match(
    await readFile(path.join(businessRepo, "src.ts"), "utf8"),
    /answer = 44/,
  );
});

test("acceptance refuses a stale integration and offers only polish", async (t) => {
  const { url, project, daemon } = await setup(t, {
    leader: leaderScript(async (tools) => {
      await dispatchAndWait(tools, {
        objective: "Write src.ts",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
      await tools.call("mission_integrate");
      await tools.call("mission_verify", {
        verdict: "approved",
        summary: "Reviewed",
        integrated: true,
      });
      await tools.call("mission_complete", {});
    }),
  });

  const mission = await startMission(url, project.id, "Deliver then land a late ChangeSet");
  const detail = await waitForMission(url, mission.id, "awaiting_acceptance");
  const integration = detail.integration;
  assert.ok(integration);
  assert.equal(integration.state, "merged");

  // A ChangeSet that lands after acceptance (an out-of-band rework row) makes the
  // recorded integration stale: accepting it would silently drop that work.
  const lateTask = daemon.store.createTask({
    id: "late-task",
    missionId: mission.id,
    objective: "Late rework",
  });
  const lateRun = daemon.store.createWorkerRun({
    id: "late-worker-run",
    missionId: mission.id,
    taskId: lateTask.id,
    agentId: "coder",
    harnessId: "codex",
  });
  daemon.store.updateWorkerRunState(lateRun.id, "completed");
  daemon.store.createChangeSet({
    id: "late-changeset",
    missionId: mission.id,
    taskId: lateTask.id,
    workerRunId: lateRun.id,
    baseCommit: integration.baseCommit,
    headCommit: integration.headCommit,
    branch: `kuro/${mission.id}/late-worker-run`,
    changedFiles: ["late.ts"],
    diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
    patch: "",
  });

  const view = await getJson<MissionAcceptanceView>(
    `${url}/api/missions/${mission.id}/acceptance`,
  );
  assert.deepEqual(view.body.availableActions, ["polish"]);
  assert.ok(
    view.body.blockedReasons.some((reason) => reason.includes("stale")),
    "the boundary must explain that the integration is stale",
  );

  for (const action of ["merge", "keep-branch", "pr-handoff"]) {
    const refused = await postJson<{ error: { code: string; message: string } }>(
      `${url}/api/missions/${mission.id}/acceptance/${action}`,
      {},
    );
    assert.equal(refused.status, 409, `acceptance/${action} must be refused`);
    assert.equal(refused.body.error.code, "integration_unavailable");
    assert.match(refused.body.error.message, /stale/);
  }

  // `mission_integrate` is refused at the acceptance boundary, which is exactly
  // why the Daemon never opens it with a stale integration in the first place.
  const integrate = await postJson<{ error: { code: string } }>(
    `${url}/api/missions/${mission.id}/integrate`,
    {},
  );
  assert.equal(integrate.status, 409);
  assert.equal(integrate.body.error.code, "invalid_mission_state");
});

test("polish that produces a ChangeSet re-integrates before returning to acceptance", async (t) => {
  let leaderCalls = 0;
  const { url, project, businessRepo, daemon } = await setup(t, {
    coder: async (request) => {
      if (request.objective.includes("polish")) {
        await writeFile(
          path.join(request.projectPath, "polish.txt"),
          "polished\n",
          "utf8",
        );
        return;
      }
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        "export const answer = 47;\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      leaderCalls += 1;
      if (leaderCalls === 1) {
        await dispatchAndWait(tools, {
          objective: "Write src.ts",
          writeScope: ["src.ts"],
          agentId: "coder",
        });
        await tools.call("mission_integrate");
        await tools.call("mission_verify", {
          verdict: "approved",
          summary: "Reviewed",
          integrated: true,
        });
        await tools.call("mission_complete", {});
        return;
      }
      // The polish turn never integrates: the Daemon must do it before it hands
      // the Mission back to the human.
      await dispatchAndWait(tools, {
        objective: "Apply the polish request",
        writeScope: ["polish.txt"],
        agentId: "coder",
      });
    }),
  });

  const mission = await startMission(url, project.id, "Deliver and polish");
  const first = await waitForMission(url, mission.id, "awaiting_acceptance");
  assert.ok(!(first.integration?.changedFiles ?? []).includes("polish.txt"));
  // Wait for the first Leader turn to settle before asking for a polish turn, so
  // the polish dispatch is not refused by the tail of the turn that just ended.
  await daemon.runner.settledAll();

  const polish = await postJson<{ polishStarted: boolean }>(
    `${url}/api/missions/${mission.id}/acceptance/polish`,
    { message: "Please add polish.txt" },
  );
  assert.equal(polish.status, 202);
  assert.equal(polish.body.polishStarted, true);

  const polished = await waitFor(
    async () => {
      const response = await getJson<MissionDetail>(
        `${url}/api/missions/${mission.id}`,
      );
      const integration = response.body.integration;
      return response.body.mission.state === "awaiting_acceptance" &&
        integration?.state === "merged" &&
        integration.changedFiles.includes("polish.txt")
        ? response.body
        : null;
    },
    { label: "the polished ChangeSet to be integrated automatically", timeoutMs: 20_000 },
  );
  assert.equal(polished.integration?.mergedChangeSetIds.length, 2);

  const view = await getJson<MissionAcceptanceView>(
    `${url}/api/missions/${mission.id}/acceptance`,
  );
  assert.deepEqual(view.body.availableActions, [
    "merge",
    "keep_branch",
    "pr_handoff",
    "polish",
  ]);

  const merged = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions/${mission.id}/acceptance/merge`,
    {},
  );
  assert.equal(merged.status, 200);
  assert.equal(merged.body.mission.state, "completed");
  assert.equal(
    await readFile(path.join(businessRepo, "polish.txt"), "utf8"),
    "polished\n",
    "accepting must include the polished work",
  );
  assert.match(
    await readFile(path.join(businessRepo, "src.ts"), "utf8"),
    /answer = 47/,
  );
});

// ---------------------------------------------------------------------------
// State-machine and plan-edit hygiene (N7, N10).
// ---------------------------------------------------------------------------

test("a Mission left in verifying cannot complete without a delivery", async (t) => {
  const { daemon, project } = await setup(t);
  const mission = daemon.store.createMission({
    id: "mission-verifying-without-delivery",
    projectId: project.id,
    objective: "Prove the zero-ChangeSet guard",
    mode: "squad",
    squadId: project.squad,
    leaderAgentId: project.leader,
  });
  daemon.store.updateMissionState(mission.id, "planning");
  daemon.store.updateMissionState(mission.id, "executing");
  daemon.store.updateMissionState(mission.id, "verifying");

  await assert.rejects(
    daemon.delivery.complete(mission.id),
    /mission_complete without a ChangeSet requires executing/,
  );
  assert.equal(daemon.store.getMission(mission.id)?.state, "verifying");
});

test("an illegal Mission transition is reported as 409 Conflict", async (t) => {
  const { daemon, project } = await setup(t);
  const mission = daemon.store.createMission({
    id: "mission-illegal-transition",
    projectId: project.id,
    objective: "Prove the HTTP mapping",
    mode: "squad",
    squadId: project.squad,
    leaderAgentId: project.leader,
  });
  daemon.store.updateMissionState(mission.id, "planning");
  daemon.store.updateMissionState(mission.id, "executing");

  // The store is the only place an illegal transition can originate; the API must
  // report it as a caller conflict rather than falling through to a 500.
  const delivery = Object.create(daemon.delivery) as typeof daemon.delivery;
  delivery.complete = async () => {
    throw new InvalidMissionTransitionError("executing", "completed");
  };
  const app = createHttpApp({
    homeRepo: daemon.homeRepo,
    store: daemon.store,
    runner: daemon.runner,
    continuity: daemon.continuity,
    plans: daemon.plans,
    delivery,
    commander: daemon.commander,
    permissions: daemon.permissions,
    interventions: daemon.interventions,
    workbench: daemon.workbench,
    descriptors: daemon.descriptors,
    evolution: daemon.evolution,
    evolutionBus: daemon.evolutionBus,
    dream: daemon.dream,
    onboarding: daemon.onboarding,
    bus: daemon.bus,
    stateDbPath: daemon.paths.stateDbPath,
    controlToken: daemon.controlToken,
  });
  const response = await app.request(
    `http://127.0.0.1/api/missions/${mission.id}/complete`,
    {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1" },
      body: "{}",
    },
  );
  assert.equal(response.status, 409);
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "invalid_mission_transition");
});

test("plan.edit validates the edited dispatches against the bound Squad", async (t) => {
  const { url, project } = await setup(t, {
    planApprovalTimeoutMs: 1000,
    leader: leaderScript(async (tools) => {
      await tools.call("plan_submit", BROAD_PLAN);
    }),
  });

  const mission = await startMission(url, project.id, "Edit a durable plan");
  await waitForPendingPlan(url, mission.id, 1);

  const unknownAgent = await putJson<{ error: { code: string } }>(
    `${url}/api/missions/${mission.id}/plan`,
    {
      summary: "Name an Agent that does not exist",
      dispatches: [
        {
          agentId: "intruder",
          objective: "Do something else",
          writeScope: [],
          estimatedCostTier: "low",
        },
      ],
    },
  );
  assert.equal(unknownAgent.status, 400);
  assert.equal(unknownAgent.body.error.code, "invalid_plan");

  const leader = await putJson<{ error: { code: string } }>(
    `${url}/api/missions/${mission.id}/plan`,
    {
      summary: "Name the Leader as a worker",
      dispatches: [
        {
          agentId: project.leader,
          objective: "Do it yourself",
          writeScope: [],
          estimatedCostTier: "low",
        },
      ],
    },
  );
  assert.equal(leader.status, 400);
  assert.equal(leader.body.error.code, "invalid_plan");

  // The refused edits persisted nothing; the pending plan is still revision 1.
  const plans = await getJson<{ plan: MissionPlanRecord | null }>(
    `${url}/api/missions/${mission.id}/plans`,
  );
  assert.equal(plans.body.plan?.revision, 1);
  assert.equal(plans.body.plan?.summary, BROAD_PLAN.summary);

  // Release the waiting plan_submit so the Leader turn can end.
  const approved = await postJson<{ decided: boolean }>(
    `${url}/api/missions/${mission.id}/plan/approve`,
    {},
  );
  assert.equal(approved.body.decided, true);
  await waitForMission(url, mission.id, "completed");
});

test("a retried acceptance succeeds when the merge already landed and the branch is gone", async (t) => {
  const { url, project, businessRepo, daemon } = await setup(t, {
    leader: leaderScript(async (tools) => {
      await dispatchAndWait(tools, {
        objective: "Write src.ts",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
      await tools.call("mission_integrate");
      await tools.call("mission_verify", {
        verdict: "approved",
        summary: "Reviewed",
        integrated: true,
      });
      await tools.call("mission_complete", {});
    }),
  });

  const mission = await startMission(url, project.id, "Retry an acceptance after a crash");
  const detail = await waitForMission(url, mission.id, "awaiting_acceptance");
  const integration = detail.integration;
  assert.ok(integration);
  assert.equal(integration.state, "merged");

  // Simulate a crashed acceptance: the merge already landed in the primary and
  // the integration branch was cleaned up before the acceptance was recorded.
  await runGit(businessRepo, ["merge", "--ff-only", integration.branch]);
  await daemon.worktrees.releaseIntegration({
    repoPath: businessRepo,
    missionId: mission.id,
    deleteBranch: true,
  });
  assert.ok(!(await gitBranches(businessRepo)).includes(integration.branch));

  const merged = await postJson<{
    mission: MissionRecord;
    acceptance: { strategy: string; commit: string | null };
    cleanup: { worktreeRemoved: boolean; branchDeleted: boolean };
  }>(`${url}/api/missions/${mission.id}/acceptance/merge`, {});
  assert.equal(merged.status, 200);
  assert.equal(merged.body.mission.state, "completed");
  assert.equal(merged.body.acceptance.strategy, "merge");
  assert.equal(
    merged.body.acceptance.commit,
    await runGit(businessRepo, ["rev-parse", "HEAD"]),
  );
  assert.deepEqual(merged.body.cleanup, {
    worktreeRemoved: true,
    branchDeleted: true,
  });
  assert.match(
    await readFile(path.join(businessRepo, "src.ts"), "utf8"),
    /answer = 43/,
  );
});

test("two Missions of one Project can accept their merges concurrently", async (t) => {
  const { url, project, businessRepo } = await setup(t, {
    coder: async (request) => {
      const file = request.objective.includes("b.ts") ? "b.ts" : "a.ts";
      await writeFile(path.join(request.projectPath, file), `${file}\n`, "utf8");
    },
    leader: leaderScript(async (tools, request) => {
      const file = request.objective.includes("b.ts") ? "b.ts" : "a.ts";
      await dispatchAndWait(tools, {
        objective: `Write ${file}`,
        writeScope: [file],
        agentId: "coder",
      });
      await tools.call("mission_integrate");
      await tools.call("mission_verify", {
        verdict: "approved",
        summary: "Reviewed",
        integrated: true,
      });
      await tools.call("mission_complete", {});
    }),
  });

  const first = await startMission(url, project.id, "Deliver a.ts");
  const second = await startMission(url, project.id, "Deliver b.ts");
  await waitForMission(url, first.id, "awaiting_acceptance");
  await waitForMission(url, second.id, "awaiting_acceptance");

  // Merges in one repository are serialized by the Daemon, so neither handoff
  // can race `.git/index.lock` or abort the other's in-progress merge.
  const [left, right] = await Promise.all([
    postJson<{ mission: MissionRecord }>(
      `${url}/api/missions/${first.id}/acceptance/merge`,
      {},
    ),
    postJson<{ mission: MissionRecord }>(
      `${url}/api/missions/${second.id}/acceptance/merge`,
      {},
    ),
  ]);
  assert.equal(left.status, 200, JSON.stringify(left.body));
  assert.equal(right.status, 200, JSON.stringify(right.body));
  assert.equal(left.body.mission.state, "completed");
  assert.equal(right.body.mission.state, "completed");
  assert.equal(await readFile(path.join(businessRepo, "a.ts"), "utf8"), "a.ts\n");
  assert.equal(await readFile(path.join(businessRepo, "b.ts"), "utf8"), "b.ts\n");
});

test("integration and acceptance merges work in a repository with NO local identity", async (t) => {
  // A repository whose commits carry an explicit `-c` identity but whose config
  // has no `user.name`/`user.email` at all: exactly the shape of a CI checkout.
  // `user.useConfigOnly=true` (set by `makeGitRepository`) disables the GECOS
  // fallback, so a merge that forgets an identity fails here instead of only on
  // a Linux runner.
  const { url, project, businessRepo } = await setup(t, {
    coder: async (request) => {
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        "export const answer = 77;\n",
        "utf8",
      );
    },
    leader: leaderScript(async (tools) => {
      await dispatchAndWait(tools, {
        objective: "Implement the change",
        writeScope: ["src.ts"],
        agentId: "coder",
      });
      const integrated = (await tools.call("mission_integrate")) as {
        merged: boolean;
      };
      assert.equal(integrated.merged, true);
      await tools.call("mission_verify", {
        verdict: "approved",
        summary: "Integrated",
        integrated: true,
      });
      await tools.call("mission_complete", {});
    }),
  });

  // The repository really has no configured identity.
  assert.equal(
    await runGit(businessRepo, ["config", "--local", "--get", "user.name"]).catch(
      () => "",
    ),
    "",
  );
  assert.equal(
    await runGit(businessRepo, ["config", "--local", "--get", "user.email"]).catch(
      () => "",
    ),
    "",
  );
  assert.equal(
    await runGit(businessRepo, ["config", "--local", "--get", "user.useConfigOnly"]),
    "true",
  );

  const mission = await startMission(url, project.id, "Deliver with no identity");
  const detail = await waitForMission(url, mission.id, "awaiting_acceptance");
  assert.equal(detail.integration?.state, "merged");

  // Advance the PRIMARY branch so acceptance cannot fast-forward: the accept path
  // must create its own `--no-ff` merge commit (which needs the identity
  // fallback), not merely move the branch pointer.
  await writeFile(
    path.join(businessRepo, "unrelated.txt"),
    "unrelated work landed on main\n",
    "utf8",
  );
  await runGit(businessRepo, ["add", "unrelated.txt"]);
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
    "chore: advance the primary branch",
  ]);
  const primaryBeforeAccept = await runGit(businessRepo, ["rev-parse", "HEAD"]);

  // Accepting into the primary checkout also creates a merge commit.
  const merged = await postJson<{
    mission: MissionRecord;
    acceptance: { commit: string | null };
  }>(`${url}/api/missions/${mission.id}/acceptance/merge`, {});
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.ok(merged.body.acceptance.commit);
  assert.equal(
    await runGit(businessRepo, ["cat-file", "-t", merged.body.acceptance.commit ?? ""]),
    "commit",
  );
  assert.equal(
    await runGit(businessRepo, ["show", "HEAD:src.ts"]),
    "export const answer = 77;",
  );
  // A real two-parent merge, not a fast-forward.
  const parents = (
    await runGit(businessRepo, ["rev-list", "--parents", "-n", "1", "HEAD"])
  )
    .split(" ")
    .filter((entry) => entry.length > 0);
  assert.equal(parents.length, 3, "the acceptance commit must be a --no-ff merge");
  assert.equal(parents[1], primaryBeforeAccept);
  assert.equal(
    await runGit(businessRepo, ["show", "HEAD:unrelated.txt"]),
    "unrelated work landed on main",
  );
});
