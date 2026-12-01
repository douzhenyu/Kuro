import assert from "node:assert/strict";
import test from "node:test";
import type {
  AgentDefinition,
  HarnessDescriptor,
  MissionDetail,
  MissionEvent,
  MissionPlanRecord,
  PermissionRequestRecord,
  WorkerRunRecord,
} from "@kuro/core";
import {
  buildMissionStream,
  mergeMissionEvents,
  pendingPermissionRequests,
  squadRoster,
} from "../src/workbench/missionStream";
import { createSseDecoder } from "../src/lib/api";
import { pendingPlan } from "../src/workbench/types";

let sequence = 0;

function event(
  type: MissionEvent["type"],
  payload: Record<string, unknown> = {},
): MissionEvent {
  sequence += 1;
  return {
    id: sequence,
    missionId: "mission-one",
    sequence,
    payload,
    createdAt: "2026-01-01T00:00:00.000Z",
    type,
  };
}

function workerRun(overrides: Partial<WorkerRunRecord> = {}): WorkerRunRecord {
  return {
    id: "run-one",
    missionId: "mission-one",
    taskId: "task-one",
    attempt: 1,
    agentId: "coder",
    harnessId: "codex",
    state: "running",
    contextSnapshotId: null,
    worktreePath: "/tmp/worktree",
    branch: "kuro/run-one",
    permissionMode: "workspace-write",
    summary: null,
    nativeSessionId: null,
    baseCommit: null,
    preservedWorktree: false,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: null,
    failureReason: null,
    ...overrides,
  };
}

function plan(overrides: Partial<MissionPlanRecord> = {}): MissionPlanRecord {
  return {
    id: "plan-one",
    missionId: "mission-one",
    revision: 1,
    summary: "Split the change",
    dispatches: [
      {
        agentId: "coder",
        objective: "Write src.ts",
        writeScope: ["src.ts"],
        estimatedCostTier: "low",
      },
    ],
    state: "pending",
    decisionNote: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    decidedAt: null,
    ...overrides,
  };
}

function permission(
  overrides: Partial<PermissionRequestRecord> = {},
): PermissionRequestRecord {
  return {
    id: "request-one",
    missionId: "mission-one",
    workerRunId: "run-one",
    taskId: "task-one",
    agentId: "coder",
    permissionMode: "workspace-write",
    kind: "command",
    action: "rm -rf /tmp/outside",
    reason: "Needs to clean a host directory",
    state: "pending",
    decisionNote: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    decidedAt: null,
    ...overrides,
  };
}

