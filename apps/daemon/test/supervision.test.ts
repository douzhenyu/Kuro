import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  DEFAULT_PARENT_POLL_MS,
  SupervisionArgumentError,
  installParentWatchdog,
  parseSupervisionOptions,
  processExists,
  publishReadyHandshake,
  removeReadyHandshake,
  type DaemonReadyHandshake,
  type SupervisionOptions,
} from "../src/supervision.ts";
import { makeTempDir, removeDir, waitFor } from "./helpers.ts";

const OPT_OUT: SupervisionOptions = {
  exitOnStdinEof: false,
  parentPid: null,
  parentPollMs: DEFAULT_PARENT_POLL_MS,
  readyFile: null,
};

test("supervision is fully opt-out by default, so headless Daemons are unaffected", () => {
  assert.deepEqual(parseSupervisionOptions([], {}), OPT_OUT);
  // Values that merely LOOK like a flag in the environment are not a flag.
  assert.deepEqual(
    parseSupervisionOptions([], {
      KURO_EXIT_ON_STDIN_EOF: "0",
      KURO_READY_FILE: "  ",
    }),
    OPT_OUT,
  );
});

test("environment supervision flags are parsed and argv wins over them", () => {
  assert.deepEqual(
    parseSupervisionOptions([], {
      KURO_EXIT_ON_STDIN_EOF: "1",
      KURO_READY_FILE: "/tmp/kuro/ready.json",
      KURO_PARENT_PID: "4242",
      KURO_PARENT_POLL_MS: "250",
    }),
    {
      exitOnStdinEof: true,
      parentPid: 4242,
      parentPollMs: 250,
      readyFile: path.resolve("/tmp/kuro/ready.json"),
    },
  );

  // An environment-provided path is normalized to an absolute one, so every
  // later comparison (and the shell) agrees on the same file.
  assert.equal(
    parseSupervisionOptions([], { KURO_READY_FILE: "relative/ready.json" }).readyFile,
    path.resolve("relative/ready.json"),
  );

  const parsed = parseSupervisionOptions(
    ["--ready-file", "relative/ready.json", "--parent-pid", "7", "--parent-poll-ms", "100"],
    { KURO_PARENT_PID: "4242", KURO_EXIT_ON_STDIN_EOF: "true" },
  );
  assert.equal(parsed.exitOnStdinEof, true);
  assert.equal(parsed.parentPid, 7);
  assert.equal(parsed.parentPollMs, 100);
  assert.equal(parsed.readyFile, path.resolve("relative/ready.json"));
});

test("an unknown or incomplete supervision flag fails loudly instead of silently opting out", () => {
  for (const argv of [
    ["--exit-on-stdin-eof-typo"],
    ["--ready-file"],
    ["--ready-file", "--parent-pid", "1"],
    ["--parent-pid", "abc"],
    ["--parent-pid", "0"],
    ["--parent-poll-ms", "10"],
    ["--parent-poll-ms", "999999"],
  ]) {
    assert.throws(
      () => parseSupervisionOptions(argv, {}),
      SupervisionArgumentError,
      `expected ${JSON.stringify(argv)} to be refused`,
    );
  }
  // Watching our own pid would shut the Daemon down immediately.
  assert.throws(
    () => parseSupervisionOptions(["--parent-pid", String(process.pid)], {}),
    SupervisionArgumentError,
  );
});

test("stdin EOF and a broken stdin pipe both trigger exactly one graceful shutdown", () => {
  const reasons: string[] = [];
  const stdin = new PassThrough();
  const watchdog = installParentWatchdog(
    { ...OPT_OUT, exitOnStdinEof: true },
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      onParentGone: (reason) => reasons.push(reason),
    },
  );
  assert.equal(watchdog.armed, true);
  // Flowing mode is what makes EOF observable at all.
  assert.equal(stdin.isPaused(), false);
  stdin.emit("end");
  assert.equal(reasons.length, 1);
  assert.match(reasons[0] ?? "", /stdin reached EOF/);
  assert.equal(watchdog.armed, false);

  // A second signal (the real stream emits `close` right after `end`) never
  // re-enters teardown.
  stdin.emit("close");
  assert.equal(reasons.length, 1);

  const brokenStdin = new PassThrough();
  const broken: string[] = [];
  installParentWatchdog(
    { ...OPT_OUT, exitOnStdinEof: true },
    {
      stdin: brokenStdin as unknown as NodeJS.ReadStream,
      onParentGone: (reason) => broken.push(reason),
    },
  );
  brokenStdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
  assert.equal(broken.length, 1);
  assert.match(broken[0] ?? "", /EPIPE/);
});

test("an unrelated stdin error is not treated as the parent disappearing", () => {
  const reasons: string[] = [];
  const stdin = new PassThrough();
  installParentWatchdog(
    { ...OPT_OUT, exitOnStdinEof: true },
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      onParentGone: (reason) => reasons.push(reason),
    },
  );
  stdin.emit("error", Object.assign(new Error("nope"), { code: "ENOTTY" }));
  assert.deepEqual(reasons, []);
});

