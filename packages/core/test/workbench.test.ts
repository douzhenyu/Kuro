import assert from "node:assert/strict";
import test from "node:test";
import type {
  ContextSnapshotRecord,
  MissionEvent,
  MissionEventType,
} from "../src/index.ts";
import {
  detectProjectFileOverlaps,
  missionIntegrationDiffSchema,
  missionTokenUsageSchema,
  openExternalInputSchema,
  summarizeMissionTokenUsage,
  workerRunControlInputSchema,
  workerRunControlResultSchema,
  latestChangeSetPerTask,
  workerRunDiffSchema,
} from "../src/index.ts";

let sequence = 0;

function event(
  type: MissionEventType,
  payload: Record<string, unknown> = {},
): MissionEvent {
  sequence += 1;
  return {
    id: sequence,
    missionId: "mission-one",
    sequence,
    type,
    payload,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function snapshot(
  id: string,
  overrides: Partial<ContextSnapshotRecord> = {},
): ContextSnapshotRecord {
  return {
    id,
    missionId: "mission-one",
    scope: "worker_run",
    turnId: null,
    workerRunId: "run-one",
    agentId: "coder",
    homeCommit: "a".repeat(40),
    includedRuleIds: [],
    excludedRuleIds: [],
    skillVersions: {},
    tokenEstimate: 100,
    contentHash: "b".repeat(64),
    staticPrefixHash: "c".repeat(64),
    prompt: "compiled prompt",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("token usage folds Leader turns, Worker Runs, and Context Snapshots separately", () => {
  const usage = summarizeMissionTokenUsage({
    missionId: "mission-one",
    events: [
      event("harness.token_usage", { leaderSession: true, inputTokens: 10, outputTokens: 5 }),
      event("harness.token_usage", { workerRunId: "run-one", inputTokens: 7, outputTokens: 3 }),
      event("harness.token_usage", { workerRunId: "run-one", inputTokens: 2, outputTokens: 1 }),
      event("harness.token_usage", { workerRunId: "run-two", inputTokens: 4, outputTokens: 2 }),
      // Malformed or empty usage never inflates the total.
      event("harness.token_usage", { workerRunId: "run-two", inputTokens: -5 }),
      event("harness.output", { text: "not usage" }),
    ],
    snapshots: [
      snapshot("snapshot-leader", {
        scope: "leader_turn",
        turnId: "turn-one",
        workerRunId: null,
        tokenEstimate: 400,
      }),
      snapshot("snapshot-worker", { tokenEstimate: 250 }),
    ],
  });

  assert.deepEqual(usage.leader, { inputTokens: 10, outputTokens: 5 });
  assert.deepEqual(usage.workerRuns, [
    { workerRunId: "run-one", inputTokens: 9, outputTokens: 4 },
    { workerRunId: "run-two", inputTokens: 4, outputTokens: 2 },
  ]);
  assert.deepEqual(usage.total, { inputTokens: 23, outputTokens: 11 });
  assert.equal(usage.contextTokens, 650);
  assert.deepEqual(
    usage.contexts.map((context) => context.scope),
    ["leader_turn", "worker_run"],
  );
  assert.equal(missionTokenUsageSchema.safeParse(usage).success, true);
});

test("token usage of a Mission with no recorded usage is still a valid zero row", () => {
  const usage = summarizeMissionTokenUsage({
    missionId: "mission-one",
    events: [],
    snapshots: [],
  });
  assert.deepEqual(usage.total, { inputTokens: 0, outputTokens: 0 });
  assert.deepEqual(usage.leader, { inputTokens: 0, outputTokens: 0 });
  assert.deepEqual(usage.workerRuns, []);
  assert.equal(usage.contextTokens, 0);
  assert.equal(missionTokenUsageSchema.safeParse(usage).success, true);
});

test("file overlap detection only reports paths claimed by two or more Missions", () => {
  const overlaps = detectProjectFileOverlaps([
    { missionId: "mission-b", files: ["src/app.ts", "src/app.ts", "README.md"] },
    { missionId: "mission-a", files: ["src/app.ts", "src/other.ts"] },
    { missionId: "mission-c", files: ["src/other.ts"] },
  ]);

  assert.deepEqual(overlaps, [
    { path: "src/app.ts", missionIds: ["mission-a", "mission-b"] },
    { path: "src/other.ts", missionIds: ["mission-a", "mission-c"] },
  ]);
  // A single Mission claiming a file twice (ChangeSet + write scope) is never
  // an overlap.
  assert.deepEqual(
    detectProjectFileOverlaps([
      { missionId: "mission-a", files: ["src/app.ts"] },
      { missionId: "mission-a", files: ["src/app.ts"] },
    ]),
    [],
  );
});

test("the Worker Run control contract only accepts pause/cancel with an optional reason", () => {
  assert.deepEqual(workerRunControlInputSchema.parse({ action: "pause" }), {
    action: "pause",
  });
  assert.equal(
    workerRunControlInputSchema.safeParse({ action: "resume" }).success,
    false,
  );
  assert.equal(
    workerRunControlInputSchema.safeParse({ action: "cancel", reason: "" })
      .success,
    false,
  );

  const result = {
    action: "pause",
    workerRun: {
      workerRunId: "run-one",
      missionId: "mission-one",
      taskId: "task-one",
      attempt: 1,
      agentId: "coder",
      harnessId: "claude",
      state: "cancelled",
      taskState: "running",
      permissionMode: "workspace-write",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
      failureReason: null,
      contextSnapshotId: null,
      worktreePath: "/tmp/worktree",
      branch: "kuro/work",
      changeSetId: null,
      summary: null,
    },
    applied: true,
    checkpointCommit: "d".repeat(40),
    graceful: true,
  } as const;
  assert.equal(workerRunControlResultSchema.safeParse(result).success, true);
  assert.equal(
    workerRunControlResultSchema.safeParse({ ...result, action: "resume" })
      .success,
    false,
  );
});

test("the Worker Run diff contract identifies its source and untracked files", () => {
  const model = {
    missionId: "mission-one",
    workerRunId: "run-one",
    source: "worktree" as const,
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    changedFiles: ["src.ts"],
    untrackedFiles: ["notes.md"],
    patch: "diff --git a/src.ts b/src.ts",
  };
  assert.equal(workerRunDiffSchema.safeParse(model).success, true);
  assert.equal(
    workerRunDiffSchema.safeParse({ ...model, source: "guess" }).success,
    false,
  );

  const changeSet = (
    id: string,
    taskId: string,
  ) => ({
    id,
    missionId: "mission-one",
    taskId,
    workerRunId: `run-${id}`,
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    branch: "kuro/branch",
    changedFiles: ["src.ts"],
    diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
    patch: "diff",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  // Only each Task's CURRENT delivery is returned, ordered by the position of
  // that latest delivery (integration order).
  assert.deepEqual(
    latestChangeSetPerTask([
      changeSet("old", "task-a"),
      changeSet("current-b", "task-b"),
      changeSet("current-a", "task-a"),
    ]).map((entry) => entry.id),
    ["current-b", "current-a"],
  );
});

test("the integration diff and external-open contracts are validated", () => {
  assert.equal(
    missionIntegrationDiffSchema.safeParse({
      missionId: "mission-one",
      integrationBranch: "kuro/mission-one/integration",
      baseCommit: "a".repeat(40),
      headCommit: "b".repeat(40),
      changedFiles: ["src/app.ts"],
      patch: "diff --git a/src/app.ts b/src/app.ts",
    }).success,
    true,
  );
  assert.equal(
    missionIntegrationDiffSchema.safeParse({ missionId: "mission-one" }).success,
    false,
  );
  assert.deepEqual(openExternalInputSchema.parse({ target: "terminal" }), {
    target: "terminal",
  });
  assert.equal(
    openExternalInputSchema.safeParse({ target: "finder" }).success,
    false,
  );
});
