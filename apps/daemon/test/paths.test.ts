import assert from "node:assert/strict";
import { homedir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  isPathInside,
  resolveDaemonPaths,
} from "../src/paths.ts";

test("default Daemon paths separate the Home Repo from the local runtime store", () => {
  const paths = resolveDaemonPaths({});
  assert.equal(paths.homeRepoPath, path.join(homedir(), "kuro-home"));
  assert.equal(paths.stateDbPath, path.join(homedir(), ".kuro", "state.db"));
  assert.equal(paths.host, DEFAULT_DAEMON_HOST);
  assert.equal(paths.port, DEFAULT_DAEMON_PORT);
  assert.equal(isPathInside(paths.stateDbPath, paths.homeRepoPath), false);
});

test("Daemon paths honor environment overrides", () => {
  const paths = resolveDaemonPaths({
    KURO_HOME_REPO: "/tmp/custom-home",
    KURO_STATE_DB: "/tmp/custom-state/state.db",
    KURO_HOST: "127.0.0.2",
    KURO_PORT: "0",
  });
  assert.equal(paths.homeRepoPath, "/tmp/custom-home");
  assert.equal(paths.stateDbPath, "/tmp/custom-state/state.db");
  assert.equal(paths.host, "127.0.0.2");
  assert.equal(paths.port, 0);
});

test("an invalid port fails fast instead of silently binding elsewhere", () => {
  assert.throws(() => resolveDaemonPaths({ KURO_PORT: "nope" }), /Invalid KURO_PORT/);
  assert.throws(() => resolveDaemonPaths({ KURO_PORT: "70000" }), /Invalid KURO_PORT/);
});

test("isPathInside rejects sibling-prefix paths", () => {
  assert.equal(isPathInside("/tmp/a/b", "/tmp/a"), true);
  assert.equal(isPathInside("/tmp/ab", "/tmp/a"), false);
  assert.equal(isPathInside("/tmp/a", "/tmp/a"), false);
});
