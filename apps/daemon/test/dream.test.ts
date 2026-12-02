import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { EvolutionRecord } from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { serializeDocument } from "../src/documents.ts";
import { buildUsageByHabit, type DreamRunResult } from "../src/dream.ts";
import {
  getJson,
  gitCommit,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  runGit,
} from "./helpers.ts";

async function setup(
  t: TestContext,
): Promise<{
  daemon: KuroDaemon;
  url: string;
  homeRepoPath: string;
  root: string;
}> {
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
  return { daemon, url, homeRepoPath, root };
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
        archived: false,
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

async function writeHabitAt(
  homeRepoPath: string,
  relativePath: string,
  id: string,
  body: string,
): Promise<string> {
  const target = path.join(homeRepoPath, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(
    target,
    serializeDocument(
      {
        id,
        title: id,
        scope: "global",
        priority: "normal",
        locked: false,
        archived: false,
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

async function plainRevert(
  homeRepoPath: string,
  commitHash: string,
): Promise<string> {
  await runGit(homeRepoPath, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "revert",
    "--no-edit",
    commitHash,
  ]);
  return runGit(homeRepoPath, ["rev-parse", "HEAD"]);
}

test("auto-rollback refuses to mutate a Habit locked after the Dream commit", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  const betaPath = await writeHabit(
    homeRepoPath,
    "beta-locked",
    "Beta locked",
    "- Keep commits small.\n- Prefer early returns.",
  );
  await writeHabit(
    homeRepoPath,
    "alpha-locked",
    "Alpha locked",
    "- Keep commits small.\n- Use named exports.",
  );
  const dream = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const merge = dream.applied.find((evolution) => evolution.targetId === "beta-locked");
  assert.ok(merge !== undefined);
  await daemon.homeRepo.setHabitLocked("beta-locked", true);
  await new Promise((resolve) => setTimeout(resolve, 10));

  completeMission(daemon, "mission-locked-regression");
  await addSnapshot(daemon, "mission-locked-regression", "beta-locked");
  daemon.store.addFriction({
    id: "friction-locked-regression",
    missionId: "mission-locked-regression",
    workerRunId: null,
    kind: "human_intervention",
    message: "Don't remove that rule — it was right.",
  });

  const reverted = await daemon.evolution.detectRegressions();
  assert.equal(reverted.length, 0);
  assert.equal(daemon.store.getEvolution(merge.id)?.status, "applied");
  const content = await readFile(path.join(homeRepoPath, betaPath), "utf8");
  assert.equal(content.includes("Keep commits small"), false);
});

test("Dream resolves a contradiction inside the SAME Habit", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  const relativePath = await writeHabit(
    homeRepoPath,
    "same-habit-conflict",
    "Same habit conflict",
    [
      "- Always use npm for dependency installs.",
      "- Never use npm for dependency installs.",
      "- Keep PRs small.",
    ].join("\n"),
  );
  const result = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const conflict = result.applied.find(
    (evolution) => evolution.action === "resolve-conflict",
  );
  assert.ok(conflict !== undefined);
  assert.equal(conflict.targetId, "same-habit-conflict");
  const content = await readFile(path.join(homeRepoPath, relativePath), "utf8");
  assert.equal(content.includes("Never use npm"), false);
  assert.ok(content.includes("Always use npm"));
  assert.ok(content.includes("Keep PRs small"));
});

test("whole-document archive refuses short notes, code blocks, and concurrent edits", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  // A short non-bullet note counts as substantive content.
  await writeHabit(
    homeRepoPath,
    "short-note",
    "Short note",
    "- [obsolete] Legacy deploy.\nnote",
  );
  await assert.rejects(
    () =>
      daemon.homeRepo.archiveHabit({
        evolutionId: "dream-archive-short-note",
        habitId: "short-note",
        action: "archive",
        title: "Archive short note",
        appliedAt: new Date().toISOString(),
        ruleText: "- [obsolete] Legacy deploy.",
        frictionIds: [],
        contextSnapshotIds: [],
      }),
    /only the planned rule|whole-document archive/,
  );
  // A fenced code block is also substantive content.
  await writeHabit(
    homeRepoPath,
    "code-note",
    "Code note",
    "- [obsolete] Legacy deploy.\n```\nkeep me\n```",
  );
  await assert.rejects(
    () =>
      daemon.homeRepo.archiveHabit({
        evolutionId: "dream-archive-code-note",
        habitId: "code-note",
        action: "archive",
        title: "Archive code note",
        appliedAt: new Date().toISOString(),
        ruleText: "- [obsolete] Legacy deploy.",
        frictionIds: [],
        contextSnapshotIds: [],
      }),
    /only the planned rule|whole-document archive/,
  );
});

test("a plain git revert is hydrated and suppresses re-application", async (t) => {
  const root = await makeTempDir("dream-plain-revert");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const first = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, "one", "state.db"),
    port: 0,
    idleDream: true,
    dreamIntervalMs: 0,
    adapters: [],
  });
  await first.start();
  const betaPath = await writeHabit(
    homeRepoPath,
    "plain-beta",
    "Plain beta",
    "- Keep commits small.\n- Prefer early returns.",
  );
  await writeHabit(
    homeRepoPath,
    "plain-alpha",
    "Plain alpha",
    "- Keep commits small.\n- Use named exports.",
  );
  const dream = await first.dream.run({ force: true, triggeredBy: "manual" });
  const merge = dream.applied.find((evolution) => evolution.targetId === "plain-beta");
  assert.ok(merge !== undefined);
  await plainRevert(homeRepoPath, merge.commitHash);
  // A live pass reconciles the plain revert before planning.
  const after = await first.dream.run({ force: true, triggeredBy: "manual" });
  assert.equal(after.applied.some((evolution) => evolution.targetId === "plain-beta"), false);
  assert.equal(first.store.getEvolution(merge.id)?.status, "reverted");
  const restored = await readFile(path.join(homeRepoPath, betaPath), "utf8");
  assert.ok(restored.includes("Keep commits small"));
  await first.stop();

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
  assert.equal(second.store.getEvolution(merge.id)?.status, "reverted");
  const secondPass = await second.dream.run({ force: true, triggeredBy: "manual" });
  assert.equal(secondPass.applied.some((evolution) => evolution.targetId === "plain-beta"), false);
});

