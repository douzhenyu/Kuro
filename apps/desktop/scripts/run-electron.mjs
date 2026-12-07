#!/usr/bin/env node
/**
 * Launches the local Electron shell for development.
 *
 * Clears `ELECTRON_RUN_AS_NODE` before spawning Electron so `pnpm dev:electron`
 * works even when invoked from an Electron-hosted terminal (VS Code, Cursor,
 * T3 Code, etc.), which otherwise forces Electron into plain-Node mode.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const electronBinary = require("electron");
const desktopDir = path.resolve(import.meta.dirname, "..");

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronBinary, [desktopDir, ...process.argv.slice(2)], {
  cwd: desktopDir,
  stdio: "inherit",
  env,
});

const signalHandlers = new Map();
for (const signal of ["SIGINT", "SIGTERM"]) {
  const handler = () => {
    if (!child.killed) child.kill(signal);
  };
  signalHandlers.set(signal, handler);
  process.on(signal, handler);
}

child.on("exit", (code, signal) => {
  // Remove our forwarding listeners BEFORE re-raising the child's signal: with
  // a handler still installed, Node would swallow the default termination and
  // this process would not exit with the same signal status.
  for (const [name, handler] of signalHandlers) process.off(name, handler);
  if (signal !== null) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
