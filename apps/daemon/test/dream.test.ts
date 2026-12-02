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
  // `verifying` is where a Reviewer executes; it must count as active.
  daemon.store.updateMissionState(mission.id, "planning");
  daemon.store.updateMissionState(mission.id, "executing");
  daemon.store.updateMissionState(mission.id, "verifying");
  assert.equal(daemon.store.getMission(mission.id)?.state, "verifying");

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

function completeMission(daemon: KuroDaemon, id: string): void {
  daemon.store.createMission({
    id,
    projectId: `project-${id}`,
    objective: `Mission ${id}`,
    mode: "solo",
    squadId: `squad-${id}`,
    leaderAgentId: `agent-${id}`,
  });
  daemon.store.updateMissionState(id, "planning");
  daemon.store.updateMissionState(id, "executing");
  daemon.store.updateMissionState(id, "completed");
}

async function addSnapshot(
  daemon: KuroDaemon,
  missionId: string,
  habitId: string,
  options: { excluded?: boolean; id?: string } = {},
): Promise<void> {
  daemon.store.createContextSnapshot({
    id: options.id ?? `snapshot-${missionId}-${habitId}`,
    missionId,
    scope: "worker_run",
    turnId: null,
    workerRunId: null,
    agentId: `agent-${missionId}`,
    homeCommit: await daemon.homeRepo.headCommit(),
    includedRuleIds: options.excluded === true ? [] : [habitId],
    excludedRuleIds: options.excluded === true ? [habitId] : [],
    skillVersions: {},
    tokenEstimate: 100,
    contentHash: "hash",
    staticPrefixHash: "prefix",
    prompt: "compiled context",
  });
}

test("real Mission outcomes decide a conflict and feed Timeline attribution", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "old-install",
    "Old install",
    "- Always use npm for dependency installs.\n- Keep PRs small.",
  );
  await writeHabit(
    homeRepoPath,
    "new-install",
    "New install",
    "- Never use npm for dependency installs.\n- Prefer pnpm.",
  );
  // Old rule carries friction; new rule was cleanly accepted.
  completeMission(daemon, "mission-old");
  await addSnapshot(daemon, "mission-old", "old-install");
  daemon.store.addFriction({
    id: "friction-old",
    missionId: "mission-old",
    workerRunId: null,
    kind: "human_intervention",
    message: "You used the wrong package manager again.",
  });
  completeMission(daemon, "mission-new");
  await addSnapshot(daemon, "mission-new", "new-install");
  daemon.store.recordMissionAcceptance({
    id: "acceptance-new",
    missionId: "mission-new",
    strategy: "merge",
    branch: "main",
    primaryBranch: "main",
    commit: null,
    note: null,
  });

  const result = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  assert.equal(result.status, "completed");
  const conflict = result.applied.find((evolution) => evolution.action === "resolve-conflict");
  assert.ok(conflict !== undefined);
  assert.equal(conflict.targetId, "old-install");
  assert.equal(conflict.evidence.frictionIds.includes("friction-old"), true);
  assert.equal(
    conflict.evidence.contextSnapshotIds.includes("snapshot-mission-new-new-install"),
    true,
  );
  const inspection = await daemon.evolution.inspectEvolution(conflict.id);
  assert.equal(inspection.friction.some((row) => row.id === "friction-old"), true);
  assert.equal(
    inspection.snapshots.some((snapshot) => snapshot.id === "snapshot-mission-new-new-install"),
    true,
  );
});

test("budget exclusion never decides a conflict or deletes a unique rule", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "alpha",
    "Alpha",
    "- Always use npm for installs.\n- Keep PRs small.",
  );
  await writeHabit(
    homeRepoPath,
    "beta",
    "Beta",
    "- Never use npm for installs.\n- Prefer pnpm.",
  );
  completeMission(daemon, "mission-budget");
  await addSnapshot(daemon, "mission-budget", "alpha", { excluded: true });
  await addSnapshot(daemon, "mission-budget", "beta", { excluded: true });

  const result = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  assert.equal(result.status, "completed");
  // With no real outcome evidence, the stable document order wins; the budget
  // exclusion flag cannot change which side is removed.
  const conflict = result.applied.find((evolution) => evolution.action === "resolve-conflict");
  assert.ok(conflict !== undefined);
  assert.equal(conflict.targetId, "beta");
  assert.ok(result.budgetOnlyRuleCount >= 2);
});