function detail(overrides: Partial<MissionDetail> = {}): MissionDetail {
  return {
    mission: {
      id: "mission-one",
      projectId: "project-one",
      objective: "Ship the change",
      state: "executing",
      mode: "squad",
      squadId: "squad-one",
      leaderAgentId: "leader",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      completedAt: null,
      failureReason: null,
    },
    tasks: [
      {
        id: "task-one",
        missionId: "mission-one",
        objective: "Write src.ts",
        acceptanceCriteria: [],
        writeScope: ["src.ts"],
        dependsOn: [],
        state: "running",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    workerRuns: [workerRun()],
    changeSets: [],
    friction: [],
    events: [],
    plans: [],
    reviews: [],
    integration: null,
    acceptance: null,
    humanInterventions: [],
    permissionRequests: [],
    ...overrides,
  };
}

const AGENTS: AgentDefinition[] = [
  {
    id: "coder",
    name: "Coder",
    role: "Writes code",
    harness: "codex",
    skills: [],
    permissionMode: "workspace-write",
    locked: false,
    args: [],
    worktreePreference: "auto",
    instructions: "Write code.",
    revision: "a".repeat(64),
  },
];

const HARNESSES: HarnessDescriptor[] = [
  {
    id: "codex",
    name: "Codex",
    command: "codex",
    installed: true,
    version: "1.0.0",
    binaryPath: null,
    protocol: "CLI",
    capabilities: {
      streaming: true,
      sessionResume: false,
      liveInterjection: false,
      gracefulCancel: true,
      structuredEvents: true,
      tokenUsage: true,
      permissionControl: true,
      mcpTools: false,
    },
  },
];

test("the SSE decoder reassembles split frames, multi-line data, and comments", () => {
  const decoder = createSseDecoder();
  assert.deepEqual(decoder.push(": keep-alive\n\n"), []);
  assert.deepEqual(decoder.push('id: 7\nevent: mission-event\ndata: {"a":'), []);
  const frames = decoder.push('1}\n\nid: 8\nevent: mission-event\ndata: line1\ndata: line2\n\n');
  assert.deepEqual(frames, [
    { id: "7", event: "mission-event", data: '{"a":1}' },
    { id: "8", event: "mission-event", data: "line1\nline2" },
  ]);
  // A CRLF pair split across two reads is normalized, never two line breaks.
  assert.deepEqual(decoder.push("id: 9\r"), []);
  assert.deepEqual(decoder.push("\nevent: mission-event\r\ndata: x\r\n\r\n"), [
    { id: "9", event: "mission-event", data: "x" },
  ]);
});

test("live events merge with persisted detail events, ordered and de-duplicated", () => {
  const persisted = event("mission.created");
  const merged = mergeMissionEvents(detail({ events: [persisted] }), [
    persisted,
    event("mission.state_changed", { from: "created", to: "executing" }),
  ]);
  assert.deepEqual(
    merged.map((entry) => entry.type),
    ["mission.created", "mission.state_changed"],
  );
});

test("Leader output stays in the main stream while Worker output folds into one Squad card", () => {
  const events = [
    event("harness.output", { leaderSession: true, turnId: "turn-one", text: "Planning the change. " }),
    event("harness.tool", { leaderSession: true, turnId: "turn-one", tool: "read", label: "CONTEXT.md", status: "done" }),
    event("harness.output", { leaderSession: true, turnId: "turn-one", text: "Dispatching the coder." }),
    event("worker_run.started", { workerRunId: "run-one", taskId: "task-one" }),
    event("harness.output", { workerRunId: "run-one", text: "Writing src.ts with a lot of noisy detail" }),
    event("harness.tool", { workerRunId: "run-one", tool: "edit", label: "src.ts", status: "running" }),
    event("harness.output", { leaderSession: true, turnId: "turn-one", text: " Waiting for the coder." }),
  ];
  const stream = buildMissionStream(detail({ events }), []);

  const leader = stream.find((entry) => entry.kind === "leader");
  assert.ok(leader && leader.kind === "leader");
  assert.equal(leader.text, "Planning the change. Dispatching the coder. Waiting for the coder.");
  assert.deepEqual(leader.tools, [{ tool: "read", label: "CONTEXT.md", status: "done" }]);

  const squads = stream.filter((entry) => entry.kind === "squad");
  assert.equal(squads.length, 1, "parallel worker output yields exactly one Squad card");
  assert.deepEqual(squads[0]?.kind === "squad" ? squads[0].workerRunIds : [], ["run-one"]);
  assert.equal(
    stream.some((entry) => entry.kind !== "squad" && entry.kind !== "leader"),
    false,
    "worker output never becomes a main-stream entry",
  );
});

test("a submitted Dispatch Plan and an independent Permission Gate render as inline cards", () => {
  const planRecord = plan();
  const request = permission();
  const events = [
    event("mission.plan_submitted", { planId: planRecord.id, revision: 1 }),
    event("permission.requested", {
      requestId: request.id,
      workerRunId: "run-one",
      kind: "command",
    }),
  ];
  const stream = buildMissionStream(
    detail({ events, plans: [planRecord], permissionRequests: [request] }),
    [],
  );
  const plans = stream.filter((entry) => entry.kind === "plan");
  assert.equal(plans.length, 1);
  assert.equal(pendingPlan(detail({ plans: [planRecord] }))?.id, planRecord.id);
  const permissions = stream.filter((entry) => entry.kind === "permission");
  assert.equal(permissions.length, 1);
  assert.deepEqual(
    pendingPermissionRequests(detail({ permissionRequests: [request] })).map(
      (entry) => entry.id,
    ),
    [request.id],
  );

  // A decided request is no longer pending, so the composer hint clears.
  assert.deepEqual(
    pendingPermissionRequests(
      detail({ permissionRequests: [permission({ state: "allowed" })] }),
    ),
    [],
  );
});

test("the Squad roster joins Agent, Task, latest activity, and ChangeSet", () => {
  const changeSet = {
    id: "changeset-one",
    missionId: "mission-one",
    taskId: "task-one",
    workerRunId: "run-one",
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    branch: "kuro/run-one",
    changedFiles: ["src.ts"],
    diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
    patch: "diff --git a/src.ts b/src.ts",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const detailValue = detail({
    changeSets: [changeSet],
    events: [event("harness.output", { workerRunId: "run-one", text: "applying   the change\nnow" })],
  });
  const [run] = squadRoster(detailValue, AGENTS, HARNESSES, []);
  assert.ok(run);
  assert.equal(run.agentName, "Coder");
  assert.equal(run.harnessName, "Codex");
  assert.equal(run.task?.objective, "Write src.ts");
  assert.equal(run.lastActivity, "applying the change now");
  assert.equal(run.changeSet?.id, "changeset-one");
});
