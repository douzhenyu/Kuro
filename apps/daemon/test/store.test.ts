import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { canonicalPath } from "../src/paths.ts";
import { RuntimeStore } from "../src/store.ts";

function createStore(): RuntimeStore {
  return new RuntimeStore({ path: ":memory:" });
}

function createMission(store: RuntimeStore): string {
  const mission = store.createMission({
    id: "mission-1",
    projectId: "project-1",
    objective: "Persist terminal state atomically",
    mode: "solo",
    squadId: "squad-1",
    leaderAgentId: "solo-engineer",
  });
  return mission.id;
}

test("withTransaction commits the state update and its event together", () => {
  const store = createStore();
  try {
    const missionId = createMission(store);

    const committed = store.withTransaction(() => {
      store.updateMissionState(missionId, "planning");
      return store.appendEvent({
        missionId,
        type: "mission.state_changed",
        payload: { from: "created", to: "planning" },
      });
    });

    assert.equal(store.getMission(missionId)?.state, "planning");
    assert.deepEqual(
      store.listEvents(missionId).map((event) => event.id),
      [committed.id],
    );
  } finally {
    store.close();
  }
});

test("withTransaction rolls back the state update and the event when the work throws", () => {
  const store = createStore();
  try {
    const missionId = createMission(store);
    store.updateMissionState(missionId, "planning");
    const eventsBefore = store.listEvents(missionId);

    assert.throws(
      () =>
        store.withTransaction(() => {
          store.updateMissionState(missionId, "executing");
          store.appendEvent({
            missionId,
            type: "mission.state_changed",
            payload: { from: "planning", to: "executing" },
          });
          throw new Error("simulated crash mid-transaction");
        }),
      /simulated crash mid-transaction/,
    );

    assert.equal(
      store.getMission(missionId)?.state,
      "planning",
      "a rolled-back state update must not be visible",
    );
    assert.deepEqual(
      store.listEvents(missionId),
      eventsBefore,
      "a rolled-back event must not be visible",
    );
  } finally {
    store.close();
  }
});

test("a nested withTransaction joins the outer transaction instead of failing", () => {
  const store = createStore();
  try {
    const missionId = createMission(store);

    assert.throws(
      () =>
        store.withTransaction(() => {
          store.withTransaction(() => {
            store.updateMissionState(missionId, "planning");
          });
          throw new Error("outer failure");
        }),
      /outer failure/,
    );

    assert.equal(store.getMission(missionId)?.state, "created");
  } finally {
    store.close();
  }
});

