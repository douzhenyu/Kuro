import assert from "node:assert/strict";
import path from "node:path";
import { createServer } from "node:net";
import test, { type TestContext } from "node:test";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { DaemonShuttingDownError } from "../src/missionRunner.ts";
import {
  assertMissionSequence,
  freePort,
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  readMissionSse,
  removeDir,
  repositoryFingerprint,
  runGit,
  settleWithin,
} from "./helpers.ts";

async function setup(t: TestContext) {
  const root = await makeTempDir("http");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root);
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());
  const address = await daemon.start();
  return { root, daemon, businessRepo, url: address.url };
}

test("registering a local Git repository as a Project returns a Zod-validated binding over HTTP and persists it in the Home Repo", async (t) => {
  const { daemon, businessRepo, url } = await setup(t);
  const target = await runGit(businessRepo, ["rev-parse", "--show-toplevel"]);
  const businessBefore = await repositoryFingerprint(businessRepo);

  const created = await postJson<{
    id: string;
    name: string;
    path: string;
    mode: string;
    leader: string;
    squad: string;
  }>(`${url}/api/projects`, { name: "Checkout Service", path: businessRepo });

  assert.equal(created.status, 201);
  assert.match(created.body.id, /^[0-9a-f-]{36}$/);
  assert.equal(created.body.name, "Checkout Service");
  assert.equal(created.body.path, target);
  assert.equal(created.body.mode, "solo");
  assert.equal(created.body.leader, "solo-engineer");
  assert.match(created.body.squad, /^squad-/);

  const listed = await getJson<{ projects: { id: string }[] }>(
    `${url}/api/projects`,
  );
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.body.projects.map((project) => project.id),
    [created.body.id],
  );

  const fetched = await getJson<{ id: string }>(
    `${url}/api/projects/${created.body.id}`,
  );
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.id, created.body.id);

  const missing = await getJson<{ error: { code: string } }>(
    `${url}/api/projects/does-not-exist`,
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "project_not_found");

  // Persisted in the Git-backed Home Repo, not in the business repo.
  const homeProject = await daemon.homeRepo.findProject(created.body.id);
  assert.ok(homeProject);
  assert.equal(homeProject.path, target);
  assert.equal(
    await runGit(daemon.paths.homeRepoPath, ["status", "--porcelain"]),
    "",
  );
  const status = await runGit(daemon.paths.homeRepoPath, [
    "log",
    "--oneline",
    "--grep",
    "Checkout Service",
  ]);
  assert.match(status, /register project/);

  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "registering a Project must not modify the target repository",
  );
});

test("a Project path whose repository name ends in a space survives HTTP validation verbatim", async (t) => {
  const { daemon, url } = await setup(t);
  const root = await makeTempDir("http-trailing-space");
  t.after(() => removeDir(root));
  const nameWithTrailingSpace = "repo-with-space ";
  const businessRepo = await makeGitRepository(root, nameWithTrailingSpace);

  const created = await postJson<{ id: string; path: string }>(
    `${url}/api/projects`,
    { name: "Spaced Repository", path: businessRepo },
  );

  assert.equal(created.status, 201);
  assert.equal(
    path.basename(created.body.path),
    nameWithTrailingSpace,
    "the request path must be persisted byte-for-byte, trailing space included",
  );
  const persisted = await daemon.homeRepo.findProject(created.body.id);
  assert.ok(persisted);
  assert.equal(
    persisted.path,
    created.body.path,
    "the committed Project binding must keep the trailing space",
  );
  assert.equal(path.basename(persisted.path), nameWithTrailingSpace);
});

