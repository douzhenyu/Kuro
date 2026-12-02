import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { MissionRecord, ProjectBinding } from "@kuro/core";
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
      env: {
        ...process.env,
        KURO_HOME_REPO: path.join(options.root, "kuro-home"),
        KURO_STATE_DB: path.join(options.root, ".kuro", "state.db"),
        KURO_EXTERNAL_SKILLS_DIRS: path.join(options.root, "external-skills"),
        KURO_PORT: "0",
        // A deterministic baseline: no host MCP/origin configuration leaks in.
        KURO_ALLOWED_ORIGINS: "http://127.0.0.1:1420",
        ...options.env,
      },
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
  t.after(() => removeDir(root));
  // stdin is /dev/null here: headless mode must not depend on an open parent.
  const daemon = await spawnDaemon({ entry: DAEMON_ENTRY, root });
  t.after(() => {
    if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
      daemon.child.kill("SIGKILL");
    }
  });

  assert.match(daemon.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(daemon.ready.port > 0, true);
  assert.equal(daemon.ready.controlTokenPath, path.join(root, ".kuro", "control.token"));
  assert.match(daemon.stdout(), /Kuro Daemon listening on http/);
  assert.match(daemon.stdout(), /Control token file:/);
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
  t.after(() => restarted.stop());
  assert.equal(restarted.recovery.missions, 0);
});

test("headless Daemon ignores closed stdin unless --exit-on-stdin-eof opts in", async (t) => {
  const root = await makeTempDir("headless-stdin-closed");
  t.after(() => removeDir(root));
  // stdin is a pipe that is already closed by the test: a standalone Daemon must
  // keep serving (the flag is opt-in), which is what makes `node src/main.ts`
  // usable under a supervisor that redirects stdin from /dev/null.
  const daemon = await spawnDaemon({ entry: DAEMON_ENTRY, root, stdin: "pipe" });
  t.after(() => {
    if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
      daemon.child.kill("SIGKILL");
    }
  });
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
  t.after(() => removeDir(root));
  const daemon = await spawnDaemon({
    entry: DAEMON_ENTRY,
    root,
    stdin: "pipe",
    args: ["--exit-on-stdin-eof"],
  });
  t.after(() => {
    if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
      daemon.child.kill("SIGKILL");
    }
  });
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
  t.after(() => removeDir(root));
  // A stand-in for the Desktop shell: a live process that owns nothing else.
  const supervisor = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { stdio: "ignore" },
  );
  assert.ok(supervisor.pid !== undefined);
  t.after(() => {
    if (supervisor.exitCode === null && supervisor.signalCode === null) {
      supervisor.kill("SIGKILL");
    }
  });

  const daemon = await spawnDaemon({
    entry: DAEMON_ENTRY,
    root,
    args: ["--parent-pid", String(supervisor.pid), "--parent-poll-ms", "100"],
  });
  t.after(() => {
    if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
      daemon.child.kill("SIGKILL");
    }
  });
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
  t.after(() => removeDir(root));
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
  t.after(() => {
    if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
      daemon.child.kill("SIGKILL");
    }
  });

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
  t.after(() => restarted.stop());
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

test("an unknown Daemon option refuses to boot instead of silently dropping supervision", async () => {
  const root = await makeTempDir("bad-daemon-option");
  try {
    const child = spawn(process.execPath, [DAEMON_ENTRY, "--unknown-flag"], {
      cwd: path.join(import.meta.dirname, ".."),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = `${stderr}${chunk.toString()}`;
    });
    const [code] = await once(child, "exit");
    assert.equal(code, 2);
    assert.match(stderr, /Unknown Daemon option: --unknown-flag/);
  } finally {
    await removeDir(root);
  }
});

test("the ready handshake names the runtime store and token file the Daemon really uses", async (t) => {
  const root = await makeTempDir("handshake-paths");
  t.after(() => removeDir(root));
  const daemon = await spawnDaemon({ entry: DAEMON_ENTRY, root });
  t.after(() => {
    if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
      daemon.child.kill("SIGKILL");
    }
  });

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
