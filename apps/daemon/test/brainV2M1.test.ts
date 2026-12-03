import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  MissionBriefCasConflictError,
  type MissionArtifactV2,
} from "@kuro/core";
import { BriefStoreV2 } from "../src/brainV2/briefStore.ts";
import { createDaemon } from "../src/daemon.ts";
import { HomeStoreV2 } from "../src/home/store.ts";
import {
  getJson,
  makeTempDir,
  postJson,
  removeDir,
} from "./helpers.ts";

const execFileAsync = promisify(execFile);
const NOW = "2024-06-01T00:00:00.000Z";

async function writeDoc(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, "utf8");
}

function artifact(
  taskId: string,
  filePath: string,
  summary = `delivered ${taskId}`,
): MissionArtifactV2 {
  return {
    taskId,
    agentId: "coder",
    role: "Developer",
    summary,
    paths: [filePath],
    commit: `commit-${taskId}`,
    createdAt: NOW,
  };
}

/** Runs the real `kuro-ctl` CLI and reports its exit code plus stderr. */
async function runCliExpectFailure(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stderr: string }> {
  try {
    await execFileAsync(process.execPath, args, { env });
    return { code: 0, stderr: "" };
  } catch (error) {
    const failure = error as { code?: number; stderr?: string | Buffer };
    return {
      code: typeof failure.code === "number" ? failure.code : -1,
      stderr: String(failure.stderr ?? ""),
    };
  }
}

