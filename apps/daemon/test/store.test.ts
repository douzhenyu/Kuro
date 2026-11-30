import assert from "node:assert/strict";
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