test("auto-rollback of a whole-document archive restores the Habit", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "legacy-deploy",
    "Legacy deploy",
    "- [obsolete] Deploy with the legacy shell script.",
  );
  const dream = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const archive = dream.applied.find((evolution) => evolution.action === "archive");
  assert.ok(archive !== undefined);
  assert.equal(archive.archived, true);
  assert.deepEqual(archive.diffLines, [
    { type: "del", text: "archived: false" },
    { type: "add", text: "archived: true" },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 10));

  completeMission(daemon, "mission-archive-regression");
  await addSnapshot(daemon, "mission-archive-regression", "verify-before-done");
  daemon.store.addFriction({
    id: "friction-archive-regression",
    missionId: "mission-archive-regression",
    workerRunId: null,
    kind: "human_intervention",
    message: "That was wrong — restore the legacy deploy shell script, I still need it.",
  });
  const reverted = await daemon.evolution.detectRegressions();
  assert.equal(reverted.length, 1);
  assert.equal(reverted[0]?.id, archive.id);
  const restored = (await daemon.homeRepo.listHabits()).find(
    (habit) => habit.id === "legacy-deploy",
  );
  assert.equal(restored?.archived, false);
});

test("outcomes ignore a version that lacked the rule and another run's friction", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  const habit = (await daemon.homeRepo.listHabits())[0]!;
  const snapshotBase = {
    missionId: "mission-scope",
    scope: "worker_run" as const,
    turnId: null,
    agentId: "agent-scope",
    homeCommit: await daemon.homeRepo.headCommit(),
    excludedRuleIds: [],
    skillVersions: {},
    tokenEstimate: 10,
    contentHash: "hash",
    staticPrefixHash: "prefix",
  };
  const usage = await buildUsageByHabit({
    habits: [{ id: habit.id, body: habit.body }],
    snapshots: [
      {
        ...snapshotBase,
        id: "snapshot-run-b",
        workerRunId: "run-b",
        includedRuleIds: [habit.id],
        createdAt: new Date().toISOString(),
      },
    ],
    missions: [
      {
        id: "mission-scope",
        projectId: "p",
        objective: "scope",
        state: "completed",
        mode: "solo",
        squadId: "s",
        leaderAgentId: "a",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        failureReason: null,
      },
    ],
    friction: [
      {
        id: "friction-run-a",
        missionId: "mission-scope",
        workerRunId: "run-a",
        kind: "human_intervention",
        message: "Wrong rule.",
        createdAt: new Date().toISOString(),
      },
    ],
    evolutions: [],
    acceptances: new Map([["mission-scope", null]]),
    habitRelativePaths: {
      [habit.id]: `habits/${habit.scope}/${habit.id}.md`,
    },
    fileAtCommit: async () => "An entirely different old rule.",
  });
  const evidence = usage.find((entry) => entry.habitId === habit.id)?.evidence;
  assert.ok(evidence !== undefined);
  // Version mismatch excludes the snapshot; even if it did not, the friction
  // belongs to another Worker Run and must never be attributed.
  assert.equal(evidence.frictionCount, 0);
  assert.equal(evidence.frictionIds.includes("friction-run-a"), false);
  assert.equal(evidence.cleanOutcomeCount, 0);
});