test("HomeStoreV2 initializes the layout, resolves projects by frontmatter id, migrates legacy habits, and refuses unsafe reads", async (t) => {
  const root = await makeTempDir("brainv2-home");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const store = new HomeStoreV2({ homeRepoPath });

  const initialized = await store.ensureInitialized();
  assert.ok(initialized.created.includes("agents/solo-engineer.md"), JSON.stringify(initialized.created));
  assert.ok(initialized.created.includes("rules/../habits/global/project-conventions.md".replace("rules/../", "")));
  assert.ok(initialized.headCommit, "initialization must commit the layout");
  const leader = await store.findAgent("solo-engineer");
  assert.equal(leader?.name, "Solo Engineer");
  assert.equal(leader?.harness, "claude");

  // A second call must not rewrite the preset Main Agent nor add a commit.
  const again = await store.ensureInitialized();
  assert.deepEqual(again.created, []);
  assert.equal(again.headCommit, initialized.headCommit);

  // Rules: frontmatter, a frontmatter-less doc, and a locked rule.
  await writeDoc(
    path.join(homeRepoPath, "rules", "style.md"),
    `---\nid: style\ntitle: House style\nlocked: true\n---\n\nPrefer small functions.\n`,
  );
  await writeDoc(
    path.join(homeRepoPath, "rules", "plain.md"),
    `# Plain rule\n\nNo frontmatter here.\n`,
  );

  // A Project whose DIRECTORY name differs from its frontmatter id.
  const projectDir = path.join(homeRepoPath, "projects", "renamed-checkout");
  await writeDoc(
    path.join(projectDir, "project.md"),
    `---\nid: project-42\nname: Checkout\npath: /tmp/checkout\nsquad: squad-x\nleader: solo-engineer\nregisteredAt: "2024-01-01T00:00:00.000Z"\n---\n\nBound project.\n`,
  );
  await writeDoc(
    path.join(projectDir, "rules", "deploy.md"),
    `---\nid: deploy\n---\n\nDeploy only through the pipeline.\n`,
  );
  await writeDoc(
    path.join(projectDir, "notes", "arch.md"),
    `---\ntitle: Architecture\n---\n\nThe scheduler is a single process.\n`,
  );

  assert.equal(
    await store.resolveProjectDir("project-42"),
    "projects/renamed-checkout",
  );
  assert.equal(await store.resolveProjectDir("renamed-checkout"), null);

  const globalRules = await store.listGlobalRules();
  const userRules = globalRules.filter((rule) => rule.relativePath.startsWith("rules/"));
  assert.deepEqual(
    userRules.map((rule) => rule.id),
    ["plain", "style"],
  );
  assert.equal(
    globalRules.find((rule) => rule.id === "style")?.locked,
    true,
  );
  const plain = globalRules.find((rule) => rule.id === "plain");
  assert.equal(plain?.title, "Plain rule");
  assert.equal(plain?.summary, "No frontmatter here.");
  assert.equal(plain?.relativePath, "rules/plain.md");

  const projectRules = await store.listProjectRules("project-42");
  assert.deepEqual(
    projectRules.map((rule) => rule.id),
    ["deploy"],
  );
  assert.equal(projectRules[0]?.scope, "project");
  assert.equal(projectRules[0]?.projectId, "project-42");
  const notes = await store.listProjectNotes("project-42");
  assert.deepEqual(
    notes.map((note) => note.id),
    ["arch"],
  );
  assert.equal(notes[0]?.kind, "note");

  // Legacy habits stay readable and are never double-listed.
  await writeDoc(
    path.join(homeRepoPath, "habits", "global", "legacy.md"),
    `---\nid: legacy-global\ntitle: Legacy global\nscope: global\n---\n\nLegacy global guardrail.\n`,
  );
  await writeDoc(
    path.join(homeRepoPath, "habits", "project", "scoped.md"),
    `---\nid: legacy-project\ntitle: Legacy project\nscope: project\nprojectId: project-42\n---\n\nLegacy project guardrail.\n`,
  );
  const withLegacy = await store.listGlobalRules();
  assert.ok(withLegacy.some((rule) => rule.id === "legacy-global"));
  assert.ok(!withLegacy.some((rule) => rule.id === "legacy-project"));
  const projectWithLegacy = await store.listProjectRules("project-42");
  assert.ok(projectWithLegacy.some((rule) => rule.id === "legacy-project"));

  const migration = await store.migrateLegacyHabitsToRules();
  assert.deepEqual(migration.migrated.sort(), [
    "projects/renamed-checkout/rules/scoped.md",
    "rules/legacy.md",
    "rules/project-conventions.md",
    "rules/reviewable-diffs.md",
    "rules/verify-before-done.md",
  ]);
  const headAfterMigration = await store.head();
  const secondMigration = await store.migrateLegacyHabitsToRules();
  assert.deepEqual(secondMigration.migrated, []);
  assert.equal(secondMigration.skipped.length, 5);
  assert.equal(await store.head(), headAfterMigration);

  // Squad blueprints are written and committed atomically.
  const squad = await store.saveSquadBlueprint({
    id: "pair",
    name: "Pair Programming",
    leader: "solo-engineer",
    members: ["coder"],
    description: "Two agents for hard changes",
    body: "Pair on hard changes and review each other.",
  });
  assert.equal(squad.relativePath, "squads/pair.md");
  assert.ok(squad.commit);
  assert.equal((await store.findSquad("pair"))?.leader, "solo-engineer");
  assert.equal((await store.listSquads()).length, 2);

  // Reads: disk, snapshot commit, and the allowlist.
  assert.match(
    (await store.readContextDocument("squads/pair.md")) ?? "",
    /Pair on hard changes/,
  );
  assert.match(
    (await store.readContextDocument("squads/pair.md", squad.commit)) ?? "",
    /Pair on hard changes/,
  );
  await assert.rejects(
    store.readContextDocument("../outside.md"),
    /traversal/,
  );
  await assert.rejects(
    store.readContextDocument("/etc/passwd"),
    /absolute/,
  );
  await assert.rejects(
    store.readContextDocument("projects/renamed-checkout/project.md"),
    /project\.md/,
  );
  await assert.rejects(
    store.readContextDocument("agents/main.md"),
    /outside the readable knowledge surface/,
  );
  assert.equal(
    await store.readContextDocument("projects/renamed-checkout/notes/missing.md"),
    null,
  );
});