test("a non-loopback Origin cannot register a Project or mutate API state", async (t) => {
  const { daemon, businessRepo, url } = await setup(t);
  const headBefore = await daemon.homeRepo.headCommit();

  const register = (origin: string): Promise<Response> =>
    fetch(`${url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        name: "Cross Origin Project",
        path: businessRepo,
        setupHook: "touch pwned-by-the-browser",
      }),
    });

  const foreign = await register("https://evil.example");
  assert.equal(foreign.status, 403);
  const body = (await foreign.json()) as { error: { code: string } };
  assert.equal(body.error.code, "forbidden_origin");
  assert.equal(
    await daemon.homeRepo.headCommit(),
    headBefore,
    "a rejected cross-origin request must write nothing",
  );

  // The Desktop app's own dev origin is a trusted caller.
  const loopback = await register("http://localhost:1420");
  assert.equal(loopback.status, 201);
  const created = (await loopback.json()) as { id: string };
  assert.equal(
    (await daemon.homeRepo.findProject(created.id))?.setupHook,
    "touch pwned-by-the-browser",
    "loopback callers may register a setup hook",
  );
});

test("invalid Project registrations are rejected before any Home Repo write", async (t) => {
  const { daemon, businessRepo, url } = await setup(t);
  const headBefore = await daemon.homeRepo.headCommit();

  const invalid = await postJson<{
    error: { code: string; issues?: { path: string }[] };
  }>(`${url}/api/projects`, { name: "" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, "validation_error");
  assert.ok(invalid.body.error.issues?.some((issue) => issue.path === "name"));
  assert.ok(invalid.body.error.issues?.some((issue) => issue.path === "path"));

  const notGit = await postJson<{ error: { code: string } }>(
    `${url}/api/projects`,
    { name: "No Git", path: path.dirname(businessRepo) },
  );
  assert.equal(notGit.status, 400);
  assert.equal(notGit.body.error.code, "project_not_repository");

  const unknownAgent = await postJson<{ error: { code: string } }>(
    `${url}/api/projects`,
    { name: "Unknown Agent", path: businessRepo, agentId: "ghost" },
  );
  assert.equal(unknownAgent.status, 400);
  assert.equal(unknownAgent.body.error.code, "unknown_agent");

  assert.equal(await daemon.homeRepo.headCommit(), headBefore);
  assert.equal(
    await runGit(daemon.paths.homeRepoPath, ["status", "--porcelain"]),
    "",
  );
});

test("the HTTP surface exposes health, Home Repo assets, and discovered Harness capabilities", async (t) => {
  const { url } = await setup(t);

  const health = await getJson<{
    status: string;
    homeHeadCommit: string;
    stateDbPath: string;
  }>(`${url}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "ok");
  assert.match(health.body.homeHeadCommit, /^[0-9a-f]{40}$/);
  assert.match(health.body.stateDbPath, /state\.db$/);

  const snapshot = await getJson<{
    habits: unknown[];
    agents: unknown[];
    squads: unknown[];
    projects: unknown[];
  }>(`${url}/api/home-repo`);
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.habits.length, 3);
  assert.equal(snapshot.body.agents.length, 4);
  assert.equal(snapshot.body.squads.length, 1);
  assert.deepEqual(snapshot.body.projects, []);

  const harnesses = await getJson<{
    harnesses: {
      id: string;
      installed: boolean;
      version: string | null;
      capabilities: Record<string, boolean>;
    }[];
  }>(`${url}/api/harnesses`);
  assert.equal(harnesses.status, 200);
  assert.deepEqual(
    harnesses.body.harnesses.map((harness) => harness.id),
    ["claude", "codex", "opencode", "pi"],
  );
  for (const harness of harnesses.body.harnesses) {
    assert.equal(Object.keys(harness.capabilities).length, 8);
    assert.equal(typeof harness.capabilities.streaming, "boolean");
    assert.equal(typeof harness.capabilities.mcpTools, "boolean");
  }
});

test("SSE replay and live events are delivered in strictly monotonic sequence order", async (t) => {
  const { daemon, url } = await setup(t);
  const mission = daemon.store.createMission({
    id: "mission-sse-order",
    projectId: "project-sse-order",
    objective: "Prove replay ordering",
    mode: "solo",
    squadId: "squad-sse-order",
    leaderAgentId: "solo-engineer",
  });

  for (let index = 0; index < 600; index += 1) {
    daemon.store.appendEvent({
      missionId: mission.id,
      type: "harness.output",
      payload: { index },
    });
  }

  const streamPromise = readMissionSse(
    `${url}/api/missions/${mission.id}/events?after=0`,
    30_000,
  );

  // Publish live events while the server is still replaying persisted history.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const liveSequences: number[] = [];
  for (let index = 0; index < 80; index += 1) {
    const event = daemon.store.appendEvent({
      missionId: mission.id,
      type: "harness.output",
      payload: { live: index },
    });
    liveSequences.push(event.sequence);
    daemon.bus.publish(event);
    if (index % 8 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }

  const terminal = daemon.store.appendEvent({
    missionId: mission.id,
    type: "mission.completed",
    payload: { summary: "ordering verified" },
  });
  liveSequences.push(terminal.sequence);
  daemon.bus.publish(terminal);

  const stream = await streamPromise;
  assertMissionSequence(stream.events);
  const sequences = stream.events.map((event) => event.sequence);
  assert.equal(
    new Set(sequences).size,
    sequences.length,
    "no event may be duplicated",
  );
  assert.equal(sequences.at(-1), terminal.sequence);
  for (const sequence of liveSequences) {
    assert.ok(
      sequences.includes(sequence),
      `live event ${sequence} must not be skipped`,
    );
  }
});

test("stopping the Daemon while start() is still binding never leaks a listener", async (t) => {
  const root = await makeTempDir("http-start-stop-race");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const port = await freePort();
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port,
    adapters: [new FakeHarnessAdapter()],
  });

  const starting = daemon.start();
  const outcome = settleWithin(starting, "a start() raced by stop()");
  await daemon.stop();
  const settled = await outcome;

  if ("error" in settled) {
    assert.ok(
      settled.error instanceof DaemonShuttingDownError,
      `a raced start() must report shutdown, got ${String(settled.error)}`,
    );
  } else {
    await assert.rejects(
      fetch(settled.value.url),
      "a start() that resolved before stop() returned must be closed by it",
    );
  }

  // A leaked HTTP server would keep the port bound after stop() resolved.
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", resolve);
  });
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  // A stopped Daemon never serves again, even though its port is free now.
  await assert.rejects(daemon.start(), DaemonShuttingDownError);
});