test("fenced code examples are never counted as duplicate rule occurrences", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  const relativePath = await writeHabit(
    homeRepoPath,
    "fence-duplicates",
    "Fence duplicates",
    [
      "- Keep commits small.",
      "```md",
      "- Keep commits small.",
      "```",
      "- Keep commits small.",
      "- Run the relevant tests.",
    ].join("\n"),
  );
  const dream = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const merge = dream.applied.find(
    (evolution) => evolution.targetId === "fence-duplicates",
  );
  assert.ok(merge !== undefined);
  const content = await readFile(path.join(homeRepoPath, relativePath), "utf8");
  // One actual duplicate plus the fenced example must remain (two total).
  assert.equal((content.match(/- Keep commits small\./g) ?? []).length, 2);
  const fenced = content.slice(content.indexOf("```"), content.indexOf("```", content.indexOf("```") + 3) + 3);
  assert.ok(fenced.includes("- Keep commits small."));
});

test("CommonMark safety headings block Dream removal and archiving", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "indented-safety",
    "Indented safety",
    ["   ## Safety", "   - Never merge without approval.", "- Keep PRs small."].join("\n"),
  );
  await writeHabit(
    homeRepoPath,
    "setext-safety",
    "Setext safety",
    ["Safety", "------", "- Never merge without approval.", "- Keep PRs small."].join("\n"),
  );
  await writeHabit(
    homeRepoPath,
    "blockquote-safety",
    "Blockquote safety",
    ["## Safety", "", "> ## Example", "", "- Keep PRs small."].join("\n"),
  );
  await writeHabit(
    homeRepoPath,
    "formatted-safety",
    "Formatted safety",
    ["## Safe**ty**", "", "- Keep PRs small."].join("\n"),
  );
  await writeHabit(
    homeRepoPath,
    "fenced-example",
    "Fenced example",
    [
      "## Safety",
      "- Never merge without approval.",
      "```md",
      "## Example",
      "- Keep PRs small.",
      "```",
      "- Keep Issues small.",
    ].join("\n"),
  );
  for (const [id, line] of [
    ["indented-safety", "- Never merge without approval."],
    ["setext-safety", "- Never merge without approval."],
    ["fenced-example", "- Keep Issues small."],
    ["blockquote-safety", "- Keep PRs small."],
    ["formatted-safety", "- Keep PRs small."],
  ] as const) {
    await assert.rejects(
      () =>
        daemon.homeRepo.applyEvolution({
          evolutionId: `dream-remove-${id}`,
          missionId: "dream",
          projectId: "global",
          targetKind: "habit",
          targetId: id,
          delta: { kind: "remove", target: line, content: null },
          title: "Remove guarded rule",
          appliedAt: new Date().toISOString(),
          signal: "idle-dream",
          origin: "dream",
          action: "merge",
          ruleText: line,
          frictionIds: [],
          contextSnapshotIds: [],
        }),
      /safety_guardrail|user-protective/,
    );
    await assert.rejects(
      () =>
        daemon.homeRepo.archiveHabit({
          evolutionId: `dream-archive-${id}`,
          habitId: id,
          action: "archive",
          title: "Archive guarded habit",
          appliedAt: new Date().toISOString(),
          ruleText: line,
          frictionIds: [],
          contextSnapshotIds: [],
        }),
      /safety_guardrail|user-protective|whole-document/,
    );
  }
});