test("BriefStoreV2 enforces CAS, archives overflow, and isolates FTS search by project", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const briefs = new BriefStoreV2(db, { now: () => NOW });

  const created = briefs.createBrief({
    missionId: "m1",
    projectId: "p1",
    goal: "Fix src/auth.ts token refresh",
    acceptanceCriteria: ["Tokens refresh"],
    constraints: ["No new dependency"],
  });
  assert.equal(created.version, 1);
  assert.throws(
    () =>
      briefs.createBrief({
        missionId: "m1",
        projectId: "p1",
        goal: "duplicate",
      }),
    /already exists/,
  );

  const v2 = briefs.updateBriefCas("m1", 1, {
    addDecisions: ["prefer the foo-bar helper"],
    addRejected: ["rewrite the middleware"],
    addArtifacts: [artifact("t1", "src/auth.ts", "refreshed tokens")],
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.decisions.length, 1);
  assert.equal(briefs.getBrief("m1")?.version, 2);
  assert.throws(
    () => briefs.updateBriefCas("m1", 1, { addDecisions: ["stale write"] }),
    MissionBriefCasConflictError,
  );
  // The rejected CAS write left the brief untouched.
  assert.deepEqual(briefs.getBrief("m1")?.decisions, [
    "prefer the foo-bar helper",
  ]);

  // Rolling overflow lands in the archive table, newest 30 stay live.
  briefs.createBrief({
    missionId: "m2",
    projectId: "p1",
    goal: "Archive overflow",
  });
  briefs.updateBriefCas("m2", 1, {
    addDecisions: Array.from({ length: 33 }, (_, index) => `d-${index}`),
  });
  const archive = briefs.listArchive("m2");
  assert.equal(archive.length, 3);
  assert.deepEqual(
    archive.map((entry) => entry.payload),
    ["d-0", "d-1", "d-2"],
  );
  assert.ok(archive.every((entry) => entry.kind === "decision"));
  assert.equal(briefs.getBrief("m2")?.decisions.length, 30);

  // A CJK mission and a mission from a different Project.
  briefs.createBrief({
    missionId: "m3",
    projectId: "p1",
    goal: "中文认证流程优化",
  });
  briefs.createBrief({
    missionId: "m9",
    projectId: "p2",
    goal: "Fix src/auth.ts in another project",
  });
  briefs.updateBriefCas("m9", 1, {
    addArtifacts: [artifact("t9", "src/auth.ts")],
  });

  const byPath = briefs.searchMissions({
    projectId: "p1",
    query: "src/auth.ts",
    files: ["src/auth.ts"],
  });
  const pathIds = byPath.map((hit) => hit.missionId);
  assert.ok(pathIds.includes("m1"));
  assert.ok(!pathIds.includes("m9"), "cross-project hits are never returned");
  const hit = byPath.find((entry) => entry.missionId === "m1");
  assert.ok(hit);
  assert.deepEqual(hit.matchedPaths, ["src/auth.ts"]);
  assert.deepEqual(hit.decisionsPreview, ["prefer the foo-bar helper"]);
  assert.equal(hit.verification, null);
  assert.ok(hit.score > 1, "a matching file path boosts the score");

  const bySlug = briefs.searchMissions({ projectId: "p1", query: "foo-bar" });
  assert.deepEqual(
    bySlug.map((entry) => entry.missionId),
    ["m1"],
  );

  // CJK falls through to the escaped LIKE scan instead of erroring.
  const chinese = briefs.searchMissions({ projectId: "p1", query: "认证" });
  assert.deepEqual(
    chinese.map((entry) => entry.missionId),
    ["m3"],
  );

  // Operator characters in a user query must never raise an FTS5 error.
  assert.deepEqual(
    briefs.searchMissions({ projectId: "p1", query: 'zzz:qqq* -nope /missing "quoted"' }),
    [],
  );

  const otherProject = briefs.searchMissions({
    projectId: "p2",
    query: "src/auth.ts",
  });
  assert.deepEqual(
    otherProject.map((entry) => entry.missionId),
    ["m9"],
  );

  // Provenance tracks exactly which on-demand targets a run fetched.
  const provenance = briefs.recordProvenance({
    missionId: "m1",
    runId: "run-1",
    agentId: "leader",
    homeCommit: "deadbeef",
    includedRuleIds: ["style"],
    demotedRuleIds: ["big"],
    catalogedPaths: ["rules/style.md"],
    staticPrefixHash: "hash-1",
  });
  assert.deepEqual(provenance.fetchedTargets, []);
  assert.deepEqual(
    briefs.recordFetchedTarget(provenance.id, "rules/style.md")
      ?.fetchedTargets,
    ["rules/style.md"],
  );
  briefs.recordFetchedTarget(provenance.id, "rules/style.md");
  assert.deepEqual(briefs.getProvenance(provenance.id)?.fetchedTargets, [
    "rules/style.md",
  ]);
  assert.equal(briefs.getProvenance(provenance.id)?.homeCommit, "deadbeef");
  assert.equal(briefs.recordFetchedTarget("missing-id", "rules/style.md"), null);
});

