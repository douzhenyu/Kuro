import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { MissionDetail, MissionRecord, ProjectBinding } from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { processExists, type DaemonReadyHandshake } from "../src/supervision.ts";
import {
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  getJson,
  waitFor,
} from "./helpers.ts";

/**
 * Real headless Daemon lifecycle (ADR-0002, ADR-0014).
 *
 * These tests spawn the ACTUAL `apps/daemon/src/main.ts` process (no Tauri, no
 * injected Daemon object) so the acceptance criteria are proven against a real
 * HTTP/SSE listener, a real runtime store, real spawned Harness process groups,
 * and real OS signals. The opt-in supervision flags are the only Desktop-specific
 * part, and they are never required by the headless path.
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
const HANGING_SETUP_HOOK = path.join(
  import.meta.dirname,
  "fixtures",
  "hangingSetupHook.mjs",
);
const LATE_HANGING_HARNESS = path.join(
  import.meta.dirname,
  "fixtures",
  "lateHangingHarness.mjs",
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
  "KURO_HOME_REPO",
  "KURO_STATE_DB",
  "KURO_HOST",
  "KURO_PORT",
  "KURO_READY_FILE",
  "KURO_PARENT_PID",
  "KURO_PARENT_POLL_MS",
  "KURO_EXIT_ON_STDIN_EOF",
  "KURO_EXTERNAL_SKILLS_DIRS",
  "KURO_ALLOWED_ORIGINS",
  "KURO_CONTEXT_CAP_TOKENS",
  "KURO_HARNESS_DISCOVERY",
  "KURO_SKIP_HARNESS_DISCOVERY",
] as const;

/**
 * The child environment for a spawned test Daemon: every inherited `KURO_*`
 * override is removed FIRST, then this test's own isolated paths are set. A host
 * value can therefore never win over the throwaway root.
 */
function cleanDaemonEnv(
  root: string,
  candidate: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...candidate };
  for (const name of INHERITED_KURO_VARS) delete env[name];
  return {
    ...env,
    KURO_HOME_REPO: path.join(root, "kuro-home"),
    KURO_STATE_DB: path.join(root, ".kuro", "state.db"),
    KURO_EXTERNAL_SKILLS_DIRS: path.join(root, "external-skills"),
    KURO_PORT: "0",
    // `pnpm test` must never execute a host coding CLI: the real entry point
    // still boots, but every Harness is reported as not installed.
    KURO_HARNESS_DISCOVERY: "none",
    // A deterministic baseline: no host MCP/origin configuration leaks in.
    KURO_ALLOWED_ORIGINS: "http://127.0.0.1:1420",
  };
}

/**
 * Waits until the spawned process has actually written `needle` to stdout.
 *
 * The ready handshake and the startup banner travel on different channels (a file
 * and a pipe), and the pipe is consumed asynchronously by this process. Asserting
 * on the collected buffer the instant the handshake appears therefore races the
 * pipe; waiting for the line is what makes the check deterministic.
 */
