import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  canonicalPath,
  defaultControlTokenPath,
  deniedHarnessReadPaths,
  isPathInside,
  resolveDaemonPaths,
} from "../src/paths.ts";

test("default Daemon paths separate the Home Repo from the local runtime store", () => {
  const paths = resolveDaemonPaths({});
  assert.equal(paths.homeRepoPath, path.join(homedir(), "kuro-home"));
  assert.equal(paths.stateDbPath, path.join(homedir(), ".kuro", "state.db"));
  assert.equal(paths.host, DEFAULT_DAEMON_HOST);
  assert.equal(paths.port, DEFAULT_DAEMON_PORT);
  assert.deepEqual(paths.externalSkillsDirs, [
    path.join(homedir(), ".agents", "skills"),
  ]);
  assert.equal(isPathInside(paths.stateDbPath, paths.homeRepoPath), false);
});

test("Daemon paths honor environment overrides", () => {
  const paths = resolveDaemonPaths({
    KURO_HOME_REPO: "/tmp/custom-home",
    KURO_STATE_DB: "/tmp/custom-state/state.db",
    KURO_HOST: "127.0.0.2",
    KURO_PORT: "0",
    KURO_EXTERNAL_SKILLS_DIRS: "/tmp/one-skills:/tmp/two-skills",
  });
  assert.equal(paths.homeRepoPath, "/tmp/custom-home");
  assert.equal(paths.stateDbPath, "/tmp/custom-state/state.db");
  assert.equal(paths.host, "127.0.0.2");
  assert.equal(paths.port, 0);
  assert.deepEqual(paths.externalSkillsDirs, [
    "/tmp/one-skills",
    "/tmp/two-skills",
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

  const homeRepo = path.join(root, "kuro-home");
  await mkdir(path.join(homeRepo, ".kuro"), { recursive: true });
  await writeFile(path.join(homeRepo, ".kuro", "state.db"), "", "utf8");

  const aliasDir = path.join(root, "state-alias");
  await symlink(path.join(homeRepo, ".kuro"), aliasDir, "dir");

  const aliasFile = path.join(root, "state-db-link");
  await symlink(path.join(homeRepo, ".kuro", "state.db"), aliasFile, "file");

  const outside = path.join(root, "outside");
  await mkdir(outside);

  assert.equal(isPathInside(aliasDir, homeRepo), true);
  assert.equal(isPathInside(aliasFile, homeRepo), true);
  assert.equal(
    isPathInside(path.join(aliasDir, "state.db"), homeRepo),
    true,
  );
  assert.equal(
    canonicalPath(aliasDir),
    canonicalPath(path.join(homeRepo, ".kuro")),
  );
  assert.equal(isPathInside(outside, homeRepo), false);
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
  // that directory would deny a Worker Run's own checkout, so only the files are
  // denied.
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

test("an IPv6 bind host is published as a bracketed loopback URL", async () => {
  const { formatDaemonUrl } = await import("../src/daemon.ts");
  // A bare IPv6 literal needs brackets to be a valid URL authority — the desktop
  // shell only accepts the bracketed loopback form.
  assert.equal(formatDaemonUrl("::1", 4317), "http://[::1]:4317");
  assert.equal(formatDaemonUrl("::1", 0), "http://[::1]:0");
  // Already-bracketed input is not double-bracketed.
  assert.equal(formatDaemonUrl("[::1]", 4317), "http://[::1]:4317");
  // IPv4 and hostnames are untouched.
  assert.equal(formatDaemonUrl("127.0.0.1", 4317), "http://127.0.0.1:4317");
  assert.equal(formatDaemonUrl("localhost", 4317), "http://localhost:4317");
  // The result really parses as a URL with the expected host.
  assert.equal(new URL(formatDaemonUrl("::1", 1)).hostname, "[::1]");
});

test("an explicit state path never inherits a live KURO_CONTROL_TOKEN_FILE", async () => {
  // A developer shell (or CI job) may export KURO_CONTROL_TOKEN_FILE pointing at
  // a LIVE Daemon's token. An in-process Daemon with its own state path must not
  // write to — or delete — that file on shutdown.
  const { mkdtemp, writeFile, readFile, rm, stat } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { createDaemon } = await import("../src/daemon.ts");
  const { FakeHarnessAdapter } = await import("../src/harness/fakeAdapter.ts");

  const root = await mkdtemp(path.join(tmpdir(), "kuro-token-file-"));
  const sentinel = path.join(root, "live-control.token");
  await writeFile(sentinel, "live-daemon-token", "utf8");
  const saved = process.env.KURO_CONTROL_TOKEN_FILE;
  process.env.KURO_CONTROL_TOKEN_FILE = sentinel;
  try {
    const stateDbPath = path.join(root, "state", "state.db");
    const daemon = await createDaemon({
      homeRepoPath: path.join(root, "home"),
      stateDbPath,
      port: 0,
      externalSkillsDirs: [],
      evolutionReflection: false,
      adapters: [new FakeHarnessAdapter()],
    });
    assert.equal(
      daemon.paths.controlTokenPath,
      path.join(root, "state", "control.token"),
      "the token file must be derived from the explicit state path",
    );
    await daemon.start();
    assert.equal(await readFile(sentinel, "utf8"), "live-daemon-token");
    await daemon.stop();
    // The live token was never written and never deleted.
    assert.equal(await readFile(sentinel, "utf8"), "live-daemon-token");
    await stat(sentinel);
    await assert.rejects(stat(daemon.paths.controlTokenPath), "its own token is removed on stop");
  } finally {
    if (saved === undefined) delete process.env.KURO_CONTROL_TOKEN_FILE;
    else process.env.KURO_CONTROL_TOKEN_FILE = saved;
    await rm(root, { recursive: true, force: true });
  }
});