test("closing the runtime store keeps its lock sidecar inode stable and never deletes a user's .lock.db file", () => {
  const root = mkdtempSync(path.join(tmpdir(), "kuro-store-lock-sidecar-"));
  try {
    const dbPath = path.join(root, "state.db");
    // A user database literally named `state.db.lock.db` must never be swept by
    // Daemon ownership bookkeeping.
    const userDatabase = path.join(root, "state.db.lock.db");
    writeFileSync(userDatabase, "user database, do not touch", "utf8");

    const lockPath = `${path.join(canonicalPath(root), "state.db")}.kuro-lock`;
    assert.equal(existsSync(lockPath), false, "the sidecar is created on demand");

    const store = new RuntimeStore({ path: dbPath });
    const inode = statSync(lockPath).ino;
    store.close();

    assert.equal(
      existsSync(lockPath),
      true,
      "releasing ownership must never unlink the lock inode",
    );
    assert.equal(
      statSync(lockPath).ino,
      inode,
      "the next owner must contend for the same inode, not a fresh one",
    );
    assert.equal(
      readFileSync(userDatabase, "utf8"),
      "user database, do not touch",
      "a .lock.db profile database must survive a Daemon close",
    );

    const reopened = new RuntimeStore({ path: dbPath });
    assert.equal(
      statSync(lockPath).ino,
      inode,
      "reopening the store reuses the stable lock inode",
    );
    reopened.close();
    assert.equal(statSync(lockPath).ino, inode);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rapid overlapping lock handoff across processes keeps exactly one owner", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "kuro-store-lock-handoff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDbPath = path.join(root, "state.db");
  const ownerFile = path.join(root, "owner.txt");
  const reportFile = path.join(root, "report.jsonl");
  writeFileSync(reportFile, "", "utf8");
  writeFileSync(ownerFile, "", "utf8");
  const fixture = path.join(import.meta.dirname, "fixtures", "lockHandoff.ts");

  const children = Array.from({ length: 4 }, () =>
    spawn(
      process.execPath,
      [fixture, stateDbPath, ownerFile, reportFile, "1000"],
      { stdio: ["ignore", "ignore", "pipe"] },
    ),
  );
  const stderr: string[] = children.map(() => "");
  children.forEach((child, index) => {
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr[index] = `${stderr[index]}${chunk.toString()}`;
    });
  });
  const exits = await Promise.all(children.map((child) => once(child, "exit")));
  exits.forEach(([code], index) => {
    assert.equal(
      code,
      0,
      `contender ${index} exited with ${String(code)}: ${stderr[index]}`,
    );
  });

  const reports = readFileSync(reportFile, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { pid: number; result: string });
  assert.equal(reports.length, 4, "every contender must report exactly once");
  assert.deepEqual(
    reports.map((entry) => entry.result),
    ["ok", "ok", "ok", "ok"],
    "no contender may ever observe another owner while it holds the store",
  );
  assert.equal(
    new Set(reports.map((entry) => entry.pid)).size,
    4,
    "all four handoffs came from distinct processes",
  );

  const lockPath = `${canonicalPath(stateDbPath)}.kuro-lock`;
  assert.equal(existsSync(lockPath), true, "the lock inode survives every handoff");
  // A final owner can still acquire the store after the churn.
  const finalStore = new RuntimeStore({ path: stateDbPath });
  finalStore.close();
});

