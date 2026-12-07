import assert from "node:assert/strict";
import test from "node:test";
import {
  ApiError,
  DEFAULT_DAEMON_URL,
  createKuroApiClient,
  resolveDaemonBaseUrl,
} from "../src/client/api.ts";

/**
 * The HTTP client must mirror `apps/daemon/src/transport/http/*` verbatim
 * (`control-plane.md` §6.1). A wrong path, method, or envelope is an immediate
 * 404/400 in the real app, so every route is asserted here against a fake
 * `fetch` rather than against a live Daemon.
 */

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface ScriptedResponse {
  status?: number;
  body?: unknown;
  text?: string;
}

function mockFetch(script: ScriptedResponse[] = []) {
  const calls: RecordedCall[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body,
    });
    const next = script.shift() ?? { status: 200, body: {} };
    const status = next.status ?? 200;
    const text =
      next.text ?? (next.body === undefined ? "" : JSON.stringify(next.body));
    return new Response(text.length > 0 ? text : null, {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

const THREAD = {
  id: "thr_1",
  projectId: "prj_1",
  title: "Thread",
};

test("every REST read hits the Daemon's exact path and unwraps its envelope", async () => {
  const { calls, impl } = mockFetch([
    { body: { status: "ok", stateDbPath: "/tmp/state.db", latestSeq: 7 } },
    { body: { harnesses: [{ id: "claude" }] } },
    { body: { projects: [{ id: "prj_1" }] } },
    { body: { threads: [THREAD] } },
    { body: { thread: THREAD, items: [], subtasks: [], checkpoints: [], pendingPermissions: [] } },
    { body: { diff: { branch: "main", baseCommit: null, hasUncommitted: false, hasCommits: false, files: [] } } },
    {
      body: {
        requests: [
          { id: "req_1", threadId: "thr_1", state: "pending" },
          { id: "req_0", threadId: "thr_1", state: "allowed" },
        ],
      },
    },
  ]);
  const api = createKuroApiClient({ baseUrl: "http://127.0.0.1:4444", fetchImpl: impl });

  assert.deepEqual(await api.health(), {
    status: "ok",
    stateDbPath: "/tmp/state.db",
    latestSeq: 7,
  });
  assert.deepEqual(await api.listHarnesses(), [{ id: "claude" }]);
  assert.deepEqual(await api.listProjects(), [{ id: "prj_1" }]);
  assert.deepEqual(await api.listThreads(), [THREAD]);
  assert.deepEqual((await api.getThreadDetail("thr_1")).thread, THREAD);
  assert.deepEqual((await api.getThreadDiff("thr_1")).files, []);
  const permissions = await api.listPermissions();
  assert.equal(permissions.requests.length, 2);
  // Only `pending` requests drive the UI badge.
  assert.deepEqual(
    permissions.pending.map((entry) => entry.id),
    ["req_1"],
  );

  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.url.replace("http://127.0.0.1:4444", "")}`),
    [
      "GET /health",
      "GET /api/harnesses",
      "GET /api/projects",
      "GET /api/threads",
      "GET /api/threads/thr_1",
      "GET /api/threads/thr_1/diff",
      "GET /api/permissions",
    ],
  );
  // A locked client (no token) carries no authority on any request.
  assert.ok(calls.every((call) => call.headers["authorization"] === undefined));

  await api.listThreads("prj_1");
  assert.equal(calls.at(-1)?.url, "http://127.0.0.1:4444/api/threads?projectId=prj_1");

  // An unlocked client authorizes its reads too, because every `/api/*` route
  // (including `GET /api/projects`) is behind the control token.
  const locked = createKuroApiClient({
    baseUrl: "http://127.0.0.1:4444",
    controlToken: "human-token",
    fetchImpl: impl,
  });
  await locked.listProjects();
  assert.equal(calls.at(-1)?.headers["authorization"], "Bearer human-token");
});

test("every REST write uses the exact method, path, and JSON body", async () => {
  const { calls, impl } = mockFetch([
    { status: 201, body: { project: { id: "prj_1" } } },
    { body: { project: { id: "prj_1", name: "Renamed" } } },
    { status: 204 },
    { status: 201, body: { thread: THREAD } },
    { body: { thread: THREAD } },
    { body: { thread: THREAD } },
    { body: { thread: THREAD } },
    { body: { thread: THREAD } },
    { status: 204 },
    { body: { diff: { files: [] } } },
    { body: { checkpoint: { id: "cp_1" }, diff: { files: [] } } },
    { body: { request: { id: "req_1", state: "allowed" } } },
  ]);
  const api = createKuroApiClient({
    baseUrl: "http://127.0.0.1:4444/",
    controlToken: "human-token",
    fetchImpl: impl,
  });

  await api.createProject({ name: "Kuro", path: "/repo/kuro" });
  await api.updateProject("prj_1", { name: "Renamed" });
  await api.deleteProject("prj_1");
  await api.createThread({
    projectId: "prj_1",
    workspaceMode: "worktree",
    permissionMode: "workspace-write",
  });
  await api.updateThreadConfig("thr_1", { harnessId: "codex", model: null });
  await api.sendMessage("thr_1", { message: "hello", mode: "queue" });
  await api.interruptThread("thr_1");
  await api.acceptThread("thr_1", { strategy: "merge", note: "ship it" });
  await api.deleteThread("thr_1");
  await api.revertThreadFile("thr_1", "src/a.ts");
  await api.restoreCheckpoint("thr_1", "cp_1");
  await api.decidePermission("req_1", { decision: "allow", note: "ok" });

  const summary = calls.map((call) => ({
    method: call.method,
    path: call.url.replace("http://127.0.0.1:4444", ""),
    body: call.body,
  }));

  assert.deepEqual(summary, [
    { method: "POST", path: "/api/projects", body: { name: "Kuro", path: "/repo/kuro" } },
    {
      method: "PATCH",
      path: "/api/projects/prj_1",
      body: { name: "Renamed" },
    },
    { method: "DELETE", path: "/api/projects/prj_1", body: undefined },
    {
      method: "POST",
      path: "/api/threads",
      body: {
        projectId: "prj_1",
        workspaceMode: "worktree",
        permissionMode: "workspace-write",
      },
    },
    {
      method: "PATCH",
      path: "/api/threads/thr_1/config",
      body: { harnessId: "codex", model: null },
    },
    {
      method: "POST",
      path: "/api/threads/thr_1/messages",
      body: { message: "hello", mode: "queue" },
    },
    { method: "POST", path: "/api/threads/thr_1/interrupt", body: undefined },
    {
      method: "POST",
      path: "/api/threads/thr_1/accept",
      body: { strategy: "merge", note: "ship it" },
    },
    { method: "DELETE", path: "/api/threads/thr_1", body: undefined },
    {
      method: "POST",
      path: "/api/threads/thr_1/revert-file",
      body: { path: "src/a.ts" },
    },
    {
      method: "POST",
      path: "/api/threads/thr_1/checkpoints/cp_1/restore",
      body: undefined,
    },
    {
      method: "POST",
      path: "/api/permissions/req_1/decide",
      body: { decision: "allow", note: "ok" },
    },
  ]);

  // An unlocked client attaches human authority to EVERY request: the Daemon
  // authenticates the whole `/api/*` surface, not just delivery.
  assert.ok(
    calls.every((call) => call.headers["authorization"] === "Bearer human-token"),
  );
});

test("cancelSubtask posts to the one sub-task cancel route and unwraps the record", async () => {
  const subtask = {
    id: "sub 1",
    batchId: "batch_1",
    threadId: "thr 1",
    idempotencyKey: null,
    agentLabel: "explorer",
    harnessId: "claude",
    objective: "find the bug",
    writeScope: [],
    runVerify: false,
    state: "cancelled",
    outcome: null,
    error: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:09.000Z",
  };
  const { calls, impl } = mockFetch([{ body: { subtask } }]);
  const api = createKuroApiClient({ baseUrl: "http://127.0.0.1:4444", fetchImpl: impl });

  assert.deepEqual(await api.cancelSubtask("thr 1", "sub 1"), subtask);
  assert.deepEqual(
    calls.map((call) => ({
      method: call.method,
      path: call.url.replace("http://127.0.0.1:4444", ""),
      body: call.body,
    })),
    [
      {
        method: "POST",
        path: "/api/threads/thr%201/subtasks/sub%201/cancel",
        body: undefined,
      },
    ],
  );
  // A locked client (no token) carries no authority, even for a cancel.
  assert.equal(calls[0]?.headers["authorization"], undefined);
});

test("the control token is held in memory, exposed, and clearable", () => {
  const api = createKuroApiClient({
    baseUrl: "http://127.0.0.1:4444",
    fetchImpl: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
  });
  assert.equal(api.hasControlToken, false);
  assert.equal(api.getControlToken(), null);
  api.setControlToken("  abc  ");
  assert.equal(api.hasControlToken, true);
  assert.equal(api.getControlToken(), "abc");
  api.setControlToken("   ");
  assert.equal(api.hasControlToken, false);
  api.setControlToken(null);
  assert.equal(api.getControlToken(), null);
});

test("a Daemon error envelope becomes a typed ApiError with its issues", async () => {
  const { impl } = mockFetch([
    {
      status: 400,
      body: {
        error: {
          code: "validation_error",
          message: "Request body failed validation",
          issues: [{ path: "message", message: "Too small" }],
        },
      },
    },
  ]);
  const api = createKuroApiClient({ baseUrl: "http://127.0.0.1:4444", fetchImpl: impl });
  await assert.rejects(
    () => api.sendMessage("thr_1", { message: "x", mode: "queue" }),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "validation_error");
      assert.equal(error.message, "Request body failed validation");
      assert.deepEqual(error.issues, [{ path: "message", message: "Too small" }]);
      return true;
    },
  );
});

test("a non-JSON failure still produces a useful ApiError", async () => {
  const { impl } = mockFetch([{ status: 503, text: "<html>down</html>" }]);
  const api = createKuroApiClient({ baseUrl: "http://127.0.0.1:4444", fetchImpl: impl });
  await assert.rejects(
    () => api.health(),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 503);
      assert.equal(error.code, "request_failed");
      return true;
    },
  );
});

test("without a configured URL the client falls back to the literal loopback default", () => {
  assert.equal(resolveDaemonBaseUrl(), DEFAULT_DAEMON_URL);
  const api = createKuroApiClient({ fetchImpl: (async () => new Response(null)) as unknown as typeof fetch });
  assert.equal(api.baseUrl, DEFAULT_DAEMON_URL);
});

test("the checkout routes mirror the Daemon's files/file/branches paths", async () => {
  const tree = {
    root: "/repo/kuro",
    truncated: false,
    entries: [
      { path: "src", name: "src", kind: "dir" },
      { path: "src/a.ts", name: "a.ts", kind: "file", sizeBytes: 12 },
    ],
  };
  const file = {
    path: "src/a.ts",
    content: "const a = 1;\n",
    sizeBytes: 13,
    truncated: false,
    binary: false,
  };
  const branches = { current: "main", branches: ["main", "feature/x"] };
  const { calls, impl } = mockFetch([
    { body: { tree } },
    { body: { file } },
    { body: branches },
  ]);
  const api = createKuroApiClient({ baseUrl: "http://127.0.0.1:4444", fetchImpl: impl });

  assert.deepEqual(await api.listThreadFiles("thr 1"), tree);
  assert.deepEqual(await api.readThreadFile("thr 1", "src/a b.ts"), file);
  assert.deepEqual(await api.listProjectBranches("prj 1"), branches);

  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.url.replace("http://127.0.0.1:4444", "")}`),
    [
      "GET /api/threads/thr%201/files",
      "GET /api/threads/thr%201/file?path=src%2Fa%20b.ts",
      "GET /api/projects/prj%201/branches",
    ],
  );
  assert.ok(calls.every((call) => call.headers["authorization"] === undefined));
});

test("createThread forwards baseBranch when the caller picked one", async () => {
  const { calls, impl } = mockFetch([{ status: 201, body: { thread: THREAD } }]);
  const api = createKuroApiClient({ baseUrl: "http://127.0.0.1:4444", fetchImpl: impl });

  await api.createThread({
    projectId: "prj_1",
    workspaceMode: "worktree",
    permissionMode: "workspace-write",
    baseBranch: "feature/x",
    harnessId: "codex",
    title: "Ship it",
  });

  assert.deepEqual(calls.at(-1)?.body, {
    projectId: "prj_1",
    workspaceMode: "worktree",
    permissionMode: "workspace-write",
    baseBranch: "feature/x",
    harnessId: "codex",
    title: "Ship it",
  });
});
