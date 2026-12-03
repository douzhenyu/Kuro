import assert from "node:assert/strict";
import test from "node:test";
import { bootstrapKuroApi } from "../src/lib/bootstrap.ts";
import {
  DAEMON_CONNECTION_COMMAND,
  DAEMON_STATUS_COMMAND,
  detectTauriShell,
  resolveHostBridge,
  validateHostConnection,
  type HostDaemonConnection,
} from "../src/lib/hostBridge.ts";
import { createKuroApiClient, DEFAULT_DAEMON_URL } from "../src/lib/api.ts";

/**
 * The Desktop Tauri bridge (ADR-0002, ADR-0014).
 *
 * These tests cover the exact seam the native shell uses, without needing Rust
 * or a webview: a plain browser must keep working, a shell that returns nothing
 * must degrade safely, and a valid connection must produce a client that carries
 * the human control token only in memory.
 */

const CONNECTION: HostDaemonConnection = {
  url: "http://127.0.0.1:51234",
  controlToken: "shell-provided-token",
  pid: 4242,
  homeRepoPath: "/Users/dev/kuro-home",
  stateDbPath: "/Users/dev/.kuro/state.db",
};

/** Records every IPC call and answers with the supplied script. */
function fakeShell(answers: Record<string, unknown | Error>) {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const bridge = resolveHostBridge({
    isShell: () => true,
    warn: () => {},
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      calls.push({ command, ...(args ? { args } : {}) });
      const answer = answers[command];
      if (answer instanceof Error) throw answer;
      return answer as T;
    },
  });
  return { bridge, calls };
}

test("a browser has no native shell and keeps the established default Daemon URL", async () => {
  const bridge = resolveHostBridge({
    isShell: () => false,
    warn: () => assert.fail("a browser must not warn about a missing shell"),
  });
  assert.equal(bridge.kind, "browser");
  assert.equal(await bridge.connect(), null);
  assert.equal(await bridge.status(), null);

  const { api, connection } = await bootstrapKuroApi({ bridge });
  assert.equal(connection, null);
  assert.equal(api.baseUrl, DEFAULT_DAEMON_URL);
  assert.equal(api.hasControlToken, false);
  // Nothing about the browser path knows or cares that Tauri exists.
  assert.equal(detectTauriShell(), false);
});

