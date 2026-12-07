import assert from "node:assert/strict";
import test from "node:test";
import {
  detectElectronShell,
  resolveHostBridge,
  validateHostConnection,
  type HostDaemonConnection,
  type KuroDesktopGlobal,
} from "../src/client/hostBridge.ts";
import { bootstrapKuroClient } from "../src/client/bootstrap.ts";
import { DEFAULT_DAEMON_URL } from "../src/client/api.ts";

/**
 * The Electron bridge (`control-plane.md` §8.1).
 *
 * These tests cover the exact seam the preload script exposes, without needing
 * Electron or a window: a browser must keep working, a shell that returns
 * nothing must degrade safely, and a valid connection must reach the API client
 * with the human control token held in memory only.
 */

const CONNECTION: HostDaemonConnection = {
  url: "http://127.0.0.1:51234",
  controlToken: "shell-provided-token",
  pid: 4242,
  stateDbPath: "/Users/dev/.kuro/state.db",
};

function fakeShell(answers: {
  connection?: unknown;
  status?: unknown;
  directory?: string | null;
  openResult?: string;
  fail?: string;
}): { shell: KuroDesktopGlobal; calls: string[] } {
  const calls: string[] = [];
  const shell: KuroDesktopGlobal = {
    async getDaemonConnection() {
      calls.push("connection");
      if (answers.fail !== undefined) throw new Error(answers.fail);
      return answers.connection ?? null;
    },
    async getDaemonStatus() {
      calls.push("status");
      if (answers.fail !== undefined) throw new Error(answers.fail);
      return answers.status ?? null;
    },
    async selectDirectory() {
      calls.push("select-directory");
      return answers.directory ?? null;
    },
    async openPath(path: string) {
      calls.push(`open-path:${path}`);
      return answers.openResult ?? "";
    },
  };
  return { shell, calls };
}

function withGlobalShell(shell: unknown): () => void {
  const scope = globalThis as { kuroDesktop?: unknown };
  const previous = scope.kuroDesktop;
  scope.kuroDesktop = shell;
  return () => {
    if (previous === undefined) delete scope.kuroDesktop;
    else scope.kuroDesktop = previous;
  };
}

test("a plain browser has no Electron bridge and every native affordance is inert", async () => {
  assert.equal(detectElectronShell(), false);
  const bridge = resolveHostBridge({
    isShell: () => false,
    warn: () => assert.fail("a browser must not warn about a missing shell"),
  });
  assert.equal(bridge.kind, "browser");
  assert.equal(await bridge.connect(), null);
  assert.equal(await bridge.status(), null);
  assert.equal(await bridge.selectDirectory(), null);
  assert.equal(await bridge.openPath("/tmp"), false);
  assert.equal(bridge.lastError(), null);
});

test("only a real preload bridge counts as the Electron shell", () => {
  const incomplete = withGlobalShell({ getDaemonStatus: async () => null });
  try {
    assert.equal(detectElectronShell(), false);
    assert.equal(resolveHostBridge({ warn: () => {} }).kind, "browser");
  } finally {
    incomplete();
  }

  const { shell } = fakeShell({ connection: CONNECTION });
  const cleanup = withGlobalShell(shell);
  try {
    assert.equal(detectElectronShell(), true);
    assert.equal(resolveHostBridge({ warn: () => {} }).kind, "electron");
  } finally {
    cleanup();
  }
  assert.equal(detectElectronShell(), false);
});

test("the shell connection becomes the client's base URL and in-memory token", async () => {
  const { shell, calls } = fakeShell({ connection: CONNECTION });
  const bridge = resolveHostBridge({ shell, warn: () => {} });
  assert.equal(bridge.kind, "electron");

  const bootstrapped = await bootstrapKuroClient({ bridge });
  assert.deepEqual(calls, ["connection"]);
  assert.deepEqual(bootstrapped.connection, CONNECTION);
  assert.equal(bootstrapped.shellError, null);
  assert.equal(bootstrapped.api.baseUrl, CONNECTION.url);
  assert.equal(bootstrapped.api.hasControlToken, true);
  assert.equal(bootstrapped.api.getControlToken(), "shell-provided-token");
  assert.equal(bootstrapped.ws.lastSeq, 0);
  assert.equal(bootstrapped.ws.status, "disconnected");
});

