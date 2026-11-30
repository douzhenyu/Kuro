import assert from "node:assert/strict";
import test from "node:test";
import {
  COMMANDER_TOOL_NAMES,
  artifactInspectInputSchema,
  changeSetRecordSchema,
  frictionRecordSchema,
  missionDetailSchema,
  squadListResultSchema,
  workerDispatchInputSchema,
  workerRunViewSchema,
  workerStatusInputSchema,
} from "../src/index.ts";

test("the Commander MCP surface exposes exactly the five Mission-scoped tools", () => {
  assert.deepEqual([...COMMANDER_TOOL_NAMES], [
    "squad_list",
    "worker_dispatch",
    "worker_status",
    "worker_cancel",
    "artifact_inspect",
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
    harnessId: "opencode",
  });
  assert.equal(retry.taskId, "task-1");
  assert.equal(retry.harnessId, "opencode");
  assert.deepEqual(retry.acceptanceCriteria, []);
  assert.deepEqual(retry.writeScope, []);

  assert.equal(workerDispatchInputSchema.safeParse({ objective: "   " }).success, false);
  assert.equal(
    workerDispatchInputSchema.safeParse({
      objective: "Work",
      harnessId: "aider",
    }).success,
    false,
  );
  assert.equal(
    workerDispatchInputSchema.safeParse({ objective: "Work", timeoutMs: 0 }).success,
    false,
  );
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
  // The schema permits an empty object; the tool rejects it with a clear error.
  assert.equal(artifactInspectInputSchema.safeParse({}).success, true);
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