test("the shell connection becomes the client's base URL and in-memory token", async () => {
  const { bridge, calls } = fakeShell({
    [DAEMON_CONNECTION_COMMAND]: CONNECTION,
  });
  assert.equal(bridge.kind, "tauri");
  const { api, connection } = await bootstrapKuroApi({ bridge });

  assert.deepEqual(calls, [{ command: DAEMON_CONNECTION_COMMAND }]);
  assert.deepEqual(connection, CONNECTION);
  assert.equal(api.baseUrl, CONNECTION.url);
  assert.equal(api.hasControlToken, true);

  // The token only ever travels on a human-control call, never on a read.
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const recordingClient = createKuroApiClient({
    baseUrl: CONNECTION.url,
    controlToken: connection?.controlToken,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        headers: (init?.headers as Record<string, string> | undefined) ?? {},
      });
      return new Response(JSON.stringify({
        homeRepoPath: "/home", headCommit: null, rules: [], notesByProject: {},
        skills: [], agents: [], squads: [], projects: [],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
  });
  await recordingClient.getHomeSnapshot();
  assert.equal(requests[0]?.headers.authorization, undefined);
  assert.equal(requests[0]?.url, `${CONNECTION.url}/api/home`);
});

test("a failing or malformed shell never breaks the app or misroutes the token", async () => {
  const warnings: string[] = [];
  const failing = resolveHostBridge({
    isShell: () => true,
    warn: (message) => warnings.push(message),
    invoke: async () => {
      throw new Error("the Kuro Daemon is not running");
    },
  });
  assert.equal(await failing.connect(), null);
  assert.match(warnings[0] ?? "", /could not provide the Daemon connection/);

  // A non-loopback URL must never receive the human control token.
  assert.equal(
    validateHostConnection({ ...CONNECTION, url: "https://example.com" }),
    null,
  );
  assert.equal(
    validateHostConnection({ ...CONNECTION, controlToken: "   " }),
    null,
  );
  assert.equal(validateHostConnection(null), null);
  assert.equal(validateHostConnection("nope"), null);
  // A local http URL and a token are the minimum.
  assert.deepEqual(validateHostConnection(CONNECTION), CONNECTION);
  // Literal loopback only: `localhost` resolves through the name resolver and
  // could point at another machine, so it must never receive the token.
  assert.equal(
    validateHostConnection({ ...CONNECTION, url: "http://localhost:4317/" }),
    null,
  );
  assert.equal(
    validateHostConnection({ ...CONNECTION, url: "https://127.0.0.1:4317" }),
    null,
  );
  assert.deepEqual(
    validateHostConnection({ ...CONNECTION, url: "http://[::1]:4317" }),
    { ...CONNECTION, url: "http://[::1]:4317" },
  );

  const malformed = resolveHostBridge({
    isShell: () => true,
    warn: (message) => warnings.push(message),
    invoke: async () => ({ url: "https://evil.example", controlToken: "x" }),
  });
  assert.equal(await malformed.connect(), null);
  assert.match(warnings.at(-1) ?? "", /unusable Daemon connection/);

  // The app falls back to the default URL rather than failing to render, AND
  // reports the shell's own startup error so a packaged app is not just "empty".
  const { api, connection, shellError } = await bootstrapKuroApi({
    bridge: failing,
  });
  assert.equal(connection, null);
  assert.equal(api.baseUrl, DEFAULT_DAEMON_URL);
  assert.equal(api.hasControlToken, false);
  // The real reason is surfaced verbatim, not a generic fallback message.
  assert.match(shellError ?? "", /the Kuro Daemon is not running/);
});

test("bootstrap reports the shell startup error and never invents one in a browser", async () => {
  // The shell failed to spawn a Daemon: `daemon_status` carries the reason.
  const failedShell = resolveHostBridge({
    isShell: () => true,
    warn: () => {},
    invoke: async <T,>(command: string) => {
      if (command === DAEMON_STATUS_COMMAND) {
        return {
          running: false,
          pid: null,
          url: null,
          error: "Kuro Daemon bundle not found: run `pnpm stage:daemon`",
        } as T;
      }
      throw new Error("the Kuro Daemon is not running");
    },
  });
  const failed = await bootstrapKuroApi({ bridge: failedShell });
  assert.equal(failed.connection, null);
  assert.match(failed.shellError ?? "", /bundle not found/);
  // `connection === null` for a shell that provided nothing at all still reports
  // the generic reason rather than a silent fallback.
  const emptyShell = resolveHostBridge({
    isShell: () => true,
    warn: () => {},
    invoke: async () => null,
  });
  const empty = await bootstrapKuroApi({ bridge: emptyShell });
  assert.match(empty.shellError ?? "", /unusable Daemon connection details/);

  // A browser has no shell, so there is nothing to report and nothing to break.
  const browser = await bootstrapKuroApi({
    bridge: resolveHostBridge({ isShell: () => false }),
  });
  assert.equal(browser.shellError, null);

  // A bridge that throws during connect is reported, not rethrown.
  const throwing = resolveHostBridge({
    isShell: () => true,
    warn: () => {},
    invoke: async () => {
      throw new Error("ipc exploded");
    },
  });
  const crashed = await bootstrapKuroApi({ bridge: throwing });
  assert.match(crashed.shellError ?? "", /ipc exploded/);
  assert.equal(crashed.api.baseUrl, DEFAULT_DAEMON_URL);
});

test("daemon_status reports shell liveness without inventing a connection", async () => {
  const { bridge, calls } = fakeShell({
    [DAEMON_STATUS_COMMAND]: {
      running: true,
      pid: 4242,
      url: CONNECTION.url,
      error: null,
    },
  });
  assert.deepEqual(await bridge.status(), {
    running: true,
    pid: 4242,
    url: CONNECTION.url,
    error: null,
  });
  assert.deepEqual(calls, [{ command: DAEMON_STATUS_COMMAND }]);

  const broken = resolveHostBridge({
    isShell: () => true,
    warn: () => {},
    invoke: async () => {
      throw new Error("ipc unavailable");
    },
  });
  assert.equal(await broken.status(), null);
});

test("a connection is only reported when a real Tauri runtime is present", () => {
  const scope = globalThis as { __TAURI_INTERNALS__?: unknown };
  assert.equal("__TAURI_INTERNALS__" in scope, false);
  assert.equal(detectTauriShell(), false);
  scope.__TAURI_INTERNALS__ = { invoke: async () => undefined };
  try {
    assert.equal(detectTauriShell(), true);
    // Real detection is what routes the app through the shell bridge.
    assert.equal(resolveHostBridge({ warn: () => {} }).kind, "tauri");
  } finally {
    delete scope.__TAURI_INTERNALS__;
  }
  assert.equal(detectTauriShell(), false);
});