test("Dream archives a single-line deprecated Habit and respects the user's undo", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  const relativePath = await writeHabit(
    homeRepoPath,
    "legacy-deploy",
    "Legacy deploy",
    "- [obsolete] Deploy with the legacy shell script.",
  );
  const first = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  assert.equal(first.status, "completed");
  const archive = first.applied.find((evolution) => evolution.action === "archive");
  assert.ok(archive !== undefined);
  const archived = (await daemon.homeRepo.listHabits()).find(
    (habit) => habit.id === "legacy-deploy",
  );
  assert.equal(archived?.archived, true);
  const archivedRaw = await readFile(path.join(homeRepoPath, relativePath), "utf8");
  assert.ok(archivedRaw.includes("archived: true"));
  assert.ok(archivedRaw.includes("legacy shell script"));

  const reverted = await postJson<{ evolution: EvolutionRecord }>(
    `${url}/api/evolutions/${archive.id}/revert`,
    { reason: "restore legacy deploy habit" },
    authorize(daemon),
  );
  assert.equal(reverted.status, 200);
  const restored = (await daemon.homeRepo.listHabits()).find(
    (habit) => habit.id === "legacy-deploy",
  );
  assert.equal(restored?.archived, false);

  // The next pass must not immediately archive the restored rule again.
  const second = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  assert.equal(second.applied.some((evolution) => evolution.targetId === "legacy-deploy"), false);
  const stillRestored = (await daemon.homeRepo.listHabits()).find(
    (habit) => habit.id === "legacy-deploy",
  );
  assert.equal(stillRestored?.archived, false);
});

test("Dream deduplicates two identical lines inside one Habit and reverts cleanly", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  const relativePath = await writeHabit(
    homeRepoPath,
    "in-document-dupes",
    "In-document duplicates",
    "- Keep commits small.\n- Keep commits small.\n- Run the relevant tests.",
  );
  const first = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const merge = first.applied.find(
    (evolution) => evolution.targetId === "in-document-dupes",
  );
  assert.ok(merge !== undefined);
  assert.equal(merge.delta.occurrence, 2);
  const deduped = await readFile(path.join(homeRepoPath, relativePath), "utf8");
  assert.equal(
    (deduped.match(/- Keep commits small\./g) ?? []).length,
    1,
  );

  const reverted = await postJson<{ evolution: EvolutionRecord }>(
    `${url}/api/evolutions/${merge.id}/revert`,
    { reason: "restore duplicate" },
    authorize(daemon),
  );
  assert.equal(reverted.status, 200);
  const restored = await readFile(path.join(homeRepoPath, relativePath), "utf8");
  assert.equal((restored.match(/- Keep commits small\./g) ?? []).length, 2);
});

test("the Home Repo write boundary refuses Dream deleting an unlocked safety rule", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  const relativePath = await writeHabit(
    homeRepoPath,
    "worktree-boundary",
    "Worktree boundary",
    "- Restrict edits to the assigned worktree.\n- Keep PRs small.",
  );
  const habit = (await daemon.homeRepo.listHabits()).find(
    (entry) => entry.id === "worktree-boundary",
  );
  assert.equal(habit?.locked, false);
  await assert.rejects(
    () =>
      daemon.homeRepo.applyEvolution({
        evolutionId: "dream-safety-delete",
        missionId: "dream",
        projectId: "global",
        targetKind: "habit",
        targetId: "worktree-boundary",
        delta: {
          kind: "remove",
          target: "- Restrict edits to the assigned worktree.",
          content: null,
        },
        title: "Delete the worktree boundary",
        appliedAt: new Date().toISOString(),
        signal: "idle-dream",
        origin: "dream",
        action: "merge",
        ruleText: "- Restrict edits to the assigned worktree.",
        frictionIds: [],
        contextSnapshotIds: [],
      }),
    /safety_guardrail|user-protective/,
  );
  const onDisk = await readFile(path.join(homeRepoPath, relativePath), "utf8");
  assert.ok(onDisk.includes("Restrict edits to the assigned worktree"));

  await assert.rejects(
    () =>
      daemon.homeRepo.archiveHabit({
        evolutionId: "dream-safety-archive",
        habitId: "worktree-boundary",
        action: "archive",
        title: "Archive the worktree boundary",
        appliedAt: new Date().toISOString(),
        ruleText: "- Restrict edits to the assigned worktree.",
        frictionIds: [],
        contextSnapshotIds: [],
      }),
    /safety_guardrail|user-protective/,
  );
});

