import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { EvolutionRecord } from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { serializeDocument } from "../src/documents.ts";
import type { DreamRunResult } from "../src/dream.ts";
import {
  getJson,
  gitCommit,
  makeTempDir,
  postJson,
  removeDir,
  runGit,
} from "./helpers.ts";

async function setup(
  t: TestContext,
): Promise<{ daemon: KuroDaemon; url: string; homeRepoPath: string }> {
  const root = await makeTempDir("dream");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    // Deterministic tests drive Dream explicitly; the idle timer stays silent.
    idleDream: true,
    dreamIntervalMs: 0,
    // No harness adapter is needed: Dream is a deterministic Home Repo policy.
    adapters: [],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  return { daemon, url, homeRepoPath };
}

async function writeHabit(
  homeRepoPath: string,
  id: string,
  title: string,
  body: string,
  locked = false,
): Promise<string> {
  const relativePath = `habits/global/${id}.md`;
  const target = path.join(homeRepoPath, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(
    target,
    serializeDocument(
      {
        id,
        title,
        scope: "global",
        priority: "normal",
        locked,
        tags: ["test"],
      },
      body,
    ),
    "utf8",
  );
  await runGit(homeRepoPath, ["add", relativePath]);
  await gitCommit(homeRepoPath, `test: add habit ${id}`);
  return relativePath;
}

function authorize(daemon: KuroDaemon): Record<string, string> {
  return { authorization: `Bearer ${daemon.controlToken}` };
}

test("idle Dream merges a duplicate rule into one atomic, reversible commit", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "alpha-habits",
    "Alpha habits",
    "- Always run the formatter before committing.\n- Keep commits small.",
  );
  await writeHabit(
    homeRepoPath,
    "beta-habits",
    "Beta habits",
    "- Keep commits small.\n- Prefer early returns.",
  );
  // Usage evidence: the Alpha copy is the one actually delivered.
  daemon.store.createMission({
    id: "mission-alpha",
    projectId: "project-alpha",
    objective: "Use the Alpha habits",
    mode: "solo",
    squadId: "squad-alpha",
    leaderAgentId: "agent-alpha",
  });
  daemon.store.createContextSnapshot({
    id: "snapshot-alpha",
    missionId: "mission-alpha",
    scope: "worker_run",
    turnId: null,
    workerRunId: null,
    agentId: "agent-alpha",
    homeCommit: null,
    includedRuleIds: ["alpha-habits"],
    excludedRuleIds: [],
    skillVersions: {},
    tokenEstimate: 100,
    contentHash: "hash",
    staticPrefixHash: "prefix",
    prompt: "compiled context",
  });

  const run = await postJson<{ result: DreamRunResult }>(
    `${url}/api/dream/run`,
    {},
    authorize(daemon),
  );
  assert.equal(run.status, 200);
  assert.equal(run.body.result.status, "completed");
  assert.equal(run.body.result.applied.length, 1);
  const evolution = run.body.result.applied[0] as EvolutionRecord;
  assert.equal(evolution.origin, "dream");
  assert.equal(evolution.action, "merge");
  assert.equal(evolution.missionId, "dream");

  // The duplicate line is gone from the Beta document, and Alpha survives.
  const beta = await readFile(
    path.join(homeRepoPath, "habits/global/beta-habits.md"),
    "utf8",
  );
  assert.equal(beta.includes("Keep commits small"), false);
  const alpha = await readFile(
    path.join(homeRepoPath, "habits/global/alpha-habits.md"),
    "utf8",
  );
  assert.ok(alpha.includes("Keep commits small"));

  // The Timeline lists the Dream commit.
  const listed = await getJson<{ evolutions: EvolutionRecord[] }>(
    `${url}/api/evolutions`,
  );
  assert.equal(listed.body.evolutions[0]?.id, evolution.id);
  assert.equal(listed.body.evolutions[0]?.origin, "dream");

  // One-click `git revert` restores the duplicate.
  const reverted = await postJson<{ evolution: EvolutionRecord }>(
    `${url}/api/evolutions/${evolution.id}/revert`,
    { reason: "test rollback" },
    authorize(daemon),
  );
  assert.equal(reverted.status, 200);
  const restored = await readFile(
    path.join(homeRepoPath, "habits/global/beta-habits.md"),
    "utf8",
  );
  assert.ok(restored.includes("Keep commits small"));
});

test("idle Dream never deletes a low-frequency rule that was only budget-filtered", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "rare-knowledge",
    "Rare but valuable",
    "- Verify migrations against a production snapshot.\n- Keep PRs small.",
  );
  daemon.store.createMission({
    id: "mission-budget",
    projectId: "project-budget",
    objective: "Budget pressure",
    mode: "solo",
    squadId: "squad-budget",
    leaderAgentId: "agent-budget",
  });
  daemon.store.createContextSnapshot({
    id: "snapshot-budget",
    missionId: "mission-budget",
    scope: "worker_run",
    turnId: null,
    workerRunId: null,
    agentId: "agent-budget",
    homeCommit: null,
    includedRuleIds: [],
    // Runtime budget excluded the rule. That is NOT obsolescence.
    excludedRuleIds: ["rare-knowledge"],
    skillVersions: {},
    tokenEstimate: 100,
    contentHash: "hash",
    staticPrefixHash: "prefix",
    prompt: "compiled context",
  });

  const run = await postJson<{ result: DreamRunResult }>(
    `${url}/api/dream/run`,
    {},
    authorize(daemon),
  );
  assert.equal(run.status, 200);
  assert.equal(run.body.result.applied.length, 0);
  assert.equal(run.body.result.budgetOnlyRuleCount >= 1, true);
  const content = await readFile(
    path.join(homeRepoPath, "habits/global/rare-knowledge.md"),
    "utf8",
  );
  assert.ok(content.includes("production snapshot"));
});

