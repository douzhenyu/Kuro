import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  processExists,
  type DaemonReadyHandshake,
} from "../src/kernel/supervision.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  registerControlToken,
  removeDir,
  waitFor,
} from "./helpers.ts";

/**
 * Real headless Daemon lifecycle (ADR-0002, ADR-0014).
 *
 * These tests spawn the ACTUAL `apps/daemon/src/main.ts` process (no Tauri, no
 * injected Daemon object) so the acceptance criteria are proven against a real
 * HTTP listener, a real runtime store, real spawned Harness process groups, and
 * real OS signals. The opt-in supervision flags are the only Desktop-specific
 * part, and the headless path never requires them.
 */

const DAEMON_ENTRY = path.join(import.meta.dirname, "..", "src", "main.ts");
const SUPERVISED_ENTRY = path.join(
  import.meta.dirname,
  "fixtures",
  "supervisedCliDaemon.ts",
);
const HANGING_HARNESS = path.join(
  import.meta.dirname,
  "fixtures",
  "hangingHarness.mjs",
);

/**
 * Every `KURO_*` runtime override a Daemon reads. A test process can inherit any
 * of these (from a developer shell, a CI job, or another Kuro process), and
 * inheriting `KURO_CONTROL_TOKEN_FILE` or `KURO_STATE_DB` would make the spawned
 * Daemon read — or overwrite — state that is not the throwaway root's.
 */
const INHERITED_KURO_VARS = [
  "KURO_CONTROL_TOKEN_FILE",
  "KURO_CONTROL_TOKEN",
  "KURO_STATE_DB",
  "KURO_HOST",
  "KURO_PORT",
  "KURO_READY_FILE",
  "KURO_PARENT_PID",
  "KURO_PARENT_POLL_MS",
  "KURO_EXIT_ON_STDIN_EOF",
  "KURO_ALLOWED_ORIGINS",
  "KURO_HARNESS_DISCOVERY",
  "KURO_SKIP_HARNESS_DISCOVERY",
] as const;

/**
 * The child environment for a spawned test Daemon: every inherited `KURO_*`
 * override is removed FIRST, then this test's own isolated paths are set.
 */
function cleanDaemonEnv(
  root: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of INHERITED_KURO_VARS) delete env[name];
  return {
    ...env,
    KURO_STATE_DB: path.join(root, ".kuro", "state.db"),
    KURO_PORT: "0",
    // `pnpm test` must never execute a host coding CLI: the real entry point
    // still boots, but every Harness is reported as not installed.
    KURO_HARNESS_DISCOVERY: "none",
    // A deterministic baseline: no host origin configuration leaks in.
    KURO_ALLOWED_ORIGINS: "http://127.0.0.1:1420",
    ...extra,
  };
}

interface DaemonProcess {
  child: ChildProcess;
  url: string;
  ready: DaemonReadyHandshake;
  stdout(): string;
  stderr(): string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

async function spawnDaemon(options: {
  entry: string;
  root: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  stdin?: "ignore" | "pipe";
}): Promise<DaemonProcess> {
  const readyFile = path.join(options.root, "ready.json");
  const child = spawn(
    process.execPath,
    [options.entry, "--ready-file", readyFile, ...(options.args ?? [])],
    {
      cwd: path.join(import.meta.dirname, ".."),
      stdio: [options.stdin ?? "ignore", "pipe", "pipe"],
      env: cleanDaemonEnv(options.root, options.env ?? {}),
    },
  );

  let stdoutText = "";
  let stderrText = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdoutText += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrText += chunk.toString();
  });
  const exited = once(child, "exit").then(([code, signal]) => ({
    code: code as number | null,
    signal: signal as NodeJS.Signals | null,
  }));

  const ready = await Promise.race([
    waitFor(
      async () => {
        try {
          const parsed = JSON.parse(
            await readFile(readyFile, "utf8"),
          ) as DaemonReadyHandshake;
          return parsed.version === 1 && parsed.pid === child.pid ? parsed : null;
        } catch {
          return null;
        }
      },
      {
        label: `the Daemon to publish its ready handshake (${options.entry})`,
        timeoutMs: 60_000,
        intervalMs: 25,
      },
    ),
    exited.then((outcome) => {
      throw new Error(
        `the Daemon exited before readiness (code ${outcome.code}, signal ${outcome.signal}):\n${stdoutText}\n${stderrText}`,
      );
    }),
  ]);

  if (ready.controlTokenPath !== null) {
    registerControlToken(
      ready.url,
      (await readFile(ready.controlTokenPath, "utf8")).trim(),
    );
  }
  return {
    child,
    url: ready.url,
    ready,
    stdout: () => stdoutText,
    stderr: () => stderrText,
    exited,
  };
}

