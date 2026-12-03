import assert from "node:assert/strict";
import path from "node:path";
import { request as httpRequest } from "node:http";
import test, { type TestContext } from "node:test";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  freePort, getJson, makeGitRepository, makeTempDir, postJson, removeDir, runGit,
} from "./helpers.ts";

async function setup(t: TestContext) {
  const root = await makeTempDir("http");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: await freePort(),
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());
  const address = await daemon.start();
  return { root, daemon, businessRepo, url: address.url, port: address.port };
}

/** Sends a request with a caller-controlled `Host`, which `fetch` forbids. */
function withHost(port: number, route: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path: route, headers: { host } }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    request.on("error", reject);
    request.end();
  });
}

test("POST /api/projects registers a Git repository in the Home Repo", async (t) => {
  const { daemon, businessRepo, url } = await setup(t);
  const target = await runGit(businessRepo, ["rev-parse", "--show-toplevel"]);

  const created = await postJson<{ id: string; name: string; path: string; mode: string }>(
    `${url}/api/projects`, { name: "Checkout Service", path: businessRepo },
  );
  assert.equal(created.status, 201);
  assert.equal(created.body.name, "Checkout Service");
  assert.equal(created.body.path, target);
  assert.equal(created.body.mode, "solo");

  const home = await getJson<{ projects: { id: string }[] }>(`${url}/api/home`);
  assert.equal(home.status, 200);
  assert.deepEqual(home.body.projects.map((project) => project.id), [created.body.id]);
  assert.equal(await runGit(daemon.paths.homeRepoPath, ["status", "--porcelain"]), "");
  assert.match(await runGit(daemon.paths.homeRepoPath, ["log", "--oneline"]), /register "Checkout Service"/);
});

test("POST /api/agents creates an Agent and DELETE removes it", async (t) => {
  const { url } = await setup(t);
  const agent = {
    name: "UI Reviewer", role: "Reviews UI changes", harness: "claude", skills: [], permissionMode: "read-only",
    locked: false, args: [], worktreePreference: "never", instructions: "Review the diff.",
  };
  const created = await postJson<{ agent: { id: string } }>(`${url}/api/agents`, agent);
  assert.equal(created.status, 201);
  assert.equal(created.body.agent.id, "ui-reviewer");

  const duplicate = await postJson<{ error: { code: string } }>(`${url}/api/agents`, agent);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, "agent_exists");

  const removed = await fetch(`${url}/api/agents/ui-reviewer`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  const home = await getJson<{ agents: { id: string }[] }>(`${url}/api/home`);
  assert.equal(home.body.agents.some((entry) => entry.id === "ui-reviewer"), false);
});

test("the HTTP surface exposes health, the Home Repo snapshot, and Harness capabilities", async (t) => {
  const { daemon, url } = await setup(t);
  const health = await getJson<{ status: string; homeHeadCommit: string }>(`${url}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "ok");

  const harnesses = await getJson<{ harnesses: { id: string }[] }>(`${url}/api/harnesses`);
  assert.deepEqual(harnesses.body.harnesses.map((harness) => harness.id), ["claude", "codex", "opencode", "pi"]);

  const home = await getJson<{ homeRepoPath: string; agents: unknown[]; rules: unknown[] }>(`${url}/api/home`);
  assert.equal(home.body.homeRepoPath, daemon.paths.homeRepoPath);
  assert.ok(home.body.agents.length >= 4);
  assert.ok(home.body.rules.length >= 3);
});

test("a non-loopback Origin cannot mutate state; the Desktop origin can", async (t) => {
  const { daemon, businessRepo, url } = await setup(t);
  const headBefore = await daemon.homeStoreV2.head();
  const register = (origin: string): Promise<Response> =>
    fetch(`${url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ name: "Cross Origin", path: businessRepo }),
    });

  const foreign = await register("https://evil.example");
  assert.equal(foreign.status, 403);
  assert.equal(await daemon.homeStoreV2.head(), headBefore, "a rejected request writes nothing");

  const loopback = await register("http://localhost:1420");
  assert.equal(loopback.status, 201);
});

test("a non-loopback Host is refused (DNS-rebinding defence)", async (t) => {
  const { url, port } = await setup(t);
  assert.equal(await withHost(port, "/api/home", `evil.example:${port}`), 403);
  assert.equal(await withHost(port, "/health", `localhost:${port}`), 200);
  assert.ok(url.startsWith("http://127.0.0.1:"));
});

test("invalid Project registrations are rejected before any Home Repo write", async (t) => {
  const { daemon, businessRepo, url } = await setup(t);
  const headBefore = await daemon.homeStoreV2.head();

  const invalid = await postJson<{ error: { code: string; issues?: { path: string }[] } }>(
    `${url}/api/projects`, { name: "" },
  );
  assert.equal(invalid.status, 400);
  assert.ok(invalid.body.error.issues?.some((issue) => issue.path === "name"));

  const notGit = await postJson<{ error: { code: string } }>(
    `${url}/api/projects`, { name: "No Git", path: path.dirname(businessRepo) },
  );
  assert.equal(notGit.status, 400);
  assert.equal(notGit.body.error.code, "project_not_repository");
  assert.equal(await daemon.homeStoreV2.head(), headBefore);
});

test("permission decisions validate their body and 404 an unknown request", async (t) => {
  const { url } = await setup(t);
  const invalid = await postJson<{ error: { code: string } }>(
    `${url}/api/v2/permissions/unknown/decide`, { decision: "maybe" },
  );
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, "validation_error");

  const missing = await postJson<{ error: { code: string } }>(
    `${url}/api/v2/permissions/unknown/decide`, { decision: "allow" },
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "permission_request_not_pending");
});
