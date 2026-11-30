import { writeFileSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createDaemon } from "../../src/daemon.ts";
import { FakeHarnessAdapter } from "../../src/harness/fakeAdapter.ts";
import { waitFor } from "../helpers.ts";

/**
 * Child-process fixture: boots a real Daemon, dispatches a writable Worker Run
 * whose Project `setupHook` hangs after Git has already created the checkout and
 * branch, then reports readiness so the parent can SIGKILL it mid-setup. Used by
 * `crashRecovery.test.ts` to prove the next boot reclaims a checkout and branch
 * that were persisted before Git provisioning and never reached a ChangeSet.
 */
const [
  homeRepoPath,
  stateDbPath,
  worktreesRoot,
  businessRepo,
  markerPath,
  hookPidPath,
  readyPath,
] = process.argv.slice(2);
if (
  !homeRepoPath ||
  !stateDbPath ||
  !worktreesRoot ||
  !businessRepo ||
  !markerPath ||
  !hookPidPath ||
  !readyPath
) {
  throw new Error(
    "provisionUntilSetupHook requires <homeRepo> <stateDb> <worktrees> <repo> <marker> <hookPid> <ready>",
  );
}

const daemon = await createDaemon({
  homeRepoPath,
  stateDbPath,
  worktreesRoot,
  port: 0,
  adapters: [
    new FakeHarnessAdapter({ id: "claude" }),
    new FakeHarnessAdapter({
      id: "codex",
      onRun: async (request) => {
        await writeFile(
          path.join(request.projectPath, "should-never-be-delivered.txt"),
          "the worker must never run when setup hangs",
          "utf8",
        );
      },
    }),
  ],
});

const { project } = await daemon.homeRepo.registerProject({
  name: "Crash During Setup",
  path: businessRepo,
  squadId: "starter-squad",
  // The hook announces itself after Git already created the checkout and the
  // branch, then blocks so the parent can kill the process mid-hook.
  setupHook: [
    `printf '%s' $$ > '${hookPidPath}'`,
    `printf 'hook-ran' > '${markerPath}'`,
    "exec sleep 300",
  ].join("\n"),
});

const mission = daemon.store.createMission({
  id: "mission-crash-setup",
  projectId: project.id,
  objective: "Crash during the setup hook",
  mode: "squad",
  squadId: project.squad,
  leaderAgentId: project.leader,
});
daemon.store.updateMissionState(mission.id, "planning");
daemon.store.updateMissionState(mission.id, "executing");

const view = await daemon.dispatch.dispatch(mission.id, {
  objective: "Writable work interrupted by a crash",
  acceptanceCriteria: [],
  writeScope: [],
  dependsOn: [],
  agentId: "coder",
  harnessId: "codex",
});

// The deterministic checkout and branch are persisted by the registration
// transaction, BEFORE Git provisioning runs. Prove that ordering while the hook
// is still blocked.
const persisted = await waitFor(
  async () => {
    const workerRun = daemon.store.getWorkerRun(view.workerRunId);
    return workerRun?.worktreePath && workerRun.branch ? workerRun : null;
  },
  { label: "the worktree path to be persisted", timeoutMs: 20_000 },
);
await waitFor(
  async () => {
    try {
      await stat(markerPath);
      return true;
    } catch {
      return null;
    }
  },
  { label: "the setup hook to start", timeoutMs: 20_000 },
);

writeFileSync(
  readyPath,
  JSON.stringify({
    pid: process.pid,
    missionId: mission.id,
    workerRunId: view.workerRunId,
    worktreePath: persisted.worktreePath,
    branch: persisted.branch,
  }),
  "utf8",
);

// Stay alive until the parent kills this process mid-setup-hook.
setInterval(() => {
  daemon.store.getWorkerRun(view.workerRunId);
}, 1_000);