test("idle Dream skips locked documents and all safety guardrails", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "locked-habits",
    "Locked habits",
    "- Keep commits small.\n- Prefer early returns.",
    true,
  );
  await writeHabit(
    homeRepoPath,
    "open-habits",
    "Open habits",
    "- Keep commits small.\n- Prefer early returns.",
  );
  // A duplicate safety rule must never be merged away either.
  await writeHabit(
    homeRepoPath,
    "safety-a",
    "Safety A",
    "- Never merge without explicit user approval.\n- Keep PRs small.",
  );
  await writeHabit(
    homeRepoPath,
    "safety-b",
    "Safety B",
    "- Never merge without explicit user approval.\n- Keep Issues small.",
  );

  const run = await postJson<{ result: DreamRunResult }>(
    `${url}/api/dream/run`,
    {},
    authorize(daemon),
  );
  assert.equal(run.status, 200);
  assert.equal(run.body.result.applied.length, 0);
  const locked = await readFile(
    path.join(homeRepoPath, "habits/global/locked-habits.md"),
    "utf8",
  );
  assert.ok(locked.includes("Keep commits small"));
});

test("an idle Dream pass is deferred while a Mission is active", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "alpha-habits",
    "Alpha habits",
    "- Always run the formatter before committing.\n- Keep commits small.",
  );
  await writeHabit(
    homeRepoPath,
    "beta-habits",
    "Beta habits",
    "- Keep commits small.\n- Prefer early returns.",
  );
  const mission = daemon.store.createMission({
    id: "mission-active",
    projectId: "project-active",
    objective: "Busy workspace",
    mode: "solo",
    squadId: "squad-active",
    leaderAgentId: "agent-active",
  });
  assert.equal(mission.state, "created");

  const result = await daemon.dream.run({ force: false, triggeredBy: "idle" });
  assert.equal(result.status, "skipped");
  assert.match(result.reason ?? "", /deferred/);
  assert.equal(result.applied.length, 0);

  const status = await getJson<{
    dream: {
      idle: boolean;
      activeMissionCount: number;
      lastRun: DreamRunResult | null;
    };
  }>(`${url}/api/dream`);
  assert.equal(status.body.dream.idle, false);
  assert.equal(status.body.dream.activeMissionCount, 1);
  assert.equal(status.body.dream.lastRun?.status, "skipped");
});

test("Dream status and manual trigger require the human control token", async (t) => {
  const { daemon, url } = await setup(t);
  const unauthorized = await postJson<{ error: { code: string } }>(
    `${url}/api/dream/run`,
    {},
  );
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.body.error.code, "unauthorized");

  const status = await getJson<{
    dream: { enabled: boolean; running: boolean; cadence: string };
  }>(`${url}/api/dream`);
  assert.equal(status.status, 200);
  assert.equal(status.body.dream.enabled, true);
  assert.equal(status.body.dream.cadence, "idle");
});

test("a fresh runtime store hydrates a Dream commit with its cadence and action", async (t) => {
  const root = await makeTempDir("dream-hydrate");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const firstDb = path.join(root, "one", "state.db");
  const first = await createDaemon({
    homeRepoPath,
    stateDbPath: firstDb,
    port: 0,
    idleDream: true,
    dreamIntervalMs: 0,
    adapters: [],
  });
  await first.start();
  await writeHabit(
    homeRepoPath,
    "alpha-habits",
    "Alpha habits",
    "- Always run the formatter before committing.\n- Keep commits small.",
  );
  await writeHabit(
    homeRepoPath,
    "beta-habits",
    "Beta habits",
    "- Keep commits small.\n- Prefer early returns.",
  );
  const result = await first.dream.run({ force: true, triggeredBy: "manual" });
  assert.equal(result.applied.length, 1);
  const evolution = result.applied[0]!;
  await first.stop();

  // A brand-new runtime store must rebuild the Timeline row from the commit
  // trailers alone, including the Dream cadence and merge action.
  const second = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, "two", "state.db"),
    port: 0,
    idleDream: false,
    dreamIntervalMs: 0,
    adapters: [],
  });
  t.after(() => second.stop());
  await second.start();
  await second.evolution.hydrateEvolutionHistory();
  const hydrated = second.store.getEvolution(evolution.id);
  assert.ok(hydrated !== null);
  assert.equal(hydrated?.origin, "dream");
  assert.equal(hydrated?.action, "merge");
  assert.equal(hydrated?.delta.kind, "remove");
  assert.equal(hydrated?.delta.target, "- Keep commits small.");
  assert.equal(hydrated?.signal, "idle-dream");
  assert.equal(hydrated?.missionId, "dream");
  assert.equal(hydrated?.projectId, "global");
});
