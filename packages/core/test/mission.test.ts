import assert from "node:assert/strict";
import test from "node:test";
import {
  agentFrontmatterSchema,
  agentInputSchema,
  assertMissionTransition,
  canTransitionMission,
  isInflightMissionState,
  isSoloSquad,
  isTerminalMissionEventType,
  missionDetailSchema,
  projectFrontmatterSchema,
  registerProjectInputSchema,
  squadFrontmatterSchema,
  squadInputSchema,
} from "../src/index.ts";

test("the Mission state machine only allows the authoritative lifecycle transitions", () => {
  assert.equal(canTransitionMission("created", "planning"), true);
  assert.equal(canTransitionMission("planning", "executing"), true);
  assert.equal(canTransitionMission("executing", "completed"), true);
  assert.equal(canTransitionMission("executing", "failed"), true);
  assert.equal(canTransitionMission("executing", "interrupted"), true);
  assert.equal(canTransitionMission("created", "interrupted"), true);

  assert.equal(canTransitionMission("created", "executing"), false);
  assert.equal(canTransitionMission("planning", "completed"), false);
  assert.equal(canTransitionMission("completed", "executing"), false);
  assert.equal(canTransitionMission("failed", "planning"), false);
  assert.equal(canTransitionMission("interrupted", "completed"), false);

  assert.throws(
    () => assertMissionTransition("created", "completed"),
    /Illegal Mission transition: created -> completed/,
  );
  assert.doesNotThrow(() =>
    assertMissionTransition("executing", "completed"),
  );
});

test("the plan approval, review, and acceptance lifecycle is enforced by the state machine", () => {
  // A proposed multi-Agent plan waits for the human.
  assert.equal(canTransitionMission("planning", "awaiting_approval"), true);
  // Approve starts execution; reject or edit returns to planning.
  assert.equal(canTransitionMission("awaiting_approval", "executing"), true);
  assert.equal(canTransitionMission("awaiting_approval", "planning"), true);
  assert.equal(canTransitionMission("awaiting_approval", "completed"), false);
  // A Leader Session is already `executing` when it proposes a plan.
  assert.equal(canTransitionMission("executing", "awaiting_approval"), true);

  // The bounded Reviewer rework loop is verifying <-> executing.
  assert.equal(canTransitionMission("executing", "verifying"), true);
  assert.equal(canTransitionMission("verifying", "executing"), true);
  assert.equal(canTransitionMission("verifying", "awaiting_acceptance"), true);
  assert.equal(canTransitionMission("verifying", "completed"), false);

  // Only the human acceptance boundary may complete an integrated delivery.
  assert.equal(canTransitionMission("awaiting_acceptance", "completed"), true);
  assert.equal(canTransitionMission("awaiting_acceptance", "executing"), true);
  assert.equal(canTransitionMission("awaiting_acceptance", "planning"), false);
  assert.equal(canTransitionMission("completed", "awaiting_acceptance"), false);

  // Waiting states are durable, not in-flight: a restart during approval or
  // acceptance must not silently interrupt the human's decision.
  assert.equal(isInflightMissionState("awaiting_approval"), false);
  assert.equal(isInflightMissionState("verifying"), false);
  assert.equal(isInflightMissionState("awaiting_acceptance"), false);
});

test("Home Repo Agent, Squad, Project, and Habit frontmatter validate with defaults", () => {
  const agent = agentFrontmatterSchema.parse({
    id: "solo-engineer",
    name: "Solo Engineer",
    role: "Implements",
    harness: "claude",
  });
  assert.deepEqual(agent.skills, []);
  assert.equal(agent.locked, false);
  assert.equal(agent.model, undefined);
  assert.deepEqual(agent.args, []);
  assert.equal(agent.worktreePreference, "auto");

  const squad = squadFrontmatterSchema.parse({
    id: "starter-squad",
    name: "Starter Squad",
    leader: "solo-engineer",
    members: ["code-reviewer"],
  });
  assert.equal(squad.description, "");
  assert.equal(isSoloSquad(squad), false);
  assert.equal(
    isSoloSquad(
      squadFrontmatterSchema.parse({
        id: "solo",
        name: "Solo",
        leader: "solo-engineer",
      }),
    ),
    true,
  );
  assert.throws(() =>
    squadFrontmatterSchema.parse({
      id: "bad",
      name: "Bad",
      leader: "solo-engineer",
      members: ["solo-engineer"],
    }),
  );

  const project = projectFrontmatterSchema.parse({
    id: "project-1",
    name: "Demo",
    path: "/tmp/demo",
    squad: "squad-1",
    leader: "solo-engineer",
    registeredAt: new Date().toISOString(),
  });
  assert.equal(project.mode, "solo");

  // A Solo Agent is unified as a zero-member Squad (ADR-0006).
  const solo = squadFrontmatterSchema.parse({
    id: "squad-1",
    name: "Demo Solo",
    leader: "solo-engineer",
    members: [],
  });
  assert.equal(isSoloSquad(solo), true);
});