test("concurrent start() calls share one bound listener", async (t) => {
  const root = await makeTempDir("http-concurrent-start");
  t.after(() => removeDir(root));
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: await freePort(),
    adapters: [new FakeHarnessAdapter()],
  });

  // A second bind on the same port would fail with EADDRINUSE, so equal
  // addresses prove the two calls share one listener.
  const [first, second] = await Promise.all([daemon.start(), daemon.start()]);
  assert.deepEqual(second, first);

  const health = await getJson<{ status: string }>(`${first.url}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "ok");

  await daemon.stop();
  await assert.rejects(fetch(`${first.url}/health`));
});

test("a non-loopback Host header is rejected for DNS-rebinding defence while the Desktop origins stay trusted", async (t) => {
  const { url } = await setup(t);
  const { hostname, port } = new URL(url);

  // `fetch` derives Host from the URL, so a raw request is required to forge it
  // exactly as a rebound browser page would.
  const rawRequest = async (
    requestPath: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; allowOrigin: string | null; body: string }> => {
    const { request } = await import("node:http");
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: hostname,
          port: Number(port),
          path: requestPath,
          method: "GET",
          headers,
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            body += chunk;
          });
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              allowOrigin: (response.headers["access-control-allow-origin"] as
                | string
                | undefined) ?? null,
              body,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  };

  const rebound = await rawRequest("/api/agents", {
    host: "evil.example:4311",
  });
  assert.equal(rebound.status, 403);
  assert.equal(
    (JSON.parse(rebound.body) as { error: { code: string } }).error.code,
    "forbidden_host",
  );

  const reboundHealth = await rawRequest("/health", {
    host: "evil.example:4311",
  });
  assert.equal(reboundHealth.status, 403);

  const loopbackHost = await rawRequest("/health", {
    host: `127.0.0.1:${port}`,
  });
  assert.equal(loopbackHost.status, 200);

  // A hostile page on an unrelated loopback port is still not the Desktop app.
  const unrelatedLoopback = await rawRequest("/api/agents", {
    host: `127.0.0.1:${port}`,
    origin: "http://localhost:9999",
  });
  assert.equal(unrelatedLoopback.status, 403);
  assert.equal(
    (JSON.parse(unrelatedLoopback.body) as { error: { code: string } }).error.code,
    "forbidden_origin",
  );
  assert.equal(
    unrelatedLoopback.allowOrigin,
    null,
    "a rejected Origin must never receive an allow header",
  );

  const desktop = await rawRequest("/api/agents", {
    host: `127.0.0.1:${port}`,
    origin: "http://localhost:1420",
  });
  assert.equal(desktop.status, 200);
  assert.equal(desktop.allowOrigin, "http://localhost:1420");

  const tauri = await rawRequest("/api/agents", {
    host: `127.0.0.1:${port}`,
    origin: "tauri://localhost",
  });
  assert.equal(tauri.status, 200);
  assert.equal(tauri.allowOrigin, "tauri://localhost");
});

test("P2/S3: every IPv4 loopback Host (127.0.0.0/8) is accepted, a foreign Host is refused", async (t) => {
  const root = await makeTempDir("loopback-host");
  t.after(() => removeDir(root));
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());
  const address = await daemon.start();
  // The listener binds 127.0.0.1 here (127.0.0.2 is not assigned on every
  // host), and the forged `Host` header names a different loopback address.
  const live = await fetch(`${address.url}/health`);
  assert.equal(live.status, 200);
  assert.equal(((await live.json()) as { status: string }).status, "ok");

  const rawRequest = async (
    requestPath: string,
    host: string,
  ): Promise<{ status: number; body: string }> => {
    const { request } = await import("node:http");
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: address.port,
          path: requestPath,
          method: "GET",
          headers: { host },
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            body += chunk;
          });
          response.on("end", () =>
            resolve({ status: response.statusCode ?? 0, body }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  };

  for (const host of [
    `127.0.0.2:${address.port}`,
    `127.0.0.3:${address.port}`,
    "127.1.2.3",
    "localhost",
  ]) {
    assert.equal((await rawRequest("/health", host)).status, 200, host);
  }
  assert.equal(
    (await rawRequest("/api/home-repo", `127.0.0.2:${address.port}`)).status,
    200,
  );
  // The Commander MCP surface is behind the same guard: a loopback Host reaches
  // its own routing (404 for an unknown Mission), never `403 forbidden_host`.
  const mcp = await rawRequest(
    "/mcp/missions/does-not-exist",
    `127.0.0.2:${address.port}`,
  );
  assert.equal(mcp.status, 404);
  assert.doesNotMatch(mcp.body, /forbidden_host/);

  for (const host of [
    `evil.example:${address.port}`,
    "128.0.0.1",
    "127.999.0.1",
    "127.0.0.2.example.com",
  ]) {
    const response = await rawRequest("/health", host);
    assert.equal(response.status, 403, host);
    assert.equal(
      (JSON.parse(response.body) as { error: { code: string } }).error.code,
      "forbidden_host",
    );
  }
});