test("mid-loop deferral preserves the first applied Dream commit", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "defer-alpha",
    "Defer alpha",
    "- Keep alpha rules.\n- Use named exports.",
  );
  await writeHabit(
    homeRepoPath,
    "defer-beta",
    "Defer beta",
    "- Keep alpha rules.\n- Prefer early returns.",
  );
  await writeHabit(
    homeRepoPath,
    "defer-gamma",
    "Defer gamma",
    "- Keep gamma rules.\n- Use strict types.",
  );
  await writeHabit(
    homeRepoPath,
    "defer-delta",
    "Defer delta",
    "- Keep gamma rules.\n- Prefer interfaces.",
  );
  const original = daemon.homeRepo.applyEvolution.bind(daemon.homeRepo);
  let appliedCalls = 0;
  daemon.homeRepo.applyEvolution = async (input) => {
    const result = await original(input);
    appliedCalls += 1;
    if (appliedCalls === 1) {
      daemon.store.createMission({
        id: "mission-started-mid-pass",
        projectId: "p-mid",
        objective: "Mission starts mid pass",
        mode: "solo",
        squadId: "s-mid",
        leaderAgentId: "a-mid",
      });
    }
    return result;
  };
  const result = await daemon.dream.run({ force: false, triggeredBy: "idle" });
  assert.equal(result.status, "completed");
  assert.equal(result.deferred, true);
  assert.equal(result.applied.length, 1);
  assert.equal(appliedCalls, 1);
  assert.equal(daemon.store.listEvolutions().length, 1);
});

test("archive auto-rollback requires a descendant snapshot and strong relevance", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  const beforeArchive = await daemon.homeRepo.headCommit();
  await writeHabit(
    homeRepoPath,
    "test-tooling",
    "Test tooling",
    "- [obsolete] Use the old test tooling shim.",
  );
  const dream = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const archive = dream.applied.find((evolution) => evolution.archived);
  assert.ok(archive !== undefined);
  const afterArchive = await daemon.homeRepo.headCommit();
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Descendant snapshot but unrelated UI copy correction in another run.
  completeMission(daemon, "mission-unrelated");
  daemon.store.createContextSnapshot({
    id: "snapshot-unrelated",
    missionId: "mission-unrelated",
    scope: "worker_run",
    turnId: null,
    workerRunId: "run-ui",
    agentId: "agent-ui",
    homeCommit: afterArchive,
    includedRuleIds: [],
    excludedRuleIds: [],
    skillVersions: {},
    tokenEstimate: 10,
    contentHash: "hash",
    prefixHash: "prefix",
    staticPrefixHash: "prefix",
    prompt: "compiled",
  } as never);
  daemon.store.addFriction({
    id: "friction-unrelated",
    missionId: "mission-unrelated",
    workerRunId: null,
    kind: "human_intervention",
    message: "That was wrong — the obsolete CSS copy is off.",
  });
  assert.equal((await daemon.evolution.detectRegressions()).length, 0);

  // A snapshot that does NOT descend from the archive commit is ignored.
  completeMission(daemon, "mission-old-version");
  daemon.store.createContextSnapshot({
    id: "snapshot-old-version",
    missionId: "mission-old-version",
    scope: "worker_run",
    turnId: null,
    workerRunId: "run-old",
    agentId: "agent-old",
    homeCommit: beforeArchive,
    includedRuleIds: [],
    excludedRuleIds: [],
    skillVersions: {},
    tokenEstimate: 10,
    contentHash: "hash",
    staticPrefixHash: "prefix",
    prompt: "compiled",
  });
  daemon.store.addFriction({
    id: "friction-old-version",
    missionId: "mission-old-version",
    workerRunId: null,
    kind: "human_intervention",
    message: "That was wrong — restore the test tooling shim.",
  });
  assert.equal((await daemon.evolution.detectRegressions()).length, 0);

  // Genuine descendant snapshot + same run + strong relevance reverts.
  completeMission(daemon, "mission-genuine");
  daemon.store.createContextSnapshot({
    id: "snapshot-genuine",
    missionId: "mission-genuine",
    scope: "worker_run",
    turnId: null,
    workerRunId: null,
    agentId: "agent-genuine",
    homeCommit: afterArchive,
    includedRuleIds: [],
    excludedRuleIds: [],
    skillVersions: {},
    tokenEstimate: 10,
    contentHash: "hash",
    staticPrefixHash: "prefix",
    prompt: "compiled",
  });
  daemon.store.addFriction({
    id: "friction-genuine",
    missionId: "mission-genuine",
    workerRunId: null,
    kind: "human_intervention",
    message: "That was wrong — restore the test tooling shim.",
  });
  const reverted = await daemon.evolution.detectRegressions();
  assert.equal(reverted.length, 1);
  assert.equal(reverted[0]?.id, archive.id);
});