test("the parent PID probe shuts down only once the parent really disappears", async (t) => {
  const parent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  t.after(() => {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
  });
  assert.ok(parent.pid !== undefined);
  assert.equal(processExists(parent.pid), true);

  const reasons: string[] = [];
  const watchdog = installParentWatchdog(
    { ...OPT_OUT, parentPid: parent.pid, parentPollMs: 50 },
    { onParentGone: (reason) => reasons.push(reason) },
  );
  // While the parent lives the probe is silent.
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(reasons, []);

  const exited = once(parent, "exit");
  parent.kill("SIGKILL");
  await exited;
  // macOS reaps a killed child promptly, but the probe is asynchronous, so the
  // test waits for the observed shutdown instead of sleeping a fixed time.
  await waitFor(async () => (reasons.length > 0 ? true : null), {
    label: "the parent-liveness probe to fire",
    timeoutMs: 5_000,
    intervalMs: 20,
  });
  assert.match(reasons[0] ?? "", /parent process \d+ is gone/);
  assert.equal(watchdog.armed, false);
});

test("processExists reports a live pid and rejects a reaped one", async (t) => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  assert.ok(child.pid !== undefined);
  const exited = once(child, "exit");
  assert.equal(processExists(child.pid), true);
  child.kill("SIGKILL");
  await exited;
  assert.equal(processExists(child.pid), false);
  // The pid is gone, so nothing must be left for the test to clean up.
  t.diagnostic(`reaped ${child.pid}`);
});

test("the ready handshake is published atomically, removed, and never carries the token", async (t) => {
  const root = await makeTempDir("ready-handshake");
  t.after(() => removeDir(root));
  const readyFile = path.join(root, "nested", "ready.json");
  const handshake: DaemonReadyHandshake = {
    version: 1,
    pid: process.pid,
    url: "http://127.0.0.1:4321",
    host: "127.0.0.1",
    port: 4321,
    homeRepoPath: path.join(root, "home"),
    stateDbPath: path.join(root, "state.db"),
    controlTokenPath: path.join(root, "control.token"),
  };
  await publishReadyHandshake(readyFile, handshake);
  const raw = await import("node:fs/promises").then((fs) =>
    fs.readFile(readyFile, "utf8"),
  );
  assert.deepEqual(JSON.parse(raw), handshake);
  assert.equal(
    /token"\s*:/.test(raw.replace(/controlTokenPath/g, "")),
    false,
    "the handshake must name the token file, never the token",
  );

  // A rewrite replaces the document in place instead of leaving a stale one.
  await publishReadyHandshake(readyFile, { ...handshake, port: 4322 });
  const rewritten = JSON.parse(
    await import("node:fs/promises").then((fs) => fs.readFile(readyFile, "utf8")),
  ) as DaemonReadyHandshake;
  assert.equal(rewritten.port, 4322);

  await writeFile(path.join(root, "unrelated"), "kept\n", "utf8");
  await removeReadyHandshake(readyFile);
  // A missing handshake is not an error (shutdown is idempotent).
  await removeReadyHandshake(readyFile);
  // Any OTHER failure is surfaced: a directory where the file should be is a
  // real problem, not "already gone".
  const blocked = path.join(root, "blocked");
  await import("node:fs/promises").then((fs) => fs.mkdir(blocked));
  await assert.rejects(removeReadyHandshake(blocked));

  // The shell's private per-launch directory is removed once it is empty, so a
  // shell killed outright does not leave one directory behind per crash.
  const launchDir = path.join(root, "kuro-shell-1234-abc");
  await import("node:fs/promises").then((fs) => fs.mkdir(launchDir));
  const launchFile = path.join(launchDir, "ready.json");
  await publishReadyHandshake(launchFile, handshake);
  assert.equal(
    await import("node:fs/promises").then((fs) =>
      fs.stat(launchDir).then(
        () => true,
        () => false,
      ),
    ),
    true,
  );
  await removeReadyHandshake(launchFile);
  assert.equal(
    await import("node:fs/promises").then((fs) =>
      fs.stat(launchDir).then(
        () => true,
        () => false,
      ),
    ),
    false,
    "an empty private launch directory must not survive the handshake",
  );
  // A directory with anything else in it is never deleted.
  const keptDir = path.join(root, "kuro-shell-1234-kept");
  await import("node:fs/promises").then((fs) => fs.mkdir(keptDir));
  await import("node:fs/promises").then((fs) =>
    fs.writeFile(path.join(keptDir, "other"), "x"),
  );
  const keptFile = path.join(keptDir, "ready.json");
  await publishReadyHandshake(keptFile, handshake);
  await removeReadyHandshake(keptFile);
  assert.equal(
    await import("node:fs/promises").then((fs) =>
      fs.stat(keptDir).then(
        () => true,
        () => false,
      ),
    ),
    true,
    "a non-empty handshake directory is left alone",
  );
  assert.equal(
    await import("node:fs/promises").then((fs) =>
      fs.access(readyFile).then(
        () => true,
        () => false,
      ),
    ),
    false,
  );
  assert.equal(
    await import("node:fs/promises").then((fs) =>
      fs.readFile(path.join(root, "unrelated"), "utf8"),
    ),
    "kept\n",
  );
});
