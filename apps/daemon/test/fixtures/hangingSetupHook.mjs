#!/usr/bin/env node
/**
 * A worktree setup hook that never finishes, with a descendant, ignoring SIGTERM.
 *
 * It proves the Daemon passes an AbortSignal into read-only `always` worktree
 * provisioning: on shutdown the hook's process group must be killed rather than
 * blocking teardown (or being orphaned) for its own timeout.
 *
 * `KURO_TEST_HOOK_PID_FILE` receives the pids.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const pidFile = process.env.KURO_TEST_HOOK_PID_FILE;
if (!pidFile) throw new Error("KURO_TEST_HOOK_PID_FILE is required");

process.on("SIGTERM", () => {});

const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
});
descendant.on("error", () => {});

writeFileSync(
  pidFile,
  JSON.stringify({ hook: process.pid, descendant: descendant.pid ?? null }),
);

setInterval(() => {}, 1000);