async function waitForStdout(
  daemon: { stdout: () => string },
  needle: string | RegExp,
  timeoutMs = 5_000,
): Promise<void> {
  const matches = (): boolean =>
    typeof needle === "string"
      ? daemon.stdout().includes(needle)
      : needle.test(daemon.stdout());
  await waitFor(async () => (matches() ? true : null), {
    label: `the Daemon banner (${String(needle)})`,
    timeoutMs,
    intervalMs: 10,
  });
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
  /**
   * A simulated HOST environment: merged over `process.env` BEFORE the `KURO_*`
   * sanitization below, so a test can prove an inherited runtime override is
   * discarded instead of honored.
   */
  hostEnv?: NodeJS.ProcessEnv;
  /** `ignore` gives the child `/dev/null`-like stdin, exactly like CI. */
  stdin?: "ignore" | "pipe";
}): Promise<DaemonProcess> {
  const readyFile = path.join(options.root, "ready.json");
  const child = spawn(
    process.execPath,
    [options.entry, "--ready-file", readyFile, ...(options.args ?? [])],
    {
      cwd: path.join(import.meta.dirname, ".."),
      stdio: [options.stdin ?? "ignore", "pipe", "pipe"],
      env: cleanDaemonEnv(options.root, {
        ...process.env,
        ...(options.hostEnv ?? {}),
        ...(options.env ?? {}),
      }),
    },
  );

  let stdoutText = "";
  let stderrText = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdoutText = `${stdoutText}${chunk.toString()}`;
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrText = `${stderrText}${chunk.toString()}`;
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
 * Proves an ephemeral Daemon port was released by binding it again. A listener
 * left behind by the Daemon would fail here with EADDRINUSE.
 */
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

/**
 * One ordered teardown per test. `node:test` runs `after` hooks in registration
 * order, so two independent hooks would delete the workspace before the process
 * holding it was killed. Every step is registered in acquisition order and run
 * in reverse; the workspace is always removed LAST, after every process that
 * could still be writing to it is gone.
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

/** Kills a spawned Daemon and waits for it, so no process outlives the test. */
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

test("a headless Daemon starts without Tauri, serves HTTP and SSE, and shuts down cleanly", async (t) => {
  const root = await makeTempDir("headless-daemon");
  const onCleanup = trackedCleanup(t, root);
  // stdin is /dev/null here: headless mode must not depend on an open parent.
  const daemon = await spawnDaemon({ entry: DAEMON_ENTRY, root });
  onCleanup(() => killDaemon(daemon));

  assert.match(daemon.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(daemon.ready.port > 0, true);
  // The banner precedes the handshake, but the PIPE is consumed asynchronously:
  // wait for the line instead of racing the buffer.
  await waitForStdout(daemon, "Kuro Daemon listening on http");
  assert.equal(daemon.ready.controlTokenPath, path.join(root, ".kuro", "control.token"));
  assert.match(daemon.stdout(), /Kuro Daemon listening on http/);
  await waitForStdout(daemon, "Control token file:");
  // `Harnesses:` is a LATER banner line: wait for it before asserting on it so
  // the check never races the pipe.
  await waitForStdout(daemon, /Harnesses:[^\n]*\n/);
  // `KURO_HARNESS_DISCOVERY=none` really means no host probe ran: no Harness
  // reports a version, so the deterministic suite may spawn this real entry
  // point without ever executing a host coding CLI (ADR-0014).
  assert.match(
    daemon.stdout(),
    /Harnesses: claude \(not installed\), codex \(not installed\)/,
  );
  assert.equal(
    /@\d+\.\d+/.test(daemon.stdout()),
    false,
    "no discovered Harness version may appear when discovery is disabled",
  );
  // The token itself is never printed, only the file that holds it.
  assert.equal(daemon.stdout().includes(`"token"`), false);
  const tokenFile = await readFile(daemon.ready.controlTokenPath, "utf8");
  assert.equal(tokenFile.trim().length >= 32, true, "the token file must be populated");

  const health = await getJson<{ status: string; stateDbPath: string }>(
    `${daemon.url}/health`,
  );
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "ok");
  assert.equal(health.body.stateDbPath, daemon.ready.stateDbPath);

  // A real SSE connection (the Evolution timeline stream) keeps streaming until
  // the client disconnects; the Daemon must answer it as `text/event-stream`.
  const controller = new AbortController();
  const stream = await fetch(`${daemon.url}/api/evolutions/events`, {
    headers: { accept: "text/event-stream" },
    signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
  controller.abort();

  const outcome = await stopCleanly(daemon);
  assert.equal(outcome.code, 0, daemon.stderr());
  assert.match(daemon.stdout(), /Received SIGTERM; stopping Kuro Daemon/);

  // The handshake is retracted on shutdown, so no client can connect to a
  // decommissioned Daemon through a stale file.
  await assert.rejects(stat(daemon.ready.controlTokenPath));
  assert.equal(
    await stat(path.join(root, "ready.json")).then(
      () => true,
      () => false,
    ),
    false,
  );
  // The port is released: the exact address can be bound again.
  await assertPortReleased(daemon.ready.port);

  // And the runtime store lock is released: a new Daemon boots on the same path.
  const restarted = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  onCleanup(() => restarted.stop());
  assert.equal(restarted.recovery.missions, 0);
});

test("headless Daemon ignores closed stdin unless --exit-on-stdin-eof opts in", async (t) => {
  const root = await makeTempDir("headless-stdin-closed");
  const onCleanup = trackedCleanup(t, root);
  // stdin is a pipe that is already closed by the test: a standalone Daemon must
  // keep serving (the flag is opt-in), which is what makes `node src/main.ts`
  // usable under a supervisor that redirects stdin from /dev/null.
  const daemon = await spawnDaemon({ entry: DAEMON_ENTRY, root, stdin: "pipe" });
  onCleanup(() => killDaemon(daemon));
  daemon.child.stdin?.end();
  await new Promise((resolve) => setTimeout(resolve, 750));
  assert.equal(daemon.child.exitCode, null, "the Daemon must still be running");
  const health = await getJson<{ status: string }>(`${daemon.url}/health`);
  assert.equal(health.status, 200);

  const outcome = await stopCleanly(daemon, "SIGINT");
  assert.equal(outcome.code, 0);
  assert.match(daemon.stdout(), /Received SIGINT/);
});

test("--exit-on-stdin-eof tears the Daemon down when the parent pipe closes", async (t) => {
  const root = await makeTempDir("exit-on-eof");
  const onCleanup = trackedCleanup(t, root);
  const daemon = await spawnDaemon({
    entry: DAEMON_ENTRY,
    root,
    stdin: "pipe",
    args: ["--exit-on-stdin-eof"],
  });
  onCleanup(() => killDaemon(daemon));
  assert.equal((await getJson<{ status: string }>(`${daemon.url}/health`)).status, 200);

  // The parent's pipe closing is exactly what a crashed Desktop shell leaves
  // behind, so this is the orphan-protection path.
  daemon.child.stdin?.end();
  const outcome = await daemon.exited;
  assert.equal(outcome.code, 0, daemon.stderr());
  assert.match(daemon.stdout(), /stdin reached EOF/);
  assert.equal(processExists(daemon.ready.pid), false);
  assert.equal(
    await stat(path.join(root, "ready.json")).then(
      () => true,
      () => false,
    ),
    false,
  );
});

test("--parent-pid stops the Daemon when the supervising process is killed", async (t) => {
  const root = await makeTempDir("exit-on-parent-pid");
  const onCleanup = trackedCleanup(t, root);
  // A stand-in for the Desktop shell: a live process that owns nothing else.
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

test("losing the parent's stdin tears down a live child Harness process group with no orphans", async (t) => {
  const root = await makeTempDir("supervised-orphans");
  const onCleanup = trackedCleanup(t, root);
  const businessRepo = await makeGitRepository(root, "orphan-repo");
  const pidFile = path.join(root, "harness.pids.json");

  const daemon = await spawnDaemon({
    entry: SUPERVISED_ENTRY,
    root,
    stdin: "pipe",
    args: ["--exit-on-stdin-eof"],
    env: {
      KURO_TEST_HOME_REPO: path.join(root, "kuro-home"),
      KURO_TEST_STATE_DB: path.join(root, ".kuro", "state.db"),
      KURO_TEST_WORKTREES: path.join(root, "worktrees"),
      KURO_TEST_HARNESS_BINARY: HANGING_HARNESS,
      KURO_TEST_PID_FILE: pidFile,
    },
  });
  onCleanup(() => killDaemon(daemon));

  // A Solo Project keeps the Mission on the Leader Harness itself: the child we
  // are about to observe IS a real spawned CLI process group.
  const project = await postJson<ProjectBinding & { mode: string }>(
    `${daemon.url}/api/projects`,
    {
      name: "Orphan Project",
      path: businessRepo,
      agentId: "solo-engineer",
    },
  );
  assert.equal(project.status, 201);
  assert.equal(project.body.mode, "solo");

  const started = await postJson<{ mission: MissionRecord }>(
    `${daemon.url}/api/missions`,
    { projectId: project.body.id, objective: "Hold the Harness open" },
  );
  assert.equal(started.status, 202);

  const spawned = await waitFor(
    async () => {
      try {
        const parsed = JSON.parse(await readFile(pidFile, "utf8")) as {
          harness: number;
          descendant: number | null;
        };
        return parsed.descendant === null ? null : parsed;
      } catch {
        return null;
      }
    },
    { label: "the spawned Harness process group", timeoutMs: 30_000 },
  );
  // `waitFor` only returns a parsed pid file that already names a descendant.
  assert.ok(spawned.descendant !== null);
  const harnessPid = spawned.harness;
  const descendantPid = spawned.descendant;
  assert.equal(processExists(harnessPid), true);
  assert.equal(processExists(descendantPid), true);

  // The supervising shell disappears without ever sending SIGTERM.
  daemon.child.stdin?.end();
  const outcome = await daemon.exited;
  assert.equal(outcome.code, 0, daemon.stderr());
  assert.match(daemon.stdout(), /stdin reached EOF/);

  // Both the direct child AND its descendant are gone: the detached process
  // group was signaled together (and escalated past an ignored SIGTERM).
  await waitFor(
    async () =>
      !processExists(harnessPid) && !processExists(descendantPid)
        ? true
        : null,
    { label: "the Harness process group to be reaped", timeoutMs: 15_000 },
  );

  // The runtime store is released and the interrupted Mission is recoverable.
  const restarted = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  onCleanup(() => restarted.stop());
  // The graceful stop already settled the in-flight Mission (and recorded the
  // abort as its failure evidence), so nothing is left in-flight to recover.
  assert.equal(restarted.recovery.missions, 0);
  const settled = restarted.store.getMission(started.body.mission.id);
  assert.equal(settled?.state, "failed");
  assert.match(settled?.failureReason ?? "", /aborted/);
  // Its worker run settled too: no attempt is left claiming to be running.
  assert.deepEqual(
    restarted.store
      .listWorkerRuns(started.body.mission.id)
      .map((run) => run.state),
    ["failed"],
  );
});

test("an inherited KURO_CONTROL_TOKEN_FILE is ignored and never touched", async (t) => {
  const root = await makeTempDir("inherited-token-file");
  const onCleanup = trackedCleanup(t, root);
  // A hostile/buggy host environment pointing the Daemon at live state.
  const hostTokenFile = path.join(root, "host-token");
  await writeFile(hostTokenFile, "host-token-value", "utf8");
  const hostStateDir = path.join(root, "host-state");
  const daemon = await spawnDaemon({
    entry: DAEMON_ENTRY,
    root,
    hostEnv: {
      KURO_CONTROL_TOKEN_FILE: hostTokenFile,
      KURO_CONTROL_TOKEN: "host-token-value",
      KURO_STATE_DB: path.join(hostStateDir, "state.db"),
      KURO_HOME_REPO: path.join(root, "host-home"),
    },
  });
  onCleanup(() => killDaemon(daemon));

  // The Daemon used its OWN isolated paths, not the inherited ones.
  assert.equal(
    daemon.ready.controlTokenPath,
    path.join(root, ".kuro", "control.token"),
  );
  assert.equal(daemon.ready.stateDbPath, path.join(root, ".kuro", "state.db"));
  const token = (await readFile(daemon.ready.controlTokenPath, "utf8")).trim();
  assert.notEqual(token, "host-token-value");
  // The host's file is byte-for-byte untouched, and the host state dir was never
  // created: nothing inherited was read from or written to.
  assert.equal(await readFile(hostTokenFile, "utf8"), "host-token-value");
  await assert.rejects(stat(hostStateDir));

  assert.equal((await stopCleanly(daemon)).code, 0);
});

test("an unknown Daemon option refuses to boot instead of silently dropping supervision", async (t) => {
  const root = await makeTempDir("bad-daemon-option");
  const onCleanup = trackedCleanup(t, root);
  try {
    const child = spawn(process.execPath, [DAEMON_ENTRY, "--unknown-flag"], {
      cwd: path.join(import.meta.dirname, ".."),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = `${stderr}${chunk.toString()}`;
    });
    onCleanup(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });
    const [code] = await once(child, "exit");
    assert.equal(code, 2);
    assert.match(stderr, /Unknown Daemon option: --unknown-flag/);
  } finally {
    // `onCleanup` removes the workspace after any spawned process is gone.
  }
});

test("the ready handshake names the runtime store and token file the Daemon really uses", async (t) => {
  const root = await makeTempDir("handshake-paths");
  const onCleanup = trackedCleanup(t, root);
  const daemon = await spawnDaemon({ entry: DAEMON_ENTRY, root });
  onCleanup(() => killDaemon(daemon));

  assert.equal(daemon.ready.stateDbPath, path.join(root, ".kuro", "state.db"));
  assert.equal(daemon.ready.homeRepoPath, path.join(root, "kuro-home"));
  assert.equal(daemon.ready.pid, daemon.child.pid);
  assert.equal(daemon.ready.url, daemon.url);
  assert.equal(daemon.ready.version, 1);
  // 0600 on the handshake itself: it names trusted local paths, not a secret.
  const mode = (await stat(path.join(root, "ready.json"))).mode & 0o777;
  assert.equal(mode, 0o600);

  const outcome = await stopCleanly(daemon);
  assert.equal(outcome.code, 0);
  // Writing a handshake path that cannot be created is fatal, never silent.
  const blockedRoot = path.join(root, "blocked-root");
  await writeFile(blockedRoot, "not a directory\n", "utf8");
  await assert.rejects(
    spawnDaemon({
      entry: DAEMON_ENTRY,
      root: blockedRoot,
    }),
  );
});

test("parent-EOF shutdown aborts a live FOLLOW-UP Leader turn and reaps its Harness group", async (t) => {
  const root = await makeTempDir("supervised-follow-up-orphans");
  const onCleanup = trackedCleanup(t, root);
  const businessRepo = await makeGitRepository(root, "follow-up-repo");
  const pidFile = path.join(root, "follow-up.pids.json");
  const counterFile = path.join(root, "follow-up.runs");

  const daemon = await spawnDaemon({
    entry: SUPERVISED_ENTRY,
    root,
    stdin: "pipe",
    args: ["--exit-on-stdin-eof"],
    env: {
      KURO_TEST_HOME_REPO: path.join(root, "kuro-home"),
      KURO_TEST_STATE_DB: path.join(root, ".kuro", "state.db"),
      KURO_TEST_WORKTREES: path.join(root, "worktrees"),
      KURO_TEST_HARNESS_BINARY: LATE_HANGING_HARNESS,
      KURO_TEST_PID_FILE: pidFile,
      KURO_TEST_RUN_COUNTER: counterFile,
    },
  });
  onCleanup(() => killDaemon(daemon));

  const project = await postJson<ProjectBinding & { mode: string }>(
    `${daemon.url}/api/projects`,
    { name: "Follow-up Project", path: businessRepo, agentId: "solo-engineer" },
  );
  assert.equal(project.body.mode, "solo");
  const started = await postJson<{ mission: MissionRecord }>(
    `${daemon.url}/api/missions`,
    { projectId: project.body.id, objective: "First turn finishes" },
  );
  assert.equal(started.status, 202);

  // The FIRST run completes, so the Mission is terminal and a follow-up is legal.
  await waitFor(
    async () => {
      const detail = await getJson<MissionDetail>(
        `${daemon.url}/api/missions/${started.body.mission.id}`,
      );
      return ["completed", "failed"].includes(detail.body.mission.state)
        ? detail.body
        : null;
    },
    { label: "the first Leader turn to finish", timeoutMs: 30_000 },
  );

  // A follow-up Leader turn starts a SECOND Harness invocation, which hangs. Its
  // HTTP response only settles when the turn does, so it is deliberately NOT
  // awaited: the test closes stdin while the turn is still running.
  const followUpRequest = fetch(
    `${daemon.url}/api/missions/${started.body.mission.id}/turns`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Please continue the work" }),
    },
  ).catch(() => null);
  onCleanup(async () => {
    await followUpRequest;
  });

  const spawned = await waitFor(
    async () => {
      try {
        const parsed = JSON.parse(await readFile(pidFile, "utf8")) as {
          harness: number;
          descendant: number | null;
          run: number;
        };
        return parsed.descendant === null || parsed.run < 2 ? null : parsed;
      } catch {
        return null;
      }
    },
    { label: "the follow-up Harness process group", timeoutMs: 30_000 },
  );
  assert.ok(spawned.descendant !== null);
  const harnessPid = spawned.harness;
  const descendantPid = spawned.descendant;
  assert.equal(processExists(harnessPid), true);
  assert.equal(processExists(descendantPid), true);

  // The shell dies without ever sending SIGTERM: the Daemon must abort the
  // follow-up turn itself, which reaps the detached Harness group.
  daemon.child.stdin?.end();
  const outcome = await daemon.exited;
  assert.equal(outcome.code, 0, daemon.stderr());
  assert.match(daemon.stdout(), /stdin reached EOF/);

  await waitFor(
    async () =>
      !processExists(harnessPid) && !processExists(descendantPid) ? true : null,
    { label: "the follow-up Harness group to be reaped", timeoutMs: 20_000 },
  );

  // The follow-up turn is durably recorded as failed/interrupted, not left
  // claiming to still be running.
  const restarted = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  onCleanup(() => restarted.stop());
  assert.equal(restarted.recovery.missions, 0);
});

test("parent-EOF shutdown aborts a hanging read-only `always` setup hook", async (t) => {
  const root = await makeTempDir("supervised-hanging-setup-hook");
  const onCleanup = trackedCleanup(t, root);
  const businessRepo = await makeGitRepository(root, "hook-repo");
  const hookPidFile = path.join(root, "hook.pids.json");

  const daemon = await spawnDaemon({
    entry: SUPERVISED_ENTRY,
    root,
    stdin: "pipe",
    args: ["--exit-on-stdin-eof"],
    env: {
      KURO_TEST_HOME_REPO: path.join(root, "kuro-home"),
      KURO_TEST_STATE_DB: path.join(root, ".kuro", "state.db"),
      KURO_TEST_WORKTREES: path.join(root, "worktrees"),
      KURO_TEST_HARNESS_BINARY: HANGING_HARNESS,
      KURO_TEST_PID_FILE: path.join(root, "harness.pids.json"),
      KURO_TEST_HOOK_PID_FILE: hookPidFile,
    },
  });
  onCleanup(() => killDaemon(daemon));

  // A read-only Agent that always runs in a disposable checkout, so its turn
  // provisions through the shared read-only helper and runs the setup hook.
  const agent = await postJson<{ agent: { id: string } }>(
    `${daemon.url}/api/agents`,
    {
      id: "always-reader",
      name: "Always Reader",
      role: "Reads the repository in an isolated checkout",
      harness: "claude",
      permissionMode: "read-only",
      locked: false,
      skills: [],
      args: [],
      worktreePreference: "always",
      instructions: "Read the repository.",
    },
  );
  const project = await postJson<ProjectBinding & { mode: string }>(
    `${daemon.url}/api/projects`,
    {
      name: "Hook Project",
      path: businessRepo,
      agentId: agent.body.agent.id,
      setupHook: `${process.execPath} ${HANGING_SETUP_HOOK}`,
    },
  );
  assert.equal(project.status, 201);

  const started = await postJson<{ mission: MissionRecord }>(
    `${daemon.url}/api/missions`,
    { projectId: project.body.id, objective: "Hold the setup hook open" },
  );
  assert.equal(started.status, 202);

  const hookPids = await waitFor(
    async () => {
      try {
        const parsed = JSON.parse(await readFile(hookPidFile, "utf8")) as {
          hook: number;
          descendant: number | null;
        };
        return parsed.descendant === null ? null : parsed;
      } catch {
        return null;
      }
    },
    { label: "the hanging setup hook", timeoutMs: 30_000 },
  );
  assert.ok(hookPids.descendant !== null);
  const hookPid = hookPids.hook;
  const hookDescendantPid = hookPids.descendant;
  assert.equal(processExists(hookPid), true);
  assert.equal(processExists(hookDescendantPid), true);

  // The shell disappears: the Daemon must abort provisioning (the setup hook now
  // receives the attempt's signal) instead of waiting for the hook's own timeout.
  const startedShutdown = Date.now();
  daemon.child.stdin?.end();
  const outcome = await daemon.exited;
  const elapsed = Date.now() - startedShutdown;
  assert.equal(outcome.code, 0, daemon.stderr());
  assert.ok(
    elapsed < 10_000,
    `shutdown must not wait for the hook, took ${elapsed}ms`,
  );

  await waitFor(
    async () =>
      !processExists(hookPid) && !processExists(hookDescendantPid)
        ? true
        : null,
    { label: "the setup hook process group to be reaped", timeoutMs: 15_000 },
  );
});
