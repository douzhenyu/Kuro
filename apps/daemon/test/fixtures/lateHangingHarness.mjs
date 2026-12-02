#!/usr/bin/env node
/**
 * A stand-in Harness that finishes its FIRST run and hangs on every later one.
 *
 * The supervision suite uses it to prove that a FOLLOW-UP Leader turn (a second
 * Harness invocation, handled by `ContinuityRunner`) is aborted and its detached
 * process group reaped when the Daemon exits on parent EOF.
 *
 * `KURO_TEST_PID_FILE` receives the pids; `KURO_TEST_RUN_COUNTER` counts runs.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const pidFile = process.env.KURO_TEST_PID_FILE;
const counterFile = process.env.KURO_TEST_RUN_COUNTER;
if (!pidFile || !counterFile) {
  throw new Error("KURO_TEST_PID_FILE and KURO_TEST_RUN_COUNTER are required");
}

const run = existsSync(counterFile)
  ? Number.parseInt(readFileSync(counterFile, "utf8"), 10) + 1
  : 1;
writeFileSync(counterFile, String(run));

// Ignore the cooperative signal: only the escalated SIGKILL can end a hung run.
process.on("SIGTERM", () => {});

if (run === 1) {
  // A complete, successful first turn: the Mission reaches a terminal state.
  process.stdout.write(
    `${JSON.stringify({ type: "system", subtype: "init", session_id: "fixture-first-run" })}\n`,
  );
  process.stdout.write(
    `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "first turn complete" })}\n`,
  );
  process.exit(0);
}

const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
});
descendant.on("error", () => {});

writeFileSync(
  pidFile,
  JSON.stringify({ harness: process.pid, descendant: descendant.pid ?? null, run }),
);

process.stdout.write(
  `${JSON.stringify({ type: "system", subtype: "init", session_id: "fixture-follow-up" })}\n`,
);

setInterval(() => {}, 1000);