test("the M1 control plane authenticates HTTP, MCP, and the kuro-ctl CLI end to end", async (t) => {
  const root = await makeTempDir("brainv2-e2e");
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    harnessDiscovery: "none",
  });
  t.after(async () => {
    await daemon.stop().catch(() => undefined);
    await removeDir(root);
  });

  await writeDoc(
    path.join(homeRepoPath, "rules", "verify.md"),
    `---\nid: verify\ntitle: Verify before done\n---\n\nRun the typecheck before claiming success.\n`,
  );

  const brief = daemon.briefStoreV2.createBrief({
    missionId: "mission-1",
    projectId: "project-1",
    goal: "Ship the Brain v2 control plane",
    acceptanceCriteria: ["Local HTTP answers", "MCP and CLI agree"],
    constraints: ["No new dependency"],
  });
  daemon.briefStoreV2.updateBriefCas("mission-1", brief.version, {
    addDecisions: ["Use SQLite FTS5 for mission memory"],
    addRejected: ["Keep the blocking Commander protocol"],
    addArtifacts: [artifact("task-1", "src/controlApi.ts")],
  });
  daemon.briefStoreV2.createBrief({
    missionId: "mission-other",
    projectId: "project-2",
    goal: "A mission of another project",
  });

  const provenance = daemon.briefStoreV2.recordProvenance({
    missionId: "mission-1",
    runId: "run-1",
    agentId: "leader",
    homeCommit: null,
    includedRuleIds: ["verify"],
    demotedRuleIds: [],
    catalogedPaths: ["rules/verify.md"],
    staticPrefixHash: "hash-1",
  });
  const session = daemon.controlAuthV2.mint({
    missionId: "mission-1",
    projectId: "project-1",
    runId: "run-1",
    provenanceId: provenance.id,
    homeCommit: null,
  });

  const address = await daemon.start();
  const url = address.url;
  const authorization = `Bearer ${session.token}`;

  // No token and a wrong token are both 401.
  const anonymous = await postJson<{ error: { code: string } }>(
    `${url}/control/v2/read-context`,
    { target: "rules/verify.md" },
  );
  assert.equal(anonymous.status, 401);
  const forged = await postJson<{ error: { code: string } }>(
    `${url}/control/v2/read-context`,
    { target: "rules/verify.md" },
    { authorization: "Bearer not-a-session" },
  );
  assert.equal(forged.status, 401);

  const readRule = await postJson<{
    target: string;
    kind: string;
    content: string;
    truncated: boolean;
  }>(
    `${url}/control/v2/read-context`,
    { target: "rules/verify.md" },
    { authorization },
  );
  assert.equal(readRule.status, 200);
  assert.equal(readRule.body.kind, "rule");
  assert.equal(readRule.body.truncated, false);
  assert.match(readRule.body.content, /Run the typecheck before claiming success/);

  const readBrief = await postJson<{
    kind: string;
    content: string;
  }>(
    `${url}/control/v2/read-context`,
    { target: "mission:mission-1" },
    { authorization },
  );
  assert.equal(readBrief.status, 200);
  assert.equal(readBrief.body.kind, "mission_brief");
  assert.match(readBrief.body.content, /Ship the Brain v2 control plane/);

  // A brief of another Project is refused, not silently answered.
  const crossProject = await postJson<{ error: { code: string } }>(
    `${url}/control/v2/read-context`,
    { target: "mission:mission-other" },
    { authorization },
  );
  assert.equal(crossProject.status, 403);
  assert.equal(crossProject.body.error.code, "control_scope_violation");

  // A project note belonging to another Project is also refused.
  await writeDoc(
    path.join(homeRepoPath, "projects", "other-proj", "project.md"),
    `---\nid: project-other\nname: Other\npath: /tmp/other\nsquad: solo\nleader: main\nmode: solo\nregisteredAt: 2026-12-03T00:00:00Z\n---\n`,
  );
  await writeDoc(
    path.join(homeRepoPath, "projects", "other-proj", "notes", "secret.md"),
    `---\ntitle: Secret note\n---\n\nDo not leak across projects.\n`,
  );
  const crossProjectNote = await postJson<{ error: { code: string } }>(
    `${url}/control/v2/read-context`,
    { target: "projects/other-proj/notes/secret.md" },
    { authorization },
  );
  assert.equal(crossProjectNote.status, 403);
  assert.equal(crossProjectNote.body.error.code, "control_scope_violation");

  const missing = await postJson<{ error: { code: string } }>(
    `${url}/control/v2/read-context`,
    { target: "rules/missing.md" },
    { authorization },
  );
  assert.equal(missing.status, 404);

  const forbidden = await postJson<{ error: { code: string } }>(
    `${url}/control/v2/read-context`,
    { target: "agents/main.md" },
    { authorization },
  );
  assert.equal(forbidden.status, 403);

  const search = await postJson<{ hits: { missionId: string }[] }>(
    `${url}/control/v2/search-missions`,
    { query: "SQLite FTS5" },
    { authorization },
  );
  assert.equal(search.status, 200);
  assert.deepEqual(
    search.body.hits.map((hit) => hit.missionId),
    ["mission-1"],
  );

  // Every successful read is audited on the session's provenance record.
  assert.deepEqual(
    daemon.briefStoreV2.getProvenance(provenance.id)?.fetchedTargets,
    ["rules/verify.md", "mission:mission-1"],
  );

  // A document past the control-plane byte cap is truncated, never streamed raw.
  await writeDoc(
    path.join(homeRepoPath, "rules", "big.md"),
    `---\nid: big\ntitle: Big rule\n---\n\n${"x".repeat(40_000)}\n`,
  );
  const truncated = await postJson<{
    content: string;
    truncated: boolean;
  }>(
    `${url}/control/v2/read-context`,
    { target: "rules/big.md" },
    { authorization },
  );
  assert.equal(truncated.status, 200);
  assert.equal(truncated.body.truncated, true);
  assert.ok(
    Buffer.byteLength(truncated.body.content, "utf8") <= 32 * 1024,
    "a truncated document never exceeds the 32 KB cap",
  );
  assert.deepEqual(
    daemon.briefStoreV2.getProvenance(provenance.id)?.fetchedTargets,
    ["rules/verify.md", "mission:mission-1", "rules/big.md"],
  );

  // The Mission-scoped MCP endpoint exposes the same two tools.
  const unauthenticatedMcp = await fetch(`${url}/mcp/v2/context/mission-1`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    }),
  });
  assert.equal(unauthenticatedMcp.status, 401);

  const client = new Client({ name: "brain-v2-m1-test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${url}/mcp/v2/context/mission-1`),
    { requestInit: { headers: { authorization } } },
  );
  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(tools, ["read_context", "search_missions"]);

    const read = await client.callTool({
      name: "read_context",
      arguments: { target: "mission:mission-1" },
    });
    const readText = toolText(read);
    assert.match(readText, /Ship the Brain v2 control plane/);

    const found = await client.callTool({
      name: "search_missions",
      arguments: { query: "SQLite", limit: 5 },
    });
    const hits = JSON.parse(toolText(found)) as { hits: { missionId: string }[] };
    assert.deepEqual(
      hits.hits.map((hit) => hit.missionId),
      ["mission-1"],
    );
  } finally {
    await client.close().catch(() => undefined);
  }

  // The real CLI closes the loop through the same authenticated HTTP surface.
  const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
  const cli = path.join(
    repoRoot,
    "apps",
    "daemon",
    "src",
    "bin",
    "kuro-ctl.ts",
  );
  const env = {
    ...process.env,
    KURO_API_URL: url,
    KURO_SESSION_TOKEN: session.token,
  };
  const readOutput = await execFileAsync(
    process.execPath,
    [cli, "read", "mission:mission-1"],
    { env },
  );
  assert.match(readOutput.stdout, /Ship the Brain v2 control plane/);

  const searchOutput = await execFileAsync(
    process.execPath,
    [
      cli,
      "search",
      "SQLite FTS5",
      "--file",
      "src/controlApi.ts",
      "--limit",
      "5",
    ],
    { env },
  );
  const cliHits = JSON.parse(searchOutput.stdout) as {
    missionId: string;
    matchedPaths: string[];
  }[];
  assert.deepEqual(
    cliHits.map((hit) => hit.missionId),
    ["mission-1"],
  );
  assert.deepEqual(cliHits[0]?.matchedPaths, ["src/controlApi.ts"]);

  const failure = await runCliExpectFailure([cli, "read", "rules/verify.md"], {
    ...process.env,
    KURO_API_URL: "",
    KURO_SESSION_TOKEN: "",
  });
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /KURO_API_URL/);

  // The health endpoint still answers after the control surface was exercised.
  const health = await getJson<{ status: string }>(`${url}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "ok");
});

function toolText(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] })
    .content;
  const text = content?.find((entry) => entry.type === "text")?.text;
  assert.ok(text, "an MCP control tool must return JSON text");
  return text;
}