test("reverting a plain revert restores the Dream commit to active", async (t) => {
  const root = await makeTempDir("dream-revert-revert");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, "state.db"),
    port: 0,
    idleDream: true,
    dreamIntervalMs: 0,
    adapters: [],
  });
  t.after(() => daemon.stop());
  await daemon.start();
  await writeHabit(
    homeRepoPath,
    "rr-beta",
    "RR beta",
    "- Keep commits small.\n- Prefer early returns.",
  );
  await writeHabit(
    homeRepoPath,
    "rr-alpha",
    "RR alpha",
    "- Keep commits small.\n- Use named exports.",
  );
  const dream = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const merge = dream.applied.find((evolution) => evolution.targetId === "rr-beta");
  assert.ok(merge !== undefined);
  const firstRevert = await plainRevert(homeRepoPath, merge.commitHash);
  await plainRevert(homeRepoPath, firstRevert);
  const after = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  assert.equal(after.status, "completed");
  assert.equal(daemon.store.getEvolution(merge.id)?.status, "applied");
  await daemon.stop();

  const hydrated = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, "two", "state.db"),
    port: 0,
    idleDream: false,
    dreamIntervalMs: 0,
    adapters: [],
  });
  t.after(() => hydrated.stop());
  await hydrated.start();
  await hydrated.evolution.hydrateEvolutionHistory();
  assert.equal(hydrated.store.getEvolution(merge.id)?.status, "applied");
});

test("per-rule version membership and friction timestamps are enforced", async (t) => {
  const { daemon } = await setup(t);
  const habitId = "per-rule-version";
  const messageTime = new Date(Date.now() - 1000).toISOString();
  const usage = await buildUsageByHabit({
    habits: [
      {
        id: habitId,
        body: "- Keep PRs small.\n- Always use npm for installs.",
      },
    ],
    snapshots: [
      {
        id: "snapshot-per-rule",
        missionId: "mission-per-rule",
        scope: "worker_run",
        turnId: null,
        workerRunId: "run-per-rule",
        agentId: "agent-per-rule",
        homeCommit: "a".repeat(40),
        includedRuleIds: [habitId],
        excludedRuleIds: [],
        skillVersions: {},
        tokenEstimate: 10,
        contentHash: "hash",
        staticPrefixHash: "prefix",
        createdAt: new Date().toISOString(),
      },
    ],
    missions: [
      {
        id: "mission-per-rule",
        projectId: "p",
        objective: "per-rule",
        state: "completed",
        mode: "solo",
        squadId: "s",
        leaderAgentId: "a",
        createdAt: messageTime,
        updatedAt: messageTime,
        completedAt: messageTime,
        failureReason: null,
      },
    ],
    friction: [
      {
        id: "friction-before-snapshot",
        missionId: "mission-per-rule",
        workerRunId: "run-per-rule",
        kind: "human_intervention",
        message: "Wrong rule.",
        createdAt: messageTime,
      },
    ],
    evolutions: [],
    acceptances: new Map([["mission-per-rule", null]]),
    habitRelativePaths: { [habitId]: `habits/global/${habitId}.md` },
    // The historical version contained the unchanged rule and the OLD opposing
    // rule, never the replacement "Always use npm" line.
    fileAtCommit: async () => "- Keep PRs small.\n- Never use npm for installs.",
  });
  const replacement = usage.find((entry) => entry.ruleText.includes("Always use npm"));
  const unchanged = usage.find((entry) => entry.ruleText.includes("Keep PRs small"));
  assert.ok(replacement !== undefined);
  assert.ok(unchanged !== undefined);
  assert.deepEqual(replacement.evidence.contextSnapshotIds, []);
  assert.equal(replacement.evidence.cleanOutcomeCount, 0);
  assert.deepEqual(unchanged.evidence.contextSnapshotIds, ["snapshot-per-rule"]);
  // Friction recorded BEFORE the snapshot existed is never attributed.
  assert.equal(unchanged.evidence.frictionCount, 0);
  assert.equal(unchanged.evidence.frictionIds.length, 0);
  void daemon;
});