/**
 * One ordered teardown per test: every step runs in reverse acquisition order,
 * and the workspace is removed LAST so no process can still be writing to it.
 */
function trackedCleanup(
  t: { after: (fn: () => Promise<void> | void) => void },
  root: string,
): (step: () => Promise<void> | void) => void {
  const steps: (() => Promise<void> | void)[] = [];
  t.after(async () => {
    for (const step of [...steps].reverse()) {
      try {
        await step();
      } catch {
        // Recovery cleanup must never hide the test's own failure.
      }
    }
    await removeDir(root);
  });
  return (step) => {
    steps.push(step);
  };
}

async function killDaemon(daemon: DaemonProcess): Promise<void> {
  if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
    daemon.child.kill("SIGKILL");
    await daemon.exited.catch(() => undefined);
  }
}

async function stopCleanly(
  daemon: DaemonProcess,
  signal: NodeJS.Signals = "SIGTERM",
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      (async () => {
        daemon.child.kill(signal);
        return daemon.exited;
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`the Daemon ignored ${signal} and never exited`)),
          30_000,
        );
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** Proves an ephemeral Daemon port was released by binding it again. */
async function assertPortReleased(port: number): Promise<void> {
  const { createServer } = await import("node:net");
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("a headless Daemon boots without a shell, serves HTTP, and stops on SIGTERM", async (t) => {
  const root = await makeTempDir("headless-daemon");
  const onCleanup = trackedCleanup(t, root);
  const daemon = await spawnDaemon({ entry: DAEMON_ENTRY, root });
  onCleanup(() => killDaemon(daemon));

  assert.match(daemon.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(daemon.ready.port > 0, true);
  assert.equal(
    daemon.ready.controlTokenPath,
    path.join(root, ".kuro", "control.token"),
  );
  assert.equal(daemon.ready.stateDbPath, path.join(root, ".kuro", "state.db"));
  assert.equal(daemon.ready.pid, daemon.child.pid);
  // The token itself is never printed, only the file that holds it.
  assert.match(daemon.stdout(), /Control token file:/);
  const token = (await readFile(daemon.ready.controlTokenPath, "utf8")).trim();
  assert.equal(token.length >= 32, true, "the token file must be populated");
  assert.equal(daemon.stdout().includes(token), false);
  // No host coding CLI is ever executed by the deterministic suite.
  assert.match(
    daemon.stdout(),
    /Harnesses: claude \(not installed\), codex \(not installed\)/,
  );
  assert.equal(/@\d+\.\d+/.test(daemon.stdout()), false);

  const health = await getJson<{
    status: string;
    stateDbPath: string;
    latestSeq: number;
  }>(`${daemon.url}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "ok");
  assert.equal(health.body.stateDbPath, daemon.ready.stateDbPath);
  assert.equal(typeof health.body.latestSeq, "number");

  const harnesses = await getJson<{ harnesses: { id: string; installed: boolean }[] }>(
    `${daemon.url}/api/harnesses`,
  );
  assert.equal(harnesses.status, 200);
  assert.equal(harnesses.body.harnesses.length, 4);
  assert.equal(
    harnesses.body.harnesses.every((descriptor) => !descriptor.installed),
    true,
  );

  const outcome = await stopCleanly(daemon);
  assert.equal(outcome.code, 0, daemon.stderr());
  assert.match(daemon.stdout(), /Received SIGTERM; stopping Kuro Daemon/);

  // The handshake and the token file are retracted on shutdown.
  await assert.rejects(stat(daemon.ready.controlTokenPath));
  assert.equal(await exists(path.join(root, "ready.json")), false);
  await assertPortReleased(daemon.ready.port);

  // And the runtime store lock is released: a new Daemon boots on the same path.
  const restarted = await createDaemon({
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  onCleanup(() => restarted.stop());
  assert.equal(restarted.recovery.threads, 0);
  assert.equal(restarted.recovery.permissions, 0);
});

test("headless Daemon ignores closed stdin unless --exit-on-stdin-eof opts in", async (t) => {
  const root = await makeTempDir("headless-stdin-closed");
  const onCleanup = trackedCleanup(t, root);
  const daemon = await spawnDaemon({ entry: DAEMON_ENTRY, root, stdin: "pipe" });
  onCleanup(() => killDaemon(daemon));
  daemon.child.stdin?.end();
  await new Promise((resolve) => setTimeout(resolve, 750));
  assert.equal(daemon.child.exitCode, null, "the Daemon must still be running");
  assert.equal((await getJson<{ status: string }>(`${daemon.url}/health`)).status, 200);

  const outcome = await stopCleanly(daemon, "SIGINT");
  assert.equal(outcome.code, 0);
  assert.match(daemon.stdout(), /Received SIGINT/);
});

test("--exit-on-stdin-eof tears down a running Thread and its Harness process group", async (t) => {
  const root = await makeTempDir("exit-on-eof");
  const onCleanup = trackedCleanup(t, root);
  const repo = await makeGitRepository(root, "business-repo");
  const pidFile = path.join(root, "harness-pids.json");
  const stateDbPath = path.join(root, "state", "state.db");

  const daemon = await spawnDaemon({
    entry: SUPERVISED_ENTRY,
    root,
    stdin: "pipe",
    args: ["--exit-on-stdin-eof"],
    env: {
      KURO_TEST_STATE_DB: stateDbPath,
      KURO_TEST_WORKTREES: path.join(root, "worktrees"),
      KURO_TEST_HARNESS_BINARY: HANGING_HARNESS,
      KURO_TEST_PID_FILE: pidFile,
    },
  });
  onCleanup(() => killDaemon(daemon));
  assert.equal(daemon.ready.stateDbPath, stateDbPath);
  assert.equal((await getJson<{ status: string }>(`${daemon.url}/health`)).status, 200);

  const project = await postJson<{ project: { id: string } }>(
    `${daemon.url}/api/projects`,
    { name: "Business", path: repo },
  );
  assert.equal(project.status, 201);
  const thread = await postJson<{ thread: { id: string } }>(
    `${daemon.url}/api/threads`,
    {
      projectId: project.body.project.id,
      title: "Headless run",
      workspaceMode: "worktree",
      permissionMode: "workspace-write",
    },
  );
  assert.equal(thread.status, 201);

  const sent = await postJson<{ thread: { id: string } }>(
    `${daemon.url}/api/threads/${thread.body.thread.id}/messages`,
    { message: "Please hang until the parent disappears." },
  );
  assert.equal(sent.status, 200);

  // The real child CLI (plus its own descendant) really started.
  const pids = await waitFor(
    async () => {
      try {
        return JSON.parse(await readFile(pidFile, "utf8")) as {
          harness: number;
          descendant: number | null;
        };
      } catch {
        return null;
      }
    },
    { label: "the Harness process group to publish its pids", timeoutMs: 30_000 },
  );
  assert.equal(processExists(pids.harness), true);

  // The parent's pipe closing is exactly what a crashed shell leaves behind.
  daemon.child.stdin?.end();
  const outcome = await daemon.exited;
  assert.equal(outcome.code, 0, daemon.stderr());
  assert.match(daemon.stdout(), /stdin reached EOF/);

  // No orphan survived the Daemon: the CLI ignored SIGTERM, so this proves the
  // escalated SIGKILL and the process-group reap both ran.
  await waitFor(async () => (processExists(pids.harness) ? null : true), {
    label: "the Harness process to be reaped",
    timeoutMs: 20_000,
  });
  if (pids.descendant !== null) {
    await waitFor(async () => (processExists(pids.descendant as number) ? null : true), {
      label: "the Harness descendant to be reaped",
      timeoutMs: 20_000,
    });
  }
  assert.equal(processExists(daemon.ready.pid), false);
  await assertPortReleased(daemon.ready.port);

  // The interrupted Thread was recorded, not silently dropped.
  const restarted = await createDaemon({
    stateDbPath,
    port: 0,
    worktreesRoot: path.join(root, "worktrees"),
    adapters: [new FakeHarnessAdapter()],
  });
  onCleanup(() => restarted.stop());
  const threads = restarted.turnRunner.listThreads(project.body.project.id);
  assert.equal(threads.length, 1);
  assert.equal(threads[0]?.state, "idle", "startup recovery cleared the run state");
});

test("--parent-pid stops the Daemon when the supervising process is killed", async (t) => {
  const root = await makeTempDir("exit-on-parent-pid");
  const onCleanup = trackedCleanup(t, root);
  const supervisor = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { stdio: "ignore" },
  );
  assert.ok(supervisor.pid !== undefined);
  onCleanup(async () => {
    if (supervisor.exitCode === null && supervisor.signalCode === null) {
      supervisor.kill("SIGKILL");
      await once(supervisor, "exit").catch(() => undefined);
    }
  });

  const daemon = await spawnDaemon({
    entry: DAEMON_ENTRY,
    root,
    args: ["--parent-pid", String(supervisor.pid), "--parent-poll-ms", "100"],
  });
  onCleanup(() => killDaemon(daemon));
  assert.equal((await getJson<{ status: string }>(`${daemon.url}/health`)).status, 200);

  const supervisorExited = once(supervisor, "exit");
  supervisor.kill("SIGKILL");
  await supervisorExited;

  const outcome = await daemon.exited;
  assert.equal(outcome.code, 0, daemon.stderr());
  assert.match(daemon.stdout(), /parent process \d+ is gone/);
});

test("an inherited KURO_CONTROL_TOKEN_FILE is ignored and never touched", async (t) => {
  const root = await makeTempDir("inherited-token-file");
  const onCleanup = trackedCleanup(t, root);
  const hostTokenFile = path.join(root, "host-token");
  await writeFile(hostTokenFile, "host-token-value", "utf8");
  const daemon = await spawnDaemon({
    entry: DAEMON_ENTRY,
    root,
    env: {
      KURO_CONTROL_TOKEN_FILE: hostTokenFile,
    },
  });
  onCleanup(() => killDaemon(daemon));

  // The Daemon used its OWN isolated paths, not the inherited token file.
  assert.equal(
    daemon.ready.controlTokenPath,
    path.join(root, ".kuro", "control.token"),
  );
  assert.equal(daemon.ready.stateDbPath, path.join(root, ".kuro", "state.db"));
  const token = (await readFile(daemon.ready.controlTokenPath, "utf8")).trim();
  assert.notEqual(token, "host-token-value");
  assert.equal(await readFile(hostTokenFile, "utf8"), "host-token-value");

  assert.equal((await stopCleanly(daemon)).code, 0);
});

test("an unknown Daemon option refuses to boot instead of silently dropping supervision", async (t) => {
  const root = await makeTempDir("bad-daemon-option");
  const onCleanup = trackedCleanup(t, root);
  const child = spawn(process.execPath, [DAEMON_ENTRY, "--unknown-flag"], {
    cwd: path.join(import.meta.dirname, ".."),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  onCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 2);
  assert.match(stderr, /Unknown Daemon option: --unknown-flag/);
});

test("the ready handshake is 0600 and names the paths the Daemon really uses", async (t) => {
  const root = await makeTempDir("handshake-paths");
  const onCleanup = trackedCleanup(t, root);
  const daemon = await spawnDaemon({ entry: DAEMON_ENTRY, root });
  onCleanup(() => killDaemon(daemon));

  assert.equal(daemon.ready.stateDbPath, path.join(root, ".kuro", "state.db"));
  assert.equal(daemon.ready.url, daemon.url);
  assert.equal(daemon.ready.version, 1);
  assert.equal("homeRepoPath" in daemon.ready, false);
  const mode = (await stat(path.join(root, "ready.json"))).mode & 0o777;
  assert.equal(mode, 0o600);
  // Writing a handshake into a path that cannot be created is fatal, never silent.
  const blockedRoot = path.join(root, "blocked-root");
  await writeFile(blockedRoot, "not a directory\n", "utf8");
  await assert.rejects(spawnDaemon({ entry: DAEMON_ENTRY, root: blockedRoot }));

  assert.equal((await stopCleanly(daemon)).code, 0);
});

async function exists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    () => false,
  );
}