test("the idle timer fires when idle and records a Home Repo read error", async (t) => {
  const root = await makeTempDir("dream-timer");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    idleDream: true,
    dreamIntervalMs: 40,
    adapters: [],
  });
  t.after(() => daemon.stop());
  await daemon.start();
  await writeHabit(
    homeRepoPath,
    "timer-alpha",
    "Timer alpha",
    "- Keep commits small.\n- Prefer early returns.",
  );
  await writeHabit(
    homeRepoPath,
    "timer-beta",
    "Timer beta",
    "- Keep commits small.\n- Use named exports.",
  );
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    if (daemon.store.listEvolutions().length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(daemon.store.listEvolutions().length > 0);

  // A corrupt Habit makes `listHabits` throw: the pass must fail cleanly and
  // record the error, never escape as an unhandled rejection.
  const corrupt = path.join(homeRepoPath, "habits/global/broken.md");
  await writeFile(corrupt, "---\n: not yaml\n---\n", "utf8");
  const failed = await daemon.dream.run({ force: false, triggeredBy: "idle" });
  assert.equal(failed.status, "failed");
  assert.match(failed.reason ?? "", /could not read or write/);
  assert.notEqual(daemon.dream.status().lastError, null);
});

test("a clear later regression auto-reverts a Dream consolidation", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  const betaPath = await writeHabit(
    homeRepoPath,
    "beta-habits",
    "Beta habits",
    "- Keep commits small.\n- Prefer early returns.",
  );
  await writeHabit(
    homeRepoPath,
    "alpha-habits",
    "Alpha habits",
    "- Keep commits small.\n- Use named exports.",
  );
  const dream = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const merge = dream.applied.find(
    (evolution) => evolution.targetId === "beta-habits",
  );
  assert.ok(merge !== undefined);
  await new Promise((resolve) => setTimeout(resolve, 10));

  completeMission(daemon, "mission-regression");
  await addSnapshot(daemon, "mission-regression", "beta-habits");
  daemon.store.addFriction({
    id: "friction-regression",
    missionId: "mission-regression",
    workerRunId: null,
    kind: "human_intervention",
    message: "Don't remove that rule — it was right.",
  });

  const reverted = await daemon.evolution.detectRegressions();
  assert.equal(reverted.length, 1);
  assert.equal(reverted[0]?.id, merge.id);
  assert.equal(reverted[0]?.status, "auto-reverted");
  const restored = await readFile(path.join(homeRepoPath, betaPath), "utf8");
  assert.ok(restored.includes("Keep commits small"));
});

test("Dream reads Context Snapshot metadata without loading compiled prompt text", async (t) => {
  const { daemon } = await setup(t);
  completeMission(daemon, "mission-metadata");
  daemon.store.createContextSnapshot({
    id: "snapshot-large-prompt",
    missionId: "mission-metadata",
    scope: "worker_run",
    turnId: null,
    workerRunId: null,
    agentId: "agent-metadata",
    homeCommit: await daemon.homeRepo.headCommit(),
    includedRuleIds: ["alpha"],
    excludedRuleIds: [],
    skillVersions: {},
    tokenEstimate: 10,
    contentHash: "hash",
    staticPrefixHash: "prefix",
    prompt: "x".repeat(2_000_000),
  });
  const metadata = daemon.store.listAllContextSnapshotMetadata();
  const record = metadata.find((row) => row.id === "snapshot-large-prompt");
  assert.ok(record !== undefined);
  assert.equal("prompt" in record, false);
  assert.deepEqual(record.includedRuleIds, ["alpha"]);
});