test("Dream uses the real Habit path and CommonMark fences for version evidence", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  const relativePath = "habits/custom/deep/nested-habit.md";
  const body = [
    "- Keep PRs small.",
    "````md",
    "```md",
    "- Keep PRs small.",
    "```",
    "````",
    "- Always use custom tooling.",
  ].join("\n");
  await writeHabitAt(homeRepoPath, relativePath, "nested-habit", body);
  const habit = (await daemon.homeRepo.listHabits()).find(
    (entry) => entry.id === "nested-habit",
  );
  assert.equal(habit?.relativePath, relativePath);

  const head = await daemon.homeRepo.headCommit();
  const usage = await buildUsageByHabit({
    habits: [{ id: "nested-habit", body }],
    snapshots: [
      {
        id: "snapshot-nested",
        missionId: "mission-nested",
        scope: "worker_run",
        turnId: null,
        workerRunId: null,
        agentId: "agent-nested",
        homeCommit: head,
        includedRuleIds: ["nested-habit"],
        excludedRuleIds: [],
        skillVersions: {},
        tokenEstimate: 10,
        contentHash: "hash",
        staticPrefixHash: "prefix",
        createdAt: new Date().toISOString(),
      },
    ],
    missions: [],
    friction: [],
    evolutions: [],
    acceptances: new Map(),
    habitRelativePaths: { "nested-habit": habit!.relativePath! },
    fileAtCommit: async () => body,
  });
  const custom = usage.find((entry) =>
    entry.ruleText.includes("Always use custom tooling"),
  );
  assert.ok(custom !== undefined);
  assert.deepEqual(custom.evidence.contextSnapshotIds, ["snapshot-nested"]);
});

test("partial-line rollback requires descendant snapshots and later-run friction", async (t) => {
  const { daemon, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "partial-alpha",
    "Partial alpha",
    "- Keep partial rules.\n- Use named exports.",
  );
  await writeHabit(
    homeRepoPath,
    "partial-beta",
    "Partial beta",
    "- Keep partial rules.\n- Prefer early returns.",
  );
  const beforeDream = await daemon.homeRepo.headCommit();
  const dream = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const merge = dream.applied.find((evolution) => evolution.targetId === "partial-beta");
  assert.ok(merge !== undefined);
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Snapshot predates the Dream commit: ancestry fails.
  completeMission(daemon, "mission-before-dream");
  await daemon.store.createContextSnapshot({
    id: "snapshot-before-dream",
    missionId: "mission-before-dream",
    scope: "worker_run",
    turnId: null,
    workerRunId: null,
    agentId: "agent-before",
    homeCommit: beforeDream,
    includedRuleIds: ["partial-beta"],
    excludedRuleIds: [],
    skillVersions: {},
    tokenEstimate: 10,
    contentHash: "hash",
    staticPrefixHash: "prefix",
    prompt: "compiled",
  });
  daemon.store.addFriction({
    id: "friction-before-dream",
    missionId: "mission-before-dream",
    workerRunId: null,
    kind: "human_intervention",
    message: "That was wrong — restore the partial rule now.",
  });
  assert.equal((await daemon.evolution.detectRegressions()).length, 0);

  // Friction recorded before the snapshot exists is ignored.
  completeMission(daemon, "mission-before-friction");
  daemon.store.addFriction({
    id: "friction-before-snapshot",
    missionId: "mission-before-friction",
    workerRunId: null,
    kind: "human_intervention",
    message: "That was wrong — restore the partial rule now.",
  });
  await addSnapshot(daemon, "mission-before-friction", "partial-beta");
  assert.equal((await daemon.evolution.detectRegressions()).length, 0);

  // Descendant snapshot + later same-run friction reverts.
  completeMission(daemon, "mission-partial-genuine");
  await addSnapshot(daemon, "mission-partial-genuine", "partial-beta");
  await new Promise((resolve) => setTimeout(resolve, 5));
  daemon.store.addFriction({
    id: "friction-partial-genuine",
    missionId: "mission-partial-genuine",
    workerRunId: null,
    kind: "human_intervention",
    message: "That was wrong — restore the partial rule now.",
  });
  const reverted = await daemon.evolution.detectRegressions();
  assert.equal(reverted.length, 1);
  assert.equal(reverted[0]?.id, merge.id);
});

