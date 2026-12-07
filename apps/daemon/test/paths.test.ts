import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DomainError } from "@kuro/core";
import {
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_HARNESS_DISCOVERY_MODE,
  HarnessDiscoveryModeError,
  RuntimeStoreIsolationError,
  assertLoopbackBindHost,
  assertValidPort,
  canonicalPath,
  defaultControlTokenPath,
  deniedHarnessReadPaths,
  isPathInside,
  resolveDaemonPaths,
  resolveHarnessDiscoveryMode,
  resolvePublishControlToken,
} from "../src/kernel/paths.ts";

test("default Daemon paths resolve to the single runtime store", () => {
  const paths = resolveDaemonPaths({});
  assert.equal(paths.stateDbPath, path.join(homedir(), ".kuro", "state.db"));
  assert.equal(paths.host, DEFAULT_DAEMON_HOST);
  assert.equal(paths.port, DEFAULT_DAEMON_PORT);
  assert.equal(
    paths.controlTokenPath,
    defaultControlTokenPath(paths.stateDbPath),
    "the control token always lives beside the store",
  );
  // The obsolete Home Repo / external Skill roots are gone for good.
  for (const gone of ["homeRepoPath", "externalSkillsDirs", "contextCapTokens"]) {
    assert.equal(
      Object.hasOwn(paths, gone),
      false,
      `${gone} must not survive the rebuild`,
    );
  }
});

test("Daemon paths honor environment overrides", () => {
  const paths = resolveDaemonPaths({
    KURO_STATE_DB: "/tmp/custom-state/state.db",
    KURO_HOST: "127.0.0.2",
    KURO_PORT: "0",
    KURO_CONTROL_TOKEN: "forced-token",
    KURO_ALLOWED_ORIGINS: "http://localhost:3000, http://127.0.0.1:3000/",
  });
  assert.equal(paths.stateDbPath, "/tmp/custom-state/state.db");
  assert.equal(paths.host, "127.0.0.2");
  assert.equal(paths.port, 0);
  assert.equal(paths.controlToken, "forced-token");
  assert.deepEqual(paths.allowedOrigins, [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
  ]);
});

test("the trusted origins cover the Vite dev server and the Electron shell only", () => {
  assert.deepEqual([...DEFAULT_ALLOWED_ORIGINS], [
    "http://localhost:1420",
    "http://127.0.0.1:1420",
    "http://[::1]:1420",
    "app://kuro",
    "file://",
  ]);
});

test("an invalid port fails fast instead of silently binding elsewhere", () => {
  assert.throws(() => resolveDaemonPaths({ KURO_PORT: "nope" }), /Invalid KURO_PORT/);
  assert.throws(() => resolveDaemonPaths({ KURO_PORT: "70000" }), /Invalid KURO_PORT/);
});

test("a partially numeric port is rejected instead of being truncated", () => {
  // `Number.parseInt` would answer 1 and 12 for these: binding a port the user
  // never named is worse than failing fast.
  assert.throws(() => resolveDaemonPaths({ KURO_PORT: "1.5" }), /Invalid KURO_PORT/);
  assert.throws(() => resolveDaemonPaths({ KURO_PORT: "12abc" }), /Invalid KURO_PORT/);
  // An ephemeral port is valid; a fractional or negative one never is.
  assert.equal(assertValidPort(0), 0);
  assert.equal(assertValidPort(65535), 65535);
  assert.throws(() => assertValidPort(65536), /Invalid Daemon port/);
  assert.throws(() => assertValidPort(-1), /Invalid Daemon port/);
  assert.throws(() => assertValidPort(1.5), /Invalid Daemon port/);
});

test("Harness discovery defaults to the host PATH and can be switched off deterministically", () => {
  assert.equal(resolveHarnessDiscoveryMode({}), DEFAULT_HARNESS_DISCOVERY_MODE);
  assert.equal(resolveHarnessDiscoveryMode({ KURO_HARNESS_DISCOVERY: "LOCAL" }), "local");
  assert.equal(resolveHarnessDiscoveryMode({ KURO_HARNESS_DISCOVERY: "none" }), "none");
  assert.equal(resolveHarnessDiscoveryMode({ KURO_SKIP_HARNESS_DISCOVERY: "1" }), "none");
  assert.equal(
    resolveHarnessDiscoveryMode({ KURO_SKIP_HARNESS_DISCOVERY: "no" }),
    DEFAULT_HARNESS_DISCOVERY_MODE,
  );
  // A typo must fail loudly: silently probing the host would run real CLIs in a
  // test that asked for none.
  assert.throws(
    () => resolveHarnessDiscoveryMode({ KURO_HARNESS_DISCOVERY: "sometimes" }),
    HarnessDiscoveryModeError,
  );
});

test("isPathInside rejects sibling-prefix paths", () => {
  assert.equal(isPathInside("/tmp/a/b", "/tmp/a"), true);
  assert.equal(isPathInside("/tmp/ab", "/tmp/a"), false);
  assert.equal(isPathInside("/tmp/a", "/tmp/a"), false);
});