test("Agent and Squad inputs apply defaults, deduplicate members, and reject a Leader member", () => {
  const agent = agentInputSchema.parse({
    name: "Review Agent",
    role: "Reviews diffs",
    harness: "codex",
    instructions: "Review the diff.",
    skills: ["review", "review", "tdd"],
  });
  assert.deepEqual(agent.skills, ["review", "tdd"]);
  assert.equal(agent.permissionMode, "read-only");
  assert.equal(agent.worktreePreference, "auto");
  assert.deepEqual(agent.args, []);
  assert.equal(agent.locked, false);

  const squad = squadInputSchema.parse({
    name: "Review Squad",
    leader: "review-agent",
    members: ["coder", "coder"],
  });
  assert.deepEqual(squad.members, ["coder"]);
  assert.equal(squad.description, "");

  assert.equal(
    squadInputSchema.safeParse({
      name: "Bad Squad",
      leader: "review-agent",
      members: ["review-agent"],
    }).success,
    false,
  );
});

test("HTTP input schemas reject malformed Project and Mission requests", () => {
  assert.equal(
    registerProjectInputSchema.safeParse({ name: "Demo", path: "/tmp/demo" })
      .success,
    true,
  );
  const invalidProject = registerProjectInputSchema.safeParse({
    name: "",
    path: "",
  });
  assert.equal(invalidProject.success, false);
  if (!invalidProject.success) {
    assert.deepEqual(
      invalidProject.error.issues.map((issue) => issue.path[0]),
      ["name", "path"],
    );
  }
  assert.equal(
    registerProjectInputSchema.safeParse({
      name: "Demo",
      path: "/tmp/demo",
      extra: true,
    }).success,
    true,
    "unknown transport keys are ignored, not persisted",
  );
});

test("Mission detail schemas accept the persisted record shape", () => {
  const now = new Date().toISOString();
  const parsed = missionDetailSchema.parse({
    mission: {
      id: "mission-1",
      projectId: "project-1",
      objective: "Do the thing",
      state: "completed",
      mode: "solo",
      squadId: "squad-1",
      leaderAgentId: "solo-engineer",
      createdAt: now,
      updatedAt: now,
      completedAt: now,
      failureReason: null,
    },
    tasks: [
      {
        id: "task-1",
        missionId: "mission-1",
        objective: "Do the thing",
        state: "completed",
        createdAt: now,
        updatedAt: now,
      },
    ],
    workerRuns: [
      {
        id: "run-1",
        missionId: "mission-1",
        taskId: "task-1",
        agentId: "solo-engineer",
        harnessId: "claude",
        state: "completed",
        startedAt: now,
        finishedAt: now,
        failureReason: null,
      },
    ],
    events: [
      {
        id: 1,
        missionId: "mission-1",
        sequence: 1,
        type: "mission.created",
        payload: { objective: "Do the thing" },
        createdAt: now,
      },
    ],
  });
  assert.equal(parsed.mission.state, "completed");
  assert.equal(parsed.events[0]?.sequence, 1);
});

test("terminal Mission events mirror the terminal Mission states", () => {
  for (const type of [
    "mission.completed",
    "mission.failed",
    "mission.interrupted",
  ] as const) {
    assert.equal(isTerminalMissionEventType(type), true, `${type} is terminal`);
  }

  for (const type of [
    "mission.created",
    "mission.state_changed",
    "task.created",
    "task.state_changed",
    "worker_run.started",
    "worker_run.completed",
    "worker_run.failed",
    "harness.output",
    "harness.tool",
    "harness.token_usage",
  ] as const) {
    assert.equal(
      isTerminalMissionEventType(type),
      false,
      `${type} must not close an SSE stream`,
    );
  }
});
