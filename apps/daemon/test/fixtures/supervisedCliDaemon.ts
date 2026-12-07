import path from "node:path";
import { createDaemon } from "../../src/daemon.ts";
import { runDaemonMain } from "../../src/daemonMain.ts";
import { CliHarnessAdapter } from "../../src/harness/cliAdapter.ts";
import { descriptorFor, specFor } from "../../src/harness/specs/index.ts";

/**
 * Boots the REAL Daemon process body with one REAL spawned child CLI: the
 * lifecycle tests use it to prove a Thread Turn is aborted and its Harness
 * process group reaped when the supervising parent disappears, instead of
 * leaving orphans behind.
 */
const stateDbPath = process.env.KURO_TEST_STATE_DB;
const worktreesRoot = process.env.KURO_TEST_WORKTREES;
const harnessBinary = process.env.KURO_TEST_HARNESS_BINARY;
if (!stateDbPath || !worktreesRoot || !harnessBinary) {
  throw new Error(
    "KURO_TEST_STATE_DB, KURO_TEST_WORKTREES, and KURO_TEST_HARNESS_BINARY are required",
  );
}

const descriptor = descriptorFor(specFor("claude"), {
  installed: true,
  version: "0.0.0-fixture",
  binaryPath: path.resolve(harnessBinary),
});

await runDaemonMain({
  createDaemon: () =>
    createDaemon({
      stateDbPath,
      worktreesRoot,
      port: 0,
      adapters: [
        new CliHarnessAdapter(descriptor, {
          deniedReadPaths: [],
          abortEscalationMs: 120,
        }),
      ],
    }),
});
