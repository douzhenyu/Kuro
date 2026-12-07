import assert from "node:assert/strict";
import test from "node:test";
import {
  createTab,
  disconnectTab,
  exitedTab,
  readyTab,
  reconnectTab,
  restartTab,
  STATE_LABEL,
} from "../src/features/terminal/terminalTabs.ts";

/**
 * The PTY tab lifecycle (B#11).
 *
 * A tab must never claim `ready` before the Daemon answered `terminal.opened`,
 * must report `exited` even when the shell gave no exit code, and must go back to
 * `connecting` whenever its socket was replaced.
 */

test("a fresh tab is connecting, with nothing to show yet", () => {
  const tab = createTab(1);
  assert.equal(tab.state, "connecting");
  assert.equal(tab.shell, null);
  assert.equal(tab.exitCode, null);
  assert.equal(tab.error, null);
  assert.equal(tab.generation, 0);
  assert.equal(STATE_LABEL[tab.state], "connecting");
});

test("only terminal.opened moves a tab to ready", () => {
  const ready = readyTab(createTab(1), "/bin/zsh");
  assert.equal(ready.state, "ready");
  assert.equal(ready.shell, "/bin/zsh");
  assert.equal(STATE_LABEL[ready.state], "ready");
});

test("an exit is exited even when the shell reported no code", () => {
  const exited = exitedTab(readyTab(createTab(1), "/bin/zsh"), null);
  assert.equal(exited.state, "exited");
  assert.equal(exited.exitCode, null);

  const withCode = exitedTab(createTab(1), 130);
  assert.equal(withCode.state, "exited");
  assert.equal(withCode.exitCode, 130);
});

test("restart bumps the generation and clears the old PTY's state", () => {
  const live = exitedTab(readyTab(createTab(2), "/bin/bash"), 0);
  const restarted = restartTab(live);
  assert.equal(restarted.generation, live.generation + 1);
  assert.equal(restarted.state, "connecting");
  assert.equal(restarted.shell, null);
  assert.equal(restarted.exitCode, null);
  assert.equal(restarted.error, null);
  assert.equal(restarted.id, live.id);
});

test("a replaced socket bumps the generation for every tab", () => {
  const live = readyTab(createTab(1), "/bin/zsh");
  const reconnected = reconnectTab(live);
  assert.equal(reconnected.generation, live.generation + 1);
  assert.equal(reconnected.state, "connecting");
});

test("a lost connection demotes a live tab but leaves connecting tabs alone", () => {
  const ready = disconnectTab(readyTab(createTab(1), "/bin/zsh"));
  assert.equal(ready?.state, "connecting");
  assert.equal(ready?.error, "connection lost");

  // Already connecting: reporting `null` lets the drawer skip the update.
  assert.equal(disconnectTab(createTab(1)), null);
});

test("an exited tab that loses its socket becomes connecting, not exited", () => {
  const demoted = disconnectTab(exitedTab(createTab(1), 1));
  assert.equal(demoted?.state, "connecting");
  // The dead PTY's code is history, not the current state.
  assert.equal(demoted?.exitCode, 1);
});