test("isPathInside treats a child literally named ..kuro as inside its parent", () => {
  assert.equal(isPathInside("/tmp/a/..kuro", "/tmp/a"), true);
  assert.equal(isPathInside("/tmp/a/..kuro/state.db", "/tmp/a"), true);
  assert.equal(isPathInside("/tmp/a/../outside", "/tmp/a"), false);
  assert.equal(isPathInside("/tmp/a", "/tmp/a"), false);
});

test("isPathInside canonicalizes real symlinks pointing into the parent", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "kuro-paths-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = path.join(root, "state");
  await mkdir(path.join(store, ".kuro"), { recursive: true });
  await writeFile(path.join(store, ".kuro", "state.db"), "", "utf8");

  const aliasDir = path.join(root, "state-alias");
  await symlink(path.join(store, ".kuro"), aliasDir, "dir");

  const aliasFile = path.join(root, "state-db-link");
  await symlink(path.join(store, ".kuro", "state.db"), aliasFile, "file");

  const outside = path.join(root, "outside");
  await mkdir(outside);

  assert.equal(isPathInside(aliasDir, store), true);
  assert.equal(isPathInside(aliasFile, store), true);
  assert.equal(isPathInside(path.join(aliasDir, "state.db"), store), true);
  assert.equal(
    canonicalPath(aliasDir),
    canonicalPath(path.join(store, ".kuro")),
  );
  assert.equal(isPathInside(outside, store), false);
});

test("canonicalPath resolves existing symlinks and preserves missing suffixes", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "kuro-canonical-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const real = path.join(root, "real");
  await mkdir(real);
  const alias = path.join(root, "alias");
  await symlink(real, alias, "dir");

  assert.equal(canonicalPath(alias), canonicalPath(real));
  assert.equal(
    canonicalPath(path.join(alias, "not", "created", "file.db")),
    path.join(canonicalPath(real), "not", "created", "file.db"),
  );
});

test("Harness read denial always covers the control token and store, and the state dir only when safe", () => {
  const stateDirectory = "/srv/kuro-state";
  const stateDbPath = path.join(stateDirectory, "state.db");
  const controlTokenPath = defaultControlTokenPath(stateDbPath);

  // The default layout puts the worktrees root INSIDE the state directory: denying
  // that directory would deny a run's own checkout, so only the files are denied.
  const nested = deniedHarnessReadPaths({
    stateDbPath,
    controlTokenPath,
    worktreesRoot: path.join(stateDirectory, "worktrees", "worktrees-state-abc"),
  });
  assert.ok(nested.includes(controlTokenPath));
  assert.ok(nested.includes(stateDbPath));
  assert.ok(nested.includes(`${stateDbPath}-wal`));
  assert.equal(
    nested.includes(stateDirectory),
    false,
    "the state directory contains the worktrees root and must stay readable",
  );

  // With an external worktrees root the whole state directory is denied too.
  const external = deniedHarnessReadPaths({
    stateDbPath,
    controlTokenPath,
    worktreesRoot: "/var/lib/kuro-worktrees",
  });
  assert.ok(external.includes(controlTokenPath));
  assert.ok(external.includes(stateDbPath));
  assert.ok(external.includes(stateDirectory));
});

test("runtime store isolation is a typed DomainError a route can render", () => {
  const error = new RuntimeStoreIsolationError("/tmp/p/state.db", "/tmp/p");
  assert.ok(error instanceof DomainError);
  assert.equal(error.status, 400);
  assert.equal(error.code, "runtime_store_isolation");
  assert.equal(error.stateDbPath, "/tmp/p/state.db");
  assert.equal(error.containerPath, "/tmp/p");
});

test("the bind host must be a LITERAL loopback address", () => {
  // Every 127.0.0.0/8 address and IPv6 ::1 is accepted; `[::1]` is normalized
  // to the form the HTTP listener expects.
  assert.equal(assertLoopbackBindHost("127.0.0.1"), "127.0.0.1");
  assert.equal(assertLoopbackBindHost("127.10.20.30"), "127.10.20.30");
  assert.equal(assertLoopbackBindHost(" ::1 "), "::1");
  assert.equal(assertLoopbackBindHost("[::1]"), "::1");

  // A wildcard, an external address, and a hostname all reach interfaces the
  // human control token must never be exposed on.
  for (const host of ["0.0.0.0", "::", "10.0.0.1", "192.168.1.2", "localhost", "evil.example.com", ""]) {
    assert.throws(
      () => assertLoopbackBindHost(host),
      /non-loopback/,
      `${host || "(empty)"} must be refused`,
    );
  }
});

test("an ephemeral token is only published when the shell does not own it", () => {
  assert.equal(resolvePublishControlToken({}), true);
  for (const value of ["1", "true", "YES", "on", " 1 "]) {
    assert.equal(
      resolvePublishControlToken({ KURO_EPHEMERAL_TOKEN: value }),
      false,
      `${value} must mean the supervisor owns the token`,
    );
  }
  assert.equal(resolvePublishControlToken({ KURO_EPHEMERAL_TOKEN: "0" }), true);
  assert.equal(resolvePublishControlToken({ KURO_EPHEMERAL_TOKEN: "no" }), true);
});
