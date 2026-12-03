import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { validateEvolutionWrite } from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { makeGitRepository, makeTempDir, removeDir, runGit } from "./helpers.ts";

const TARGET = "agents/coder.md";
const RULE = "Run the whole test suite, not only the file you touched.";
const ANSWER = JSON.stringify({
  lesson: "A single-file test run is not verification.",
  signal: "review-rejection",
  title: "Verify the whole suite",
  rationale: "The Mission Brief recorded a rejection after a single-file test run.",
  relativePath: TARGET,
  delta: { kind: "append", target: null, content: RULE },
  authorityImpact: "reinforce",
});

/** The reflection turn is the only Harness run with no canonical turn id. */
function isReflection(turnId: string | null | undefined): boolean {
  return turnId === null || turnId === undefined;
}

interface Setup {
  daemon: KuroDaemon;
  businessRepo: string;
  homeRepoPath: string;
  reflections: () => number;
}

async function setup(t: TestContext, options: { dailyLimit?: number; answer?: string; fail?: boolean } = {}): Promise<Setup> {
  const root = await makeTempDir("silent-evolution");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);
  let reflectionTurns = 0;
  const adapter = new FakeHarnessAdapter({
    delayMs: 1,
    onRun: async (request) => {
      if (isReflection(request.turnId)) {
        reflectionTurns += 1;
        return;
      }
      if (options.fail === true) throw new Error("the Leader turn exploded");
      await writeFile(path.join(request.projectPath, "work.txt"), "done\n", "utf8");
    },
    eventsFor: (request) => isReflection(request.turnId)
      ? [{ type: "output", text: `${options.answer ?? ANSWER}\n` }, { type: "completed", summary: "reflection recorded" }]
      : [{ type: "output", text: "Wrote work.txt\n" }, { type: "completed", summary: "done" }],
  });
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    adapters: [adapter],
    ...(options.dailyLimit !== undefined ? { evolutionDailyLimit: options.dailyLimit } : {}),
  });
  t.after(() => daemon.stop());
  return { daemon, businessRepo, homeRepoPath, reflections: () => reflectionTurns };
}

/** Runs one terminal Mission through the real v2 controller. */
async function runMission(
  daemon: KuroDaemon,
  businessRepo: string,
  options: { reject?: string } = {},
): Promise<string> {
  const mission = await daemon.missions.startMission({
    projectId: "silent-evolution",
    projectPath: businessRepo,
    mode: "solo",
    leader: { name: "solo", role: "Engineer", harness: "claude", skills: [], permissionMode: "workspace-write" },
    members: [],
    goal: "Add a health check endpoint",
  });
  await daemon.missions.settledAll();
  if (daemon.missions.getMission(mission.id)?.state === "failed") return mission.id;
  const brief = daemon.briefStoreV2.getBrief(mission.id);
  assert.ok(brief !== null);
  if (options.reject !== undefined) {
    daemon.briefStoreV2.updateBriefCas(mission.id, brief.version, { addRejected: [options.reject] });
  }
  await daemon.missions.acceptMission(mission.id, { strategy: "merge" });
  await daemon.missions.settledAll();
  return mission.id;
}

test("a signalled Mission commits ONE atomic rule, then a revert restores the bytes", async (t) => {
  const { daemon, businessRepo, homeRepoPath } = await setup(t);
  const target = path.join(homeRepoPath, TARGET);
  const beforeFile = await readFile(target, "utf8");
  const beforeHead = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);

  const missionId = await runMission(daemon, businessRepo, { reject: "one test file is not the suite" });
  await daemon.evolution.settledAll();

  const [evolution] = daemon.evolution.listEvolutions(missionId);
  assert.ok(evolution !== undefined, "one Evolution was committed");
  assert.equal(evolution.status, "applied");
  assert.equal(evolution.origin, "reflection");
  assert.equal(evolution.targetPath, TARGET);
  assert.deepEqual(evolution.delta, { kind: "append", target: null, content: RULE });
  assert.equal(evolution.signal, "review-rejection");

  const head = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);
  assert.equal(evolution.commitHash, head);
  assert.deepEqual(
    (await runGit(homeRepoPath, ["show", "--name-only", "--format=", head])).split("\n").filter(Boolean),
    [TARGET],
  );
  assert.match(await runGit(homeRepoPath, ["log", "-1", "--format=%B"]), new RegExp(`Kuro-Evolution-Id: ${evolution.id}`));
  assert.ok((await readFile(target, "utf8")).includes(RULE));
  assert.ok(head !== beforeHead);

  const reverted = await daemon.evolution.revert(evolution.id, { reason: "the rule did not help" });
  assert.equal(reverted.status, "reverted");
  assert.equal(await readFile(target, "utf8"), beforeFile);
});

test("a Mission with no observable signal skips without spending a Harness turn", async (t) => {
  const { daemon, businessRepo, reflections } = await setup(t);
  const missionId = await runMission(daemon, businessRepo);
  await daemon.evolution.settledAll();
  assert.equal(reflections(), 0, "no signal means no reflection turn");
  assert.deepEqual(daemon.evolution.listEvolutions(missionId), []);
});

test("a failed Mission is a signal, so it is reflected on", async (t) => {
  const { daemon, businessRepo, reflections } = await setup(t, { fail: true });
  const missionId = await runMission(daemon, businessRepo);
  await daemon.evolution.settledAll();
  assert.equal(daemon.missions.getMission(missionId)?.state, "failed");
  assert.equal(reflections(), 1);
});

test("the daily autonomous-write budget blocks a signalled Mission", async (t) => {
  const { daemon, businessRepo, reflections } = await setup(t, { dailyLimit: 0 });
  const missionId = await runMission(daemon, businessRepo, { reject: "please use pnpm" });
  await daemon.evolution.settledAll();
  assert.equal(reflections(), 0);
  assert.deepEqual(daemon.evolution.listEvolutions(missionId), []);
});

test("the write contract refuses escaping, locked, and configuration-bearing writes", () => {
  const delta = { kind: "append" as const, target: null, content: "Keep it simple." };
  const body = "- one rule";
  const codes = (input: Parameters<typeof validateEvolutionWrite>[0]) =>
    validateEvolutionWrite(input).map((violation) => violation.code);

  assert.deepEqual(codes({ relativePath: "projects/kuro/project.md", locked: false, delta, currentBody: body }), ["path_escape"]);
  assert.deepEqual(codes({ relativePath: "../secrets.md", locked: false, delta, currentBody: body }), ["path_escape"]);
  assert.deepEqual(codes({ relativePath: "/etc/rules.md", locked: false, delta, currentBody: body }), ["path_escape"]);
  assert.deepEqual(codes({ relativePath: "rules/ok.md", locked: true, delta, currentBody: body }), ["locked_target"]);
  assert.deepEqual(
    codes({ relativePath: "rules/ok.md", locked: false, delta: { ...delta, content: "---" }, currentBody: body }),
    ["reserved_frontmatter"],
  );
  for (const key of ["setupHook:", "verifyCommand:", "permissionMode:", "harness:", "args:", "locked:"]) {
    assert.deepEqual(
      codes({ relativePath: "rules/ok.md", locked: false, delta: { ...delta, content: `${key} whatever` }, currentBody: body }),
      ["reserved_frontmatter"],
      key,
    );
  }
  assert.deepEqual(codes({ relativePath: "projects/kuro/rules/style.md", locked: false, delta, currentBody: body }), []);
  assert.deepEqual(codes({ relativePath: "projects/kuro/notes/todo.md", locked: false, delta, currentBody: body }), []);
});
