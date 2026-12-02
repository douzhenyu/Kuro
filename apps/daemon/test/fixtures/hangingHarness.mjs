#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

/**
 * A stand-in Harness CLI used only by lifecycle tests.
 *
 * It behaves like a real background CLI in the one way that matters for orphan
 * safety: it is a POSIX process GROUP with a descendant, it keeps stdout open,
 * and it ignores SIGTERM so the Daemon must escalate to SIGKILL. The pids are
 * published so the test can prove no process survived the Daemon shutdown.
 *
 * `KURO_TEST_PID_FILE` is set by the test.
 */
const pidFile = process.env.KURO_TEST_PID_FILE;
if (!pidFile) throw new Error("KURO_TEST_PID_FILE is required");

// Ignore the cooperative signal so only the escalated SIGKILL can end this run.
process.on("SIGTERM", () => {});

const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
});
descendant.on("error", () => {
  // The test only needs the pid it published.
});

writeFileSync(
  pidFile,
  JSON.stringify({ harness: process.pid, descendant: descendant.pid ?? null }),
);

// One structured line so the adapter sees a session and keeps streaming.
process.stdout.write(
  `${JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "fixture-harness-session",
  })}\n`,
);

setInterval(() => {}, 1000);
