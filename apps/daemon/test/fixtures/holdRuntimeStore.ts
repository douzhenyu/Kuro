import { writeFileSync } from "node:fs";
import { RuntimeStore } from "../../src/store.ts";

/**
 * Child-process fixture: owns the runtime store and leaves a Mission, Task, and
 * Worker Run in-flight until the parent SIGKILLs it. Used by the crash-recovery
 * suite to prove SQLite's kernel-level lock is released on abrupt termination.
 */
const [stateDbPath, readyMarkerPath] = process.argv.slice(2);
if (!stateDbPath || !readyMarkerPath) {
  throw new Error("holdRuntimeStore requires <stateDbPath> <readyMarkerPath>");
}

const store = new RuntimeStore({ path: stateDbPath });

const mission = store.createMission({
  id: "mission-child",
  projectId: "project-child",
  objective: "Work held open by a Daemon that is SIGKILLed",
  mode: "solo",
  squadId: "squad-child",
  leaderAgentId: "solo-engineer",
});
store.appendEvent({
  missionId: mission.id,
  type: "mission.created",
  payload: { projectId: mission.projectId },
});
store.updateMissionState(mission.id, "planning");
store.updateMissionState(mission.id, "executing");
const task = store.createTask({
  id: "task-child",
  missionId: mission.id,
  objective: mission.objective,
});
store.updateTaskState(task.id, "running");
store.createWorkerRun({
  id: "worker-run-child",
  missionId: mission.id,
  taskId: task.id,
  agentId: "solo-engineer",
  harnessId: "claude",
});

writeFileSync(
  readyMarkerPath,
  JSON.stringify({ missionId: mission.id, pid: process.pid }),
  "utf8",
);

// Hold the process — and a live reference to the store, so its kernel-level
// ownership lock cannot be finalized — open until SIGKILL.
setInterval(() => {
  store.getMission(mission.id);
}, 1_000);