test("a malformed connection is refused before it can carry the token", () => {
  assert.equal(validateHostConnection(null), null);
  assert.equal(validateHostConnection("nope"), null);
  assert.deepEqual(validateHostConnection(CONNECTION), CONNECTION);

  const cases: unknown[] = [
    { ...CONNECTION, url: "https://example.com" },
    { ...CONNECTION, url: "http://localhost:4317/" },
    { ...CONNECTION, url: "https://127.0.0.1:4317" },
    { ...CONNECTION, url: "http://192.168.1.5:4317" },
    { ...CONNECTION, url: "not a url" },
    { ...CONNECTION, controlToken: "   " },
    { ...CONNECTION, controlToken: 7 },
  ];
  for (const candidate of cases) {
    assert.equal(validateHostConnection(candidate), null, JSON.stringify(candidate));
  }

  // Literal loopback v6 is accepted explicitly.
  assert.deepEqual(validateHostConnection({ ...CONNECTION, url: "http://[::1]:4317" }), {
    ...CONNECTION,
    url: "http://[::1]:4317",
  });
  // Missing optional fields degrade to empty values, never throw.
  assert.deepEqual(
    validateHostConnection({ url: CONNECTION.url, controlToken: "t" }),
    { url: CONNECTION.url, controlToken: "t", pid: 0, stateDbPath: "" },
  );
});

test("the shell startup error is surfaced verbatim, never swallowed", async () => {
  const failed = resolveHostBridge({
    shell: fakeShell({
      status: {
        running: false,
        pid: null,
        url: null,
        error: "Kuro Daemon entry not found: dist-electron/daemon/main.mjs",
      },
    }).shell,
    warn: () => {},
  });
  const bootstrapped = await bootstrapKuroClient({ bridge: failed });
  assert.equal(bootstrapped.connection, null);
  assert.match(bootstrapped.shellError ?? "", /entry not found/);
  assert.equal(bootstrapped.api.baseUrl, DEFAULT_DAEMON_URL);
  assert.equal(bootstrapped.api.hasControlToken, false);

  // Unusable IPC details fall back to a generic explanation.
  const unusable = resolveHostBridge({
    shell: fakeShell({ connection: { url: "https://evil.example", controlToken: "x" } }).shell,
    warn: () => {},
  });
  const empty = await bootstrapKuroClient({ bridge: unusable });
  assert.match(empty.shellError ?? "", /unusable Daemon connection details/);

  // A bridge that throws during connect is reported, not rethrown.
  const throwing = resolveHostBridge({
    shell: fakeShell({ fail: "ipc exploded" }).shell,
    warn: () => {},
  });
  const crashed = await bootstrapKuroClient({ bridge: throwing });
  assert.match(crashed.shellError ?? "", /ipc exploded/);
  assert.equal(crashed.api.baseUrl, DEFAULT_DAEMON_URL);
});

test("selectDirectory and openPath pass through to the shell", async () => {
  const { shell, calls } = fakeShell({ connection: CONNECTION, directory: "/repo/kuro" });
  const bridge = resolveHostBridge({ shell, warn: () => {} });
  assert.equal(await bridge.selectDirectory(), "/repo/kuro");
  assert.equal(await bridge.openPath("/repo/kuro"), true);
  assert.deepEqual(calls, ["select-directory", "open-path:/repo/kuro"]);

  // An empty path never reaches the OS handler.
  assert.equal(await bridge.openPath("   "), false);

  const failing = resolveHostBridge({
    shell: fakeShell({ openResult: "no such file" }).shell,
    warn: () => {},
  });
  assert.equal(await failing.openPath("/nope"), false);

  const cancelled = resolveHostBridge({
    shell: fakeShell({ directory: null }).shell,
    warn: () => {},
  });
  assert.equal(await cancelled.selectDirectory(), null);
});
