import assert from "node:assert/strict";
import test from "node:test";
import {
  COMMANDER_TOOL_NAMES,
  artifactInspectInputSchema,
  changeSetRecordSchema,
  frictionRecordSchema,
  missionCompleteInputSchema,
  missionDetailSchema,
  missionIntegrateInputSchema,
  missionPlanRecordSchema,
  missionReviewRecordSchema,
  missionVerifyInputSchema,
  planSubmitInputSchema,
  planSubmitResultSchema,
  squadListResultSchema,
  workerDispatchInputSchema,
  workerRunViewSchema,
  workerStatusInputSchema,
} from "../src/index.ts";

test("the Commander MCP surface exposes exactly the Mission-scoped delivery tools", () => {
  assert.deepEqual([...COMMANDER_TOOL_NAMES], [
    "squad_list",
    "plan_submit",
    "worker_dispatch",
    "worker_status",
    "worker_cancel",
    "worker_message",
    "artifact_inspect",
    "mission_verify",
    "mission_integrate",
    "mission_complete",
  ]);
});

test("worker_dispatch validates a Task objective, criteria, write scope, and optional retry target", () => {
  const dispatch = workerDispatchInputSchema.parse({
    objective: "Implement the delegated change",
    acceptanceCriteria: ["src.ts compiles"],
    writeScope: ["src.ts"],
    agentId: "code-reviewer",
    timeoutMs: 1_000,
  });
  assert.deepEqual(dispatch.acceptanceCriteria, ["src.ts compiles"]);
  assert.deepEqual(dispatch.writeScope, ["src.ts"]);
  assert.equal(dispatch.taskId, undefined);

  // A retry/reroute names the same Task and may switch Harness.
  const retry = workerDispatchInputSchema.parse({
    taskId: "task-1",
    objective: "Implement the delegated change",
    agentId: "coder",
    harnessId: "opencode",
  });
  assert.equal(retry.taskId, "task-1");
  assert.equal(retry.harnessId, "opencode");
  assert.deepEqual(retry.acceptanceCriteria, []);
  assert.deepEqual(retry.writeScope, []);

  assert.equal(workerDispatchInputSchema.safeParse({ objective: "   " }).success, false);
  // A dispatch must always name the subordinate Agent: the Leader is never a
  // silent default.
  assert.equal(
    workerDispatchInputSchema.safeParse({ objective: "Work" }).success,
    false,
  );
  assert.equal(
    workerDispatchInputSchema.safeParse({
      objective: "Work",
      agentId: "coder",
      harnessId: "aider",
    }).success,
    false,
  );
  assert.equal(
    workerDispatchInputSchema.safeParse({
      objective: "Work",
      agentId: "coder",
      timeoutMs: 0,
    }).success,
    false,
  );

  // Dependencies are Task ids of the same Mission.
  const dependent = workerDispatchInputSchema.parse({
    objective: "Ship the follow-up",
    agentId: "coder",
    dependsOn: ["task-0"],
  });
  assert.deepEqual(dependent.dependsOn, ["task-0"]);
});

test("worker_status, worker_cancel, and artifact_inspect validate Mission-scoped identifiers", () => {
  assert.equal(workerStatusInputSchema.safeParse({ workerRunId: "run-1" }).success, true);
  assert.equal(workerStatusInputSchema.safeParse({ workerRunId: "" }).success, false);
  assert.equal(
    artifactInspectInputSchema.safeParse({ changeSetId: "change-1" }).success,
    true,
  );
  assert.equal(
    artifactInspectInputSchema.safeParse({ workerRunId: "run-1" }).success,
    true,
  );
  assert.equal(
    artifactInspectInputSchema.safeParse({ taskId: "task-1" }).success,
    true,
  );
  // The boundary itself rejects an inspection that names nothing to inspect.
  assert.equal(artifactInspectInputSchema.safeParse({}).success, false);
});

test("Commander result contracts accept the persisted Worker Run, ChangeSet, and Friction shapes", () => {
  const now = new Date().toISOString();
  const changeSet = changeSetRecordSchema.parse({
    id: "change-1",
    missionId: "mission-1",
    taskId: "task-1",
    workerRunId: "run-1",
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    branch: "kuro/mission-1/solo-engineer-1",
    changedFiles: ["src.ts"],
    diffStat: { filesChanged: 1, insertions: 2, deletions: 1 },
    patch: "diff --git a/src.ts b/src.ts",
    createdAt: now,
  });
  assert.equal(changeSet.diffStat.filesChanged, 1);

  const friction = frictionRecordSchema.parse({
    id: "friction-1",
    missionId: "mission-1",
    workerRunId: "run-1",
    kind: "worker_timed_out",
    message: "Worker Run timed out after 150ms",
    createdAt: now,
  });
  assert.equal(friction.kind, "worker_timed_out");

  const view = workerRunViewSchema.parse({
    workerRunId: "run-1",
    missionId: "mission-1",
    taskId: "task-1",
    attempt: 2,
    agentId: "code-reviewer",
    harnessId: "codex",
    state: "completed",
    taskState: "completed",
    permissionMode: "workspace-write",
    startedAt: now,
    finishedAt: now,
    failureReason: null,
    contextSnapshotId: "snapshot-1",
    worktreePath: "/tmp/worktrees/mission-1/code-reviewer-2",
    branch: changeSet.branch,
    changeSetId: changeSet.id,
    summary: null,
  });
  assert.equal(view.attempt, 2);

  const squad = squadListResultSchema.parse({
    missionId: "mission-1",
    missionObjective: "Delegate the work",
    missionState: "executing",
    projectId: "project-1",
    squadId: "starter-squad",
    squadName: "Starter Squad",
    leaderAgentId: "solo-engineer",
    members: [
      {
        agentId: "solo-engineer",
        name: "Solo Engineer",
        role: "Leads",
        harnessId: "claude",
        permissionMode: "workspace-write",
        isLeader: true,
      },
    ],
  });
  assert.equal(squad.members[0]?.isLeader, true);

  const detail = missionDetailSchema.parse({
    mission: {
      id: "mission-1",
      projectId: "project-1",
      objective: "Delegate the work",
      state: "completed",
      mode: "squad",
      squadId: "starter-squad",
      leaderAgentId: "solo-engineer",
      createdAt: now,
      updatedAt: now,
      completedAt: now,
      failureReason: null,
    },
    tasks: [],
    workerRuns: [],
    changeSets: [changeSet],
    friction: [friction],
    events: [],
  });
  assert.equal(detail.changeSets.length, 1);
  assert.equal(detail.friction.length, 1);
});

