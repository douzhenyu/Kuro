import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DaemonSupervisor,
  resolveDaemonEntry,
} from "../electron/supervisor.ts";

/**
 * The shell's Daemon supervision (`control-plane.md` §8.1, ADR-0014).
 *
 * `electron/supervisor.ts` deliberately imports nothing from `electron`, so the
 * exact spawn flags (`--ready-file`, `--parent-pid`, `--exit-on-stdin-eof`), the
 * handshake parse, the `0600` token read, and the SIGTERM teardown are all
 * testable with a REAL Daemon child process.
 */

function sanitizedEnv(stateDbPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("KURO_")) delete env[name];
  }
  env.KURO_STATE_DB = stateDbPath;
  // Never probe the host PATH (or run a real CLI) from a unit test.
  env.KURO_HARNESS_DISCOVERY = "none";
  return env;
}

test("the workspace dev entry resolves to apps/daemon/src/main.ts", () => {
  const entry = resolveDaemonEntry();
  assert.match(entry, /apps\/daemon\/src\/main\.ts$/);
  assert.ok(existsSync(entry));
});

test("the supervisor spawns, handshakes, reads the token, and stops cleanly", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "kuro-supervisor-"));
  const supervisor = new DaemonSupervisor({
    env: sanitizedEnv(path.join(root, ".kuro", "state.db")),
    log: () => {},
    killGraceMs: 2_000,
  });
  t.after(async () => {
    await supervisor.stop();
    await rm(root, { recursive: true, force: true });
  });

  const connection = await supervisor.start();
  assert.match(connection.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(connection.pid > 0);
  assert.equal(connection.stateDbPath, path.join(root, ".kuro", "state.db"));
  // The token came from the Daemon's 0600 file, held only in memory here.
  assert.ok(connection.controlToken.trim().length > 0);

  const status = supervisor.getStatus();
  assert.equal(status.running, true);
  assert.equal(status.pid, connection.pid);
  assert.equal(status.url, connection.url);
  assert.equal(status.error, null);

  const health = await fetch(`${connection.url}/health`);
  assert.equal(health.status, 200);
  assert.equal(
    ((await health.json()) as { stateDbPath: string }).stateDbPath,
    connection.stateDbPath,
  );

  await supervisor.stop();
  assert.deepEqual(supervisor.getStatus(), {
    running: false,
    pid: null,
    url: null,
    error: null,
  });
  // The listener is gone, so the connection is no longer usable.
  await assert.rejects(() => fetch(`${connection.url}/health`));
});

test("a missing Daemon entry fails with an actionable, recorded error", async () => {
  const supervisor = new DaemonSupervisor({
    entry: "/definitely/not/a/daemon/main.mjs",
    log: () => {},
  });
  await assert.rejects(() => supervisor.start(), /Daemon entry not found/);
  assert.match(supervisor.getStatus().error ?? "", /stage:daemon/);
  assert.equal(supervisor.getStatus().running, false);
  assert.equal(supervisor.getConnection(), null);
});

test("a Daemon that never handshakes times out and is torn down", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "kuro-handshake-"));
  const silentEntry = path.join(root, "silent.mjs");
  await writeFile(silentEntry, "setTimeout(() => {}, 30_000);\n", "utf8");
  const supervisor = new DaemonSupervisor({
    entry: silentEntry,
    startupTimeoutMs: 300,
    killGraceMs: 200,
    env: sanitizedEnv(path.join(root, ".kuro", "state.db")),
    log: () => {},
  });
  t.after(async () => {
    await supervisor.stop();
    await rm(root, { recursive: true, force: true });
  });

  await assert.rejects(() => supervisor.start(), /did not signal readiness/);
  assert.equal(supervisor.getStatus().running, false);
  assert.match(supervisor.getStatus().error ?? "", /did not signal readiness/);
});