test("Context Snapshots are immutable even for a direct SQLite writer", () => {
  const root = mkdtempSync(path.join(tmpdir(), "kuro-store-snapshot-"));
  try {
    const dbPath = path.join(root, "state.db");
    const store = new RuntimeStore({ path: dbPath });
    const missionId = createMission(store);
    const snapshot = store.createContextSnapshot({
      id: "snapshot-1",
      missionId,
      scope: "worker_run",
      turnId: null,
      workerRunId: "run-1",
      homeCommit: "abc123",
      includedRuleIds: ["verify-before-done"],
      excludedRuleIds: ["project-conventions"],
      skillVersions: {},
      tokenEstimate: 120,
      contentHash: "0123456789abcdef",
      staticPrefixHash: "fedcba9876543210",
      prompt: "compiled context",
    });
    store.close();

    const direct = new DatabaseSync(dbPath);
    try {
      assert.throws(
        () =>
          direct
            .prepare("UPDATE context_snapshots SET content_hash = ? WHERE id = ?")
            .run("tampered", snapshot.id),
        /immutable/i,
      );
      assert.throws(
        () =>
          direct
            .prepare("DELETE FROM context_snapshots WHERE id = ?")
            .run(snapshot.id),
        /immutable/i,
      );
    } finally {
      direct.close();
    }

    const reopened = new RuntimeStore({ path: dbPath });
    try {
      assert.equal(
        reopened.getContextSnapshot(missionId, snapshot.id)?.contentHash,
        "0123456789abcdef",
      );
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * `main`'s exact schema from before the Commander delegation ticket (#4). It
 * lacks `tasks.acceptance_criteria`/`write_scope`/`depends_on` and every
 * `worker_runs` column added for attempts and provenance, and it has no
 * `changesets`/`friction_events` tables at all. Kept verbatim on purpose: the
 * upgrade path is only trustworthy if it is exercised against the real schema a
 * running Daemon already wrote to disk.
 */
const PRE_COMMANDER_SCHEMA = `

CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  state TEXT NOT NULL,
  mode TEXT NOT NULL,
  squad_id TEXT NOT NULL,
  leader_agent_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  failure_reason TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  objective TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_runs (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  agent_id TEXT NOT NULL,
  harness_id TEXT NOT NULL,
  state TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  failure_reason TEXT
);

CREATE TABLE IF NOT EXISTS mission_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  sequence INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (mission_id, sequence)
);

CREATE TABLE IF NOT EXISTS mission_briefs (
  mission_id TEXT PRIMARY KEY REFERENCES missions(id),
  goal TEXT NOT NULL,
  settled_decisions TEXT NOT NULL,
  workspace_state TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mission_pins (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  text TEXT NOT NULL,
  origin TEXT NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0,
  source_turn_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mission_turns (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  turn_index INTEGER NOT NULL,
  role TEXT NOT NULL,
  harness_id TEXT,
  content TEXT NOT NULL,
  native_session_id TEXT,
  resume_mode TEXT,
  handoff_packet_id TEXT,
  context_snapshot_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (mission_id, turn_index)
);

CREATE TABLE IF NOT EXISTS harness_sessions (
  mission_id TEXT NOT NULL REFERENCES missions(id),
  harness_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mission_id, harness_id)
);

CREATE TABLE IF NOT EXISTS handoff_packets (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  from_harness TEXT NOT NULL,
  to_harness TEXT NOT NULL,
  reason TEXT NOT NULL,
  brief TEXT NOT NULL,
  pins TEXT NOT NULL,
  included_habit_ids TEXT NOT NULL,
  included_skill_ids TEXT NOT NULL,
  recent_turn_ids TEXT NOT NULL,
  recent_turns_included INTEGER NOT NULL,
  total_tokens INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_snapshots (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  scope TEXT NOT NULL,
  turn_id TEXT,
  worker_run_id TEXT,
  home_commit TEXT,
  included_rule_ids TEXT NOT NULL,
  excluded_rule_ids TEXT NOT NULL,
  skill_versions TEXT NOT NULL,
  token_estimate INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  static_prefix_hash TEXT NOT NULL,
  prompt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Context Snapshots are provenance: an audit trail must never be rewritten.
CREATE TRIGGER IF NOT EXISTS context_snapshots_immutable_update
BEFORE UPDATE ON context_snapshots
BEGIN
  SELECT RAISE(ABORT, 'Context Snapshots are immutable');
END;

CREATE TRIGGER IF NOT EXISTS context_snapshots_immutable_delete
BEFORE DELETE ON context_snapshots
BEGIN
  SELECT RAISE(ABORT, 'Context Snapshots are immutable');
END;

CREATE INDEX IF NOT EXISTS idx_missions_project ON missions(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_mission ON tasks(mission_id);
CREATE INDEX IF NOT EXISTS idx_worker_runs_mission ON worker_runs(mission_id);
CREATE INDEX IF NOT EXISTS idx_mission_events_mission ON mission_events(mission_id, sequence);
CREATE INDEX IF NOT EXISTS idx_mission_pins_mission ON mission_pins(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mission_turns_mission ON mission_turns(mission_id, turn_index);
CREATE INDEX IF NOT EXISTS idx_handoff_packets_mission ON handoff_packets(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_context_snapshots_mission ON context_snapshots(mission_id, created_at);

`;

test("a runtime store written by the pre-Commander schema upgrades in place", () => {
  const root = mkdtempSync(path.join(tmpdir(), "kuro-store-migration-"));
  try {
    const dbPath = path.join(root, "state.db");
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(PRE_COMMANDER_SCHEMA);
      legacy
        .prepare(
          `INSERT INTO missions
            (id, project_id, objective, state, mode, squad_id, leader_agent_id,
             created_at, updated_at, completed_at, failure_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(
          "legacy-mission",
          "legacy-project",
          "Ship the legacy Mission",
          "executing",
          "solo",
          "legacy-squad",
          "solo-engineer",
          "2025-01-01T00:00:00.000Z",
          "2025-01-01T00:00:01.000Z",
        );
      legacy
        .prepare(
          `INSERT INTO tasks
            (id, mission_id, objective, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "legacy-task",
          "legacy-mission",
          "Legacy objective",
          "running",
          "2025-01-01T00:00:00.000Z",
          "2025-01-01T00:00:01.000Z",
        );
      legacy
        .prepare(
          `INSERT INTO worker_runs
            (id, mission_id, task_id, agent_id, harness_id, state, started_at,
             finished_at, failure_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(
          "legacy-worker-run",
          "legacy-mission",
          "legacy-task",
          "solo-engineer",
          "claude",
          "running",
          "2025-01-01T00:00:00.000Z",
        );
    } finally {
      legacy.close();
    }

    const store = new RuntimeStore({ path: dbPath });
    try {
      const mission = store.getMission("legacy-mission");
      assert.equal(mission?.state, "executing");

      const task = store.getTask("legacy-task");
      assert.ok(task);
      assert.deepEqual(task.acceptanceCriteria, []);
      assert.deepEqual(task.writeScope, []);
      assert.deepEqual(task.dependsOn, []);

      const workerRun = store.getWorkerRun("legacy-worker-run");
      assert.equal(workerRun?.attempt, 1);
      assert.equal(workerRun?.permissionMode, "read-only");
      assert.equal(workerRun?.summary, null);
      assert.equal(workerRun?.contextSnapshotId, null);
      assert.equal(workerRun?.worktreePath, null);

      // The index that references the migrated `attempt` column now exists, so
      // the per-Task attempt listing the Commander relies on works.
      assert.deepEqual(
        store.listWorkerRunsForTask("legacy-task").map((run) => run.id),
        ["legacy-worker-run"],
      );

      // New tables created by the upgrade are usable immediately.
      assert.deepEqual(store.listChangeSets("legacy-mission"), []);
      assert.deepEqual(store.listFriction("legacy-mission"), []);
    } finally {
      store.close();
    }

    // Re-opening an already upgraded store is a no-op.
    const reopened = new RuntimeStore({ path: dbPath });
    try {
      assert.equal(reopened.getMission("legacy-mission")?.state, "executing");
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Worker Run's Context Snapshot link is write-once and Mission-scoped", () => {
  const root = mkdtempSync(path.join(tmpdir(), "kuro-store-provenance-"));
  try {
    const dbPath = path.join(root, "state.db");
    const store = new RuntimeStore({ path: dbPath });
    const mission = store.createMission({
      id: "mission-a",
      projectId: "project-1",
      objective: "Provenance",
      mode: "squad",
      squadId: "squad-1",
      leaderAgentId: "solo-engineer",
    });
    const otherMission = store.createMission({
      id: "mission-b",
      projectId: "project-1",
      objective: "Another Mission",
      mode: "squad",
      squadId: "squad-1",
      leaderAgentId: "solo-engineer",
    });
    const task = store.createTask({
      id: "task-a",
      missionId: mission.id,
      objective: "Work",
    });
    const workerRun = store.createWorkerRun({
      id: "run-a",
      missionId: mission.id,
      taskId: task.id,
      agentId: "coder",
      harnessId: "codex",
      permissionMode: "workspace-write",
    });
    const snapshot = store.createContextSnapshot({
      id: "snapshot-a",
      missionId: mission.id,
      scope: "worker_run",
      turnId: null,
      workerRunId: workerRun.id,
      homeCommit: null,
      includedRuleIds: [],
      excludedRuleIds: [],
      skillVersions: {},
      tokenEstimate: 1,
      contentHash: "a".repeat(64),
      staticPrefixHash: "b".repeat(64),
      prompt: "compiled",
    });
    const foreignSnapshot = store.createContextSnapshot({
      id: "snapshot-b",
      missionId: otherMission.id,
      scope: "worker_run",
      turnId: null,
      workerRunId: null,
      homeCommit: null,
      includedRuleIds: [],
      excludedRuleIds: [],
      skillVersions: {},
      tokenEstimate: 1,
      contentHash: "c".repeat(64),
      staticPrefixHash: "d".repeat(64),
      prompt: "other",
    });

    assert.throws(
      () =>
        store.setWorkerRunWorkspace(workerRun.id, {
          contextSnapshotId: foreignSnapshot.id,
        }),
      /does not belong to Mission/,
    );

    const linked = store.setWorkerRunWorkspace(workerRun.id, {
      contextSnapshotId: snapshot.id,
      worktreePath: "/tmp/worktree",
      branch: "kuro/mission-a/run-a",
    });
    assert.equal(linked.contextSnapshotId, snapshot.id);
    assert.equal(linked.permissionMode, "workspace-write");
    assert.equal(linked.summary, null);

    const restated = store.setWorkerRunWorkspace(workerRun.id, {
      contextSnapshotId: snapshot.id,
    });
    assert.equal(
      restated.contextSnapshotId,
      snapshot.id,
      "re-stating the same snapshot is idempotent",
    );
    const secondSnapshot = store.createContextSnapshot({
      id: "snapshot-a2",
      missionId: mission.id,
      scope: "worker_run",
      turnId: null,
      workerRunId: workerRun.id,
      homeCommit: null,
      includedRuleIds: [],
      excludedRuleIds: [],
      skillVersions: {},
      tokenEstimate: 1,
      contentHash: "e".repeat(64),
      staticPrefixHash: "f".repeat(64),
      prompt: "recompiled",
    });
    assert.throws(
      () =>
        store.setWorkerRunWorkspace(workerRun.id, {
          contextSnapshotId: secondSnapshot.id,
        }),
      /already cites Context Snapshot/,
    );
    store.close();

    // SQLite itself refuses to rewrite provenance, even for a direct writer.
    const direct = new DatabaseSync(dbPath);
    try {
      assert.throws(
        () =>
          direct
            .prepare(
              "UPDATE worker_runs SET context_snapshot_id = ? WHERE id = ?",
            )
            .run(secondSnapshot.id, workerRun.id),
        /write-once/i,
      );
    } finally {
      direct.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("waiting Mission states survive recovery while in-flight execution is interrupted", () => {
  const store = createStore();
  try {
    const now = new Date().toISOString();
    // Three Missions in the three waiting states the delivery lifecycle adds.
    const states = ["awaiting_approval", "verifying", "awaiting_acceptance"] as const;
    for (const [index, expected] of states.entries()) {
      const missionId = `mission-${index}`;
      store.createMission({
        id: missionId,
        projectId: "project-1",
        objective: "Wait durably",
        mode: "squad",
        squadId: "squad-1",
        leaderAgentId: "solo-engineer",
      });
      store.updateMissionState(missionId, "planning");
      if (expected === "awaiting_approval") {
        store.updateMissionState(missionId, "awaiting_approval");
      } else {
        store.updateMissionState(missionId, "executing");
        if (expected === "verifying") {
          store.updateMissionState(missionId, "verifying");
        } else {
          store.updateMissionState(missionId, "awaiting_acceptance");
        }
      }
    }
    const runningId = "mission-running";
    store.createMission({
      id: runningId,
      projectId: "project-1",
      objective: "Actually running",
      mode: "solo",
      squadId: "squad-1",
      leaderAgentId: "solo-engineer",
    });
    store.updateMissionState(runningId, "planning");
    store.updateMissionState(runningId, "executing");

    const plan = store.createMissionPlan({
      id: "plan-1",
      missionId: "mission-0",
      revision: 1,
      summary: "Plan",
      dispatches: [
        {
          agentId: "coder",
          objective: "Implement",
          writeScope: ["src.ts"],
          estimatedCostTier: "low",
        },
      ],
    });
    assert.equal(plan.state, "pending");
    assert.equal(store.latestMissionPlan("mission-0")?.dispatches.length, 1);
    assert.equal(
      store.decideMissionPlan("mission-0", plan.id, { state: "approved" }).state,
      "approved",
    );

    const review = store.createMissionReview({
      id: "review-1",
      missionId: "mission-1",
      changeSetId: null,
      integrated: true,
      verdict: "rejected",
      summary: "Missing coverage",
      findings: ["Add a test"],
      reviewerWorkerRunId: null,
      reworkTaskId: null,
    });
    assert.equal(store.countMissionRejections("mission-1"), 1);
    assert.equal(store.listMissionReviews("mission-1")[0]?.id, review.id);

    const integration = store.recordMissionIntegration({
      id: "integration-1",
      missionId: "mission-2",
      branch: "kuro/mission-2/integration",
      baseCommit: "a".repeat(40),
      headCommit: "b".repeat(40),
      state: "merged",
      mergedChangeSetIds: ["change-1"],
      changedFiles: ["src.ts"],
      conflicts: [],
      crossMissionOverlaps: [],
      worktreePath: "/tmp/worktree",
    });
    assert.equal(store.getMissionIntegration("mission-2")?.id, integration.id);

    const acceptance = store.recordMissionAcceptance({
      id: "acceptance-1",
      missionId: "mission-2",
      strategy: "merge",
      branch: integration.branch,
      primaryBranch: "main",
      commit: now,
      note: null,
    });
    assert.equal(store.getMissionAcceptance("mission-2")?.strategy, "merge");
    assert.equal(acceptance.commit, now);

    // Recovery only touches in-flight execution, never a human decision.
    const recovery = store.markInflightAsInterrupted("daemon_restart");
    assert.equal(recovery.missions, 1);
    assert.equal(store.getMission(runningId)?.state, "interrupted");
    assert.equal(store.getMission("mission-0")?.state, "awaiting_approval");
    assert.equal(store.getMission("mission-1")?.state, "verifying");
    assert.equal(store.getMission("mission-2")?.state, "awaiting_acceptance");

    const detail = store.getMissionDetail("mission-2");
    assert.equal(detail?.integration?.state, "merged");
    assert.equal(detail?.acceptance?.strategy, "merge");
    assert.deepEqual(detail?.plans, []);
    assert.deepEqual(detail?.reviews, []);
  } finally {
    store.close();
  }
});

test("crash recovery expires a pending permission request that no run can answer", () => {
  const store = createStore();
  try {
    store.createMission({
      id: "mission-permission-recovery",
      projectId: "project-1",
      objective: "Wait for authorization",
      mode: "squad",
      squadId: "squad-1",
      leaderAgentId: "solo-engineer",
    });
    store.updateMissionState("mission-permission-recovery", "planning");
    store.updateMissionState("mission-permission-recovery", "executing");
    const task = store.createTask({
      id: "task-permission-recovery",
      missionId: "mission-permission-recovery",
      objective: "Push the branch",
    });
    const workerRun = store.createWorkerRun({
      id: "run-permission-recovery",
      missionId: "mission-permission-recovery",
      taskId: task.id,
      agentId: "coder",
      harnessId: "codex",
      permissionMode: "workspace-write",
    });
    const request = store.createPermissionRequest({
      id: "permission-recovery",
      missionId: "mission-permission-recovery",
      workerRunId: workerRun.id,
      taskId: task.id,
      agentId: "coder",
      permissionMode: "workspace-write",
      kind: "command",
      action: "git push origin main",
      reason: "publish",
    });
    assert.equal(request.state, "pending");
    const intervention = store.createHumanIntervention({
      id: "intervention-recovery",
      missionId: "mission-permission-recovery",
      workerRunId: workerRun.id,
      taskId: task.id,
      message: "queued while the Daemon crashed",
      strategy: "queued",
      leaderNotified: false,
    });
    assert.equal(intervention.outcome, "pending");

    store.markInflightAsInterrupted("daemon_restart");

    const expired = store.getPermissionRequest(
      "mission-permission-recovery",
      "permission-recovery",
    );
    assert.equal(expired?.state, "expired");
    assert.match(expired?.decisionNote ?? "", /daemon_restart/);
    assert.equal(store.listPendingPermissionRequests().length, 0);
    const expiredIntervention = store.getHumanIntervention(
      "mission-permission-recovery",
      "intervention-recovery",
    );
    assert.equal(expiredIntervention?.outcome, "expired");
  } finally {
    store.close();
  }
});