test("plan_submit validates a multi-Agent dispatch plan with write scopes and cost tiers", () => {
  const plan = planSubmitInputSchema.parse({
    summary: "Split the delivery between two specialists",
    dispatches: [
      {
        agentId: "coder",
        objective: "Implement the endpoint",
        writeScope: ["src/api.ts"],
        estimatedCostTier: "medium",
      },
      {
        agentId: "code-reviewer",
        objective: "Audit the change",
        estimatedCostTier: "low",
      },
    ],
  });
  assert.equal(plan.dispatches.length, 2);
  assert.deepEqual(plan.dispatches[0]?.writeScope, ["src/api.ts"]);
  assert.equal(plan.dispatches[0]?.estimatedCostTier, "medium");
  assert.deepEqual(plan.dispatches[1]?.writeScope, []);
  assert.equal(plan.dispatches[1]?.estimatedCostTier, "low");

  // A plan must propose at least one dispatch and a non-blank summary.
  assert.equal(planSubmitInputSchema.safeParse({ summary: "x", dispatches: [] }).success, false);
  assert.equal(planSubmitInputSchema.safeParse({ summary: " ", dispatches: [] }).success, false);
  assert.equal(
    planSubmitInputSchema.safeParse({
      summary: "Bad tier",
      dispatches: [{ agentId: "coder", objective: "Do it", estimatedCostTier: "free" }],
    }).success,
    false,
  );
});

test("mission_verify and mission_integrate validate their control-plane inputs", () => {
  const review = missionVerifyInputSchema.parse({
    verdict: "rejected",
    summary: "The endpoint is unauthenticated",
    findings: ["Add an auth guard", "Cover the guard with a test"],
    changeSetId: "change-1",
    reviewerWorkerRunId: "run-reviewer",
  });
  assert.equal(review.integrated, false);
  assert.equal(review.findings.length, 2);

  const integrated = missionVerifyInputSchema.parse({
    verdict: "approved",
    summary: "Integrated delivery looks correct",
    integrated: true,
  });
  assert.equal(integrated.integrated, true);

  assert.equal(
    missionVerifyInputSchema.safeParse({ verdict: "maybe", summary: "x" }).success,
    false,
  );
  // One audit target only: a ChangeSet or the integrated delivery.
  assert.equal(
    missionVerifyInputSchema.safeParse({
      verdict: "approved",
      summary: "x",
      changeSetId: "change-1",
      integrated: true,
    }).success,
    false,
  );

  assert.equal(missionIntegrateInputSchema.safeParse({}).success, true);
  assert.equal(missionIntegrateInputSchema.safeParse({ note: " " }).success, false);
  assert.equal(missionCompleteInputSchema.safeParse({}).success, true);
  assert.equal(missionCompleteInputSchema.safeParse({ summary: "Done" }).success, true);
});

test("plan, review, integration, and acceptance contracts round-trip through Zod", () => {
  const now = new Date().toISOString();
  const plan = missionPlanRecordSchema.parse({
    id: "plan-1",
    missionId: "mission-1",
    revision: 1,
    summary: "Dispatch two Agents",
    dispatches: [
      { agentId: "coder", objective: "Implement", estimatedCostTier: "medium" },
    ],
    state: "pending",
    decisionNote: null,
    createdAt: now,
    decidedAt: null,
  });
  assert.equal(plan.dispatches[0]?.writeScope.length, 0);
  assert.equal(plan.state, "pending");

  const result = planSubmitResultSchema.parse({
    missionId: "mission-1",
    missionState: "awaiting_approval",
    decision: "pending",
    plan,
    note: null,
  });
  assert.equal(result.decision, "pending");

  const review = missionReviewRecordSchema.parse({
    id: "review-1",
    missionId: "mission-1",
    changeSetId: null,
    integrated: true,
    verdict: "approved",
    summary: "Looks good",
    findings: [],
    reviewerWorkerRunId: "run-1",
    reworkTaskId: null,
    createdAt: now,
  });
  assert.equal(review.integrated, true);
});
