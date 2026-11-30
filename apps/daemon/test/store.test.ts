import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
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