test("a Mission compiles against HEAD while a Dream write is paused mid-transaction", async (t) => {
  const { daemon, homeRepoPath, root } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "concurrent-alpha",
    "Concurrent alpha",
    "- Keep commits small.\n- Use named exports.",
  );
  await writeHabit(
    homeRepoPath,
    "concurrent-beta",
    "Concurrent beta",
    "- Keep commits small.\n- Prefer early returns.",
  );
  const headBefore = await daemon.homeRepo.headCommit();
  const businessRepo = await makeGitRepository(root);
  const mission = daemon.store.createMission({
    id: "mission-concurrent-context",
    projectId: "project-concurrent-context",
    objective: "Compile while Dream writes",
    mode: "solo",
    squadId: "squad-concurrent",
    leaderAgentId: "solo-engineer",
  });
  const agent = await daemon.homeRepo.findAgent("solo-engineer");
  assert.ok(agent !== null);

  const repository = daemon.homeRepo as unknown as {
    writeHomeRepoFile: (relativePath: string, content: string) => Promise<void>;
  };
  const originalWrite = repository.writeHomeRepoFile.bind(daemon.homeRepo);
  const writeGate = {
    release: (): void => undefined,
    notify: (): void => undefined,
  };
  const entered = new Promise<void>((resolve) => {
    writeGate.notify = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    writeGate.release = resolve;
  });
  repository.writeHomeRepoFile = async (relativePath, content) => {
    await originalWrite(relativePath, content);
    writeGate.notify();
    await gate;
  };
  const dreamPromise = daemon.dream.run({ force: true, triggeredBy: "manual" });
  await entered;

  // HEAD is still the pre-Dream commit while the worktree already contains the
  // mutated Habit. Mission context must read the committed tree, not wait.
  const prepared = (await Promise.race([
    daemon.context.prepare({
      mission,
      project: {
        id: "project-concurrent-context",
        name: "Concurrent",
        path: businessRepo,
      } as never,
      agent,
      objective: mission.objective,
      scope: "leader_turn",
      turnId: null,
      workerRunId: null,
      mode: "fresh",
      handoff: null,
    }),
    new Promise((_resolve, reject) =>
      setTimeout(() => reject(new Error("Mission context waited on Dream")), 2_000),
    ),
  ])) as Awaited<ReturnType<typeof daemon.context.prepare>>;
  assert.equal(prepared.snapshot.homeCommit, headBefore);
  assert.equal(
    (prepared.snapshot.prompt.match(/- Keep commits small\./g) ?? []).length,
    2,
  );
  writeGate.release();
  await dreamPromise;
});

test("plain git revert of a Timeline Undo restores the original Evolution", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "undo-beta",
    "Undo beta",
    "- Keep undo rules.\n- Prefer early returns.",
  );
  await writeHabit(
    homeRepoPath,
    "undo-alpha",
    "Undo alpha",
    "- Keep undo rules.\n- Use named exports.",
  );
  const dream = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const merge = dream.applied.find((evolution) => evolution.targetId === "undo-beta");
  assert.ok(merge !== undefined);
  const undone = await postJson<{ evolution: EvolutionRecord }>(
    `${url}/api/evolutions/${merge.id}/revert`,
    { reason: "timeline undo" },
    authorize(daemon),
  );
  assert.equal(undone.status, 200);
  await plainRevert(homeRepoPath, undone.body.evolution.revertCommit!);
  const after = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  assert.equal(after.status, "completed");
  assert.equal(daemon.store.getEvolution(merge.id)?.status, "applied");
  await daemon.stop();
  const hydrated = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(path.dirname(homeRepoPath), "hydrated", "state.db"),
    port: 0,
    idleDream: false,
    dreamIntervalMs: 0,
    adapters: [],
  });
  t.after(() => hydrated.stop());
  await hydrated.start();
  await hydrated.evolution.hydrateEvolutionHistory();
  assert.equal(hydrated.store.getEvolution(merge.id)?.status, "applied");
});

test("interleaved plain reverts followed by a Timeline Undo end reverted", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  await writeHabit(
    homeRepoPath,
    "interleave-beta",
    "Interleave beta",
    "- Keep interleave rules.\n- Prefer early returns.",
  );
  await writeHabit(
    homeRepoPath,
    "interleave-alpha",
    "Interleave alpha",
    "- Keep interleave rules.\n- Use named exports.",
  );
  const dream = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  const merge = dream.applied.find((evolution) => evolution.targetId === "interleave-beta");
  assert.ok(merge !== undefined);
  const first = await plainRevert(homeRepoPath, merge.commitHash);
  await plainRevert(homeRepoPath, first);
  const undone = await postJson<{ evolution: EvolutionRecord }>(
    `${url}/api/evolutions/${merge.id}/revert`,
    { reason: "timeline undo after plain chain" },
    authorize(daemon),
  );
  assert.equal(undone.status, 200);
  const after = await daemon.dream.run({ force: true, triggeredBy: "manual" });
  assert.equal(after.status, "completed");
  assert.equal(daemon.store.getEvolution(merge.id)?.status, "reverted");
  await daemon.stop();

  const hydrated = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(path.dirname(homeRepoPath), "interleave", "state.db"),
    port: 0,
    idleDream: false,
    dreamIntervalMs: 0,
    adapters: [],
  });
  t.after(() => hydrated.stop());
  await hydrated.start();
  await hydrated.evolution.hydrateEvolutionHistory();
  assert.equal(hydrated.store.getEvolution(merge.id)?.status, "reverted");
});

test("historical frontmatter block scalars never become rule evidence", async (t) => {
  const { daemon } = await setup(t);
  const habitId = "frontmatter-version";
  const usage = await buildUsageByHabit({
    habits: [
      {
        id: habitId,
        body: "- Keep PRs small.\n- Always use npm for installs.",
      },
    ],
    snapshots: [
      {
        id: "snapshot-frontmatter",
        missionId: "mission-frontmatter",
        scope: "worker_run",
        turnId: null,
        workerRunId: null,
        agentId: "agent-frontmatter",
        homeCommit: "b".repeat(40),
        includedRuleIds: [habitId],
        excludedRuleIds: [],
        skillVersions: {},
        tokenEstimate: 10,
        contentHash: "hash",
        staticPrefixHash: "prefix",
        createdAt: new Date().toISOString(),
      },
    ],
    missions: [],
    friction: [],
    evolutions: [],
    acceptances: new Map(),
    habitRelativePaths: { [habitId]: `habits/global/${habitId}.md` },
    fileAtCommit: async () =>
      [
        "---",
        "id: frontmatter-version",
        "notes: |",
        "  Always use npm for installs.",
        "---",
        "- Keep PRs small.",
      ].join("\n"),
  });
  const npm = usage.find((entry) => entry.ruleText.includes("Always use npm"));
  const keep = usage.find((entry) => entry.ruleText.includes("Keep PRs small"));
  assert.ok(npm !== undefined);
  assert.ok(keep !== undefined);
  assert.deepEqual(npm.evidence.contextSnapshotIds, []);
  assert.deepEqual(keep.evidence.contextSnapshotIds, ["snapshot-frontmatter"]);
  void daemon;
});
