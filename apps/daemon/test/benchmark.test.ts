import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { ChangeSetRecord, MissionDetail, TaskRecord } from "@kuro/core";
import {
  BENCHMARK_USAGE,
  BenchmarkCliError,
  parseBenchmarkArgs,
} from "../src/benchmark/cli.ts";
import {
  BenchmarkGitError,
  renderBenchmarkReport,
  runBenchmark,
  verifyDelivery,
  type BenchmarkReport,
} from "../src/benchmark/runner.ts";
import {
  BENCHMARK_COMPARISONS,
  BENCHMARK_SCENARIOS,
  BENCHMARK_TASKS,
} from "../src/benchmark/suite.ts";
import {
  getJson,
  gitCommit,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  runGit,
} from "./helpers.ts";
import {
  assignDaemonTasks,
  initBenchmarkRepository,
  waitForLeaderSettled,
  waitForTerminal,
} from "../src/benchmark/runner.ts";
import { BENCHMARK_TASKS as SUITE_TASKS } from "../src/benchmark/suite.ts";
import {
  BENCHMARK_SQUAD_NO_REVIEWER,
  BENCHMARK_SQUAD_WITH_REVIEWER,
  runBenchmark as runBenchmarkForSquads,
} from "../src/benchmark/runner.ts";

/**
 * The comparative Benchmark (Issue #11, ADR-0014). One real benchmark run backs
 * every assertion: the report is not a mock, it is the same artifact a developer
 * gets from `pnpm benchmark`, produced with `FakeHarnessAdapter` against real
 * temporary Git repositories and real Daemons.
 *
 * `pnpm test` must never invoke a real CLI. The optional real-CLI mode is
 * covered at its seam: it only swaps the adapters, and the same task suite,
 * verification, and metrics are reused.
 */

/** Every direct task verification in this file runs the deterministic mode. */
const FAKE_CONTEXT = { mode: "fake" } as const;

let cached: Promise<BenchmarkReport> | null = null;

function benchmark(): Promise<BenchmarkReport> {
  cached ??= runBenchmark({ now: () => new Date("2026-01-01T00:00:00.000Z") });
  return cached;
}

function scenario(report: BenchmarkReport, id: string) {
  const found = report.scenarios.find((entry) => entry.id === id);
  assert.ok(found, `missing scenario ${id}`);
  return found;
}

test("the benchmark covers Solo vs Squad, Reviewer, and Evolution as required comparisons", async () => {
  const report = await benchmark();

  assert.equal(report.schemaVersion, 1);
  assert.equal(report.mode, "fake");
  assert.equal(report.generatedAt, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(
    report.scenarios.map((entry) => entry.id),
    BENCHMARK_SCENARIOS.map((entry) => entry.id),
  );
  assert.deepEqual(
    report.comparisons.map((comparison) => comparison.axis),
    BENCHMARK_COMPARISONS.map((comparison) => comparison.axis),
  );
  assert.deepEqual(
    report.tasks.map((task) => task.id),
    BENCHMARK_TASKS.map((task) => task.id),
  );

  for (const entry of report.scenarios) {
    assert.equal(entry.passes.length, 2, `${entry.id} must run both passes`);
    for (const pass of entry.passes) {
      assert.equal(pass.finalState, "completed", `${entry.id} pass ${pass.pass}`);
      assert.equal(pass.tasks.length, BENCHMARK_TASKS.length);
      // Every required metric is a real number, not a placeholder.
      for (const value of [
        pass.durationMs,
        pass.tasksPassed,
        pass.deliveries,
        pass.workerRuns,
        pass.reworkAttempts,
        pass.reviews,
        pass.rejectedReviews,
        pass.friction,
        pass.humanInterventions,
        pass.inputTokens,
        pass.outputTokens,
      ]) {
        assert.equal(Number.isFinite(value), true);
        assert.ok(value >= 0);
      }
      assert.ok(pass.durationMs > 0, "wall-clock duration is measured");
      assert.ok(pass.inputTokens > 0, "token usage is persisted by the Daemon");
      // The reproducible matrix injects no intervention: any difference in that
      // variable would confound every axis.
      assert.equal(pass.humanInterventions, 0);
    }
    assert.ok(entry.totals.taskPassRate >= 0 && entry.totals.taskPassRate <= 1);
    assert.ok(entry.totals.reworkRate >= 0 && entry.totals.reworkRate <= 1);
  }
});

test("each axis compares two scenarios that differ in exactly one variable", async () => {
  // The invariant is checked against the SHIPPED matrix, not only against the
  // comparisons a particular run produced: an empty scenario list would
  // otherwise produce zero comparisons and skip the check entirely.
  const known = new Map(BENCHMARK_SCENARIOS.map((entry) => [entry.id, entry]));
  assert.equal(BENCHMARK_COMPARISONS.length, 3);
  for (const comparison of BENCHMARK_COMPARISONS) {
    const left = known.get(comparison.left);
    const right = known.get(comparison.right);
    assert.ok(left, `missing scenario ${comparison.left}`);
    assert.ok(right, `missing scenario ${comparison.right}`);
    const differing = (["solo", "reviewer", "evolution"] as const).filter(
      (key) => left[key] !== right[key],
    );
    assert.deepEqual(
      differing,
      [comparison.axis === "solo-vs-squad" ? "solo" : comparison.axis],
      `${comparison.axis} must differ in exactly its own variable`,
    );
    assert.equal(left.passes, right.passes);
  }

  const report = await benchmark();
  for (const comparison of report.comparisons) {
    const left = scenario(report, comparison.left);
    const right = scenario(report, comparison.right);
    const differing = (["solo", "reviewer", "evolution"] as const).filter(
      (key) => left.config[key] !== right.config[key],
    );
    assert.equal(
      differing.length,
      1,
      `${comparison.axis} must differ in exactly one variable, differs in ${differing.join(", ")}`,
    );
    assert.equal(left.passes.length, right.passes.length);
    // A comparison reports BOTH sides plus the delta, never just the candidate.
    assert.deepEqual(comparison.leftMetrics, {
      taskPassRate: left.totals.taskPassRate,
      reworkRate: left.totals.reworkRate,
      humanInterventions: left.totals.humanInterventions,
      totalTokens: left.totals.totalTokens,
      durationMs: left.totals.durationMs,
    });
    assert.deepEqual(comparison.rightMetrics, {
      taskPassRate: right.totals.taskPassRate,
      reworkRate: right.totals.reworkRate,
      humanInterventions: right.totals.humanInterventions,
      totalTokens: right.totals.totalTokens,
      durationMs: right.totals.durationMs,
    });
  }
});

test("a Reviewer turns undocumented deliveries into rework and delivered quality", async () => {
  const report = await benchmark();
  const withoutReviewer = scenario(report, "squad-frozen");
  const withReviewer = scenario(report, "squad-reviewed-frozen");

  // The controlled defect is real: without a Reviewer the incomplete deliveries
  // are accepted, so the task suite's acceptance criteria are not met.
  assert.ok(
    withoutReviewer.totals.taskPassRate < 1,
    `expected a failing Solo/Squad baseline, got ${withoutReviewer.totals.taskPassRate}`,
  );
  assert.equal(withReviewer.totals.taskPassRate, 1);
  assert.equal(withoutReviewer.totals.reworkRate, 0);
  assert.ok(
    withReviewer.totals.reworkRate > 0,
    "a rejection must start a rework Worker Run",
  );
  assert.ok(withReviewer.totals.rejectedReviews > 0);
  // Reviewing costs tokens and time: that trade-off is the point of the axis.
  assert.ok(withReviewer.totals.totalTokens > withoutReviewer.totals.totalTokens);

  const comparison = report.comparisons.find(
    (entry) => entry.axis === "reviewer",
  );
  assert.ok(comparison);
  assert.equal(comparison.left, "squad-frozen");
  assert.equal(comparison.right, "squad-reviewed-frozen");
  assert.ok(comparison.delta.taskPassRate > 0);
  assert.ok(comparison.delta.reworkRate > 0);
});

test("autonomous Evolution learns the Habit and removes the recurring rework", async () => {
  const report = await benchmark();
  const frozen = scenario(report, "squad-reviewed-frozen");
  const evolving = scenario(report, "squad-reviewed-evolution");

  // No Evolution commit without consent (ADR-0005): frozen rules never write.
  assert.equal(frozen.totals.evolutionCommits, 0);
  assert.equal(evolving.totals.evolutionCommits, 1);

  // Pass 1 teaches the Documented-Exports Habit through Reviewer friction.
  const first = evolving.passes[0];
  assert.ok(first);
  assert.ok(first.rejectedReviews > 0);
  assert.ok(first.reworkAttempts > 0);
  assert.equal(first.evolutionCommits, 1);

  // Pass 2 applies the learned Habit BEFORE the Reviewer, so the same tasks need
  // no rework at all — while the frozen scenario keeps paying for it.
  const second = evolving.passes[1];
  const frozenSecond = frozen.passes[1];
  assert.ok(second);
  assert.ok(frozenSecond);
  assert.equal(second.reworkAttempts, 0);
  assert.equal(second.rejectedReviews, 0);
  assert.ok(
    frozenSecond.reworkAttempts > 0,
    "frozen rules must keep reworking the same defect",
  );
  assert.equal(second.tasksPassed, second.tasks.length);
  assert.equal(frozenSecond.tasksPassed, frozenSecond.tasks.length);

  // Learning also reduces spend: the second pass buys fewer Worker Runs.
  assert.ok(
    second.inputTokens + second.outputTokens <
      frozenSecond.inputTokens + frozenSecond.outputTokens,
  );

  const comparison = report.comparisons.find(
    (entry) => entry.axis === "evolution",
  );
  assert.ok(comparison);
  assert.ok(comparison.delta.reworkRate < 0);
});

test("Solo is a real execution mode: it delivers a verified ChangeSet without a Leader", async () => {
  const report = await benchmark();
  const solo = scenario(report, "solo-frozen");
  const squad = scenario(report, "squad-frozen");

  // A Solo Mission is one Agent doing the work, and its delivery is
  // commit-bounded exactly like a delegated Worker Run's.
  for (const pass of solo.passes) {
    assert.equal(pass.deliveries, 1, "a Solo Mission delivers one ChangeSet");
    assert.equal(pass.workerRuns, 1);
    assert.equal(pass.reviews, 0);
  }
  // Same frozen rules, so the delivered quality is the same as the Squad's; the
  // difference is delegation overhead and human oversight.
  for (const pass of squad.passes) {
    assert.equal(pass.deliveries, BENCHMARK_TASKS.length);
  }
  assert.equal(solo.totals.taskPassRate, squad.totals.taskPassRate);
  assert.ok(solo.totals.totalTokens < squad.totals.totalTokens);
});

test("the human-interventions metric counts a real authenticated user message", async () => {
  // One pass, so the intervention seam fires exactly once. The scripted Worker
  // announces the moment it is awaiting its interjection pipe, which makes the
  // send deterministic: no sleep and no race with the run starting.
  const squadScenario = BENCHMARK_SCENARIOS[1];
  assert.ok(squadScenario);
  const onePass = {
    ...squadScenario,
    id: "squad-intervention",
    passes: 1,
  };
  let signalAwaiting: (() => void) | null = null;
  const awaiting = new Promise<void>((resolve) => {
    signalAwaiting = resolve;
  });
  let observedDelivery: unknown = null;

  const report = await runBenchmark({
    scenarios: [onePass],
    awaitInterjection: true,
    onInterjectionAwaiting: () => signalAwaiting?.(),
    intervene: async ({ url, missionId, workerRunId, controlToken }) => {
      await awaiting;
      const response = await fetch(
        `${url}/api/missions/${missionId}/worker-runs/${workerRunId}/message`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${controlToken}`,
          },
          body: JSON.stringify({
            workerRunId,
            message: "Use the named export style the Project already follows.",
          }),
        },
      );
      assert.equal(response.status, 202);
      observedDelivery = await response.json();
    },
  });

  // The Daemon reports the delivery honestly: a live steering message delivered
  // to the awaiting Worker (never a queued follow-up attempt).
  const delivered = observedDelivery as {
    deliveredLive?: boolean;
    strategy?: string;
    intervention?: { source?: string };
  };
  assert.equal(delivered.deliveredLive, true);
  assert.equal(delivered.strategy, "direct");
  assert.equal(delivered.intervention?.source, "user");
  const pass = report.scenarios[0]?.passes[0];
  assert.ok(pass);
  // The intervention is recorded, counted, and did NOT degrade into a rework run.
  assert.equal(pass.humanInterventions, 1);
  assert.equal(pass.reworkAttempts, 0);
  assert.equal(pass.finalState, "completed");
  // The delivered quality is the frozen baseline (no Reviewer): the intervention
  // changed how the run was steered, not what the scenario is designed to prove.
  assert.equal(pass.tasksPassed, 1);
});

test("task outcomes are matched by taskId, even when a Task is missing or reworked last", async (t) => {
  const root = await makeTempDir("benchmark-verify");
  t.after(() => removeDir(root));
  const repo = path.join(root, "repo");
  await mkdir(repo, { recursive: true });
  await runGit(root, ["init", "--initial-branch=main", repo]);
  await runGit(repo, ["add", "--all"]);

  const [helper, surface, tests] = BENCHMARK_TASKS;
  assert.ok(helper && surface && tests);

  const commit = async (
    files: Record<string, string>,
    message: string,
  ): Promise<string> => {
    for (const [relativePath, content] of Object.entries(files)) {
      const absolute = path.join(repo, relativePath);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, content, "utf8");
    }
    await runGit(repo, ["add", "--all"]);
    await runGit(repo, [
      "-c",
      "user.name=Benchmark",
      "-c",
      "user.email=benchmark@kuro.local",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--no-verify",
      "-m",
      message,
    ]);
    return runGit(repo, ["rev-parse", "HEAD"]);
  };

  // Task 1 is delivered WITHOUT docs, Task 2 with docs, then Task 1 is reworked.
  const helperFirst = await commit(
    helper.content({ documentedExports: false }),
    "feat: undocumented helper",
  );
  const surfaceHead = await commit(
    surface.content({ documentedExports: true }),
    "feat: public surface",
  );
  const helperRework = await commit(
    helper.content({ documentedExports: true }),
    "fix: document the helper",
  );

  const changeSet = (
    id: string,
    taskId: string,
    headCommit: string,
  ): ChangeSetRecord => ({
    id,
    missionId: "mission-1",
    taskId,
    workerRunId: `run-${id}`,
    baseCommit: helperFirst,
    headCommit,
    branch: `kuro/mission-1/${id}`,
    changedFiles: [],
    diffStat: { filesChanged: 0, insertions: 0, deletions: 0 },
    patch: "",
    createdAt: "2026-01-01T00:00:00.000Z",
  });

  const task = (id: string, objective: string): TaskRecord => ({
    id,
    missionId: "mission-1",
    objective,
    acceptanceCriteria: [],
    writeScope: [],
    dependsOn: [],
    state: "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

  // Task 1 has TWO deliveries (its rework is created LAST), Task 2 has one, and
  // Task 3 delivered nothing at all.
  const detail = {
    mission: {
      id: "mission-1",
      projectId: "project-1",
      objective: "Deliver the task suite",
      state: "completed",
      mode: "squad",
      squadId: "starter-squad",
      leaderAgentId: "solo-engineer",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:00.000Z",
      failureReason: null,
    },
    tasks: [
      task(helper.id, helper.objective),
      task(surface.id, surface.objective),
      task(tests.id, tests.objective),
    ],
    workerRuns: [],
    changeSets: [
      changeSet("cs-helper-1", helper.id, helperFirst),
      changeSet("cs-surface-1", surface.id, surfaceHead),
      changeSet("cs-helper-2", helper.id, helperRework),
    ],
    friction: [],
    events: [],
    plans: [],
    reviews: [],
    integration: null,
    acceptance: null,
    humanInterventions: [],
    permissionRequests: [],
  } as unknown as MissionDetail;

  const outcomes = await verifyDelivery({
    repo,
    detail,
    tasks: BENCHMARK_TASKS,
    solo: false,
  });

  assert.equal(outcomes.length, 3);
  const [helperOutcome, surfaceOutcome, testsOutcome] = outcomes;
  // The helper is graded against its LATEST (reworked) delivery, not the first.
  assert.equal(helperOutcome?.passed, true, helperOutcome?.detail);
  assert.equal(helperOutcome?.changeSetId, "cs-helper-2");
  // The surface keeps its own ChangeSet even though another Task was reworked
  // after it (an array-position lookup would have read the wrong commit).
  assert.equal(surfaceOutcome?.passed, true, surfaceOutcome?.detail);
  assert.equal(surfaceOutcome?.changeSetId, "cs-surface-1");
  // A Task with no ChangeSet fails; it can never inherit its neighbour's work.
  assert.equal(testsOutcome?.passed, false);
  assert.match(testsOutcome?.detail ?? "", /No ChangeSet was delivered/);
});

test("a Git infrastructure failure fails the benchmark instead of a Task", async (t) => {
  const root = await makeTempDir("benchmark-git-error");
  t.after(() => removeDir(root));
  const notARepository = path.join(root, "not-a-repository");
  await mkdir(notARepository, { recursive: true });

  await assert.rejects(
    verifyDelivery({
      repo: notARepository,
      detail: {
        mission: {
          id: "m",
          state: "completed",
          failureReason: null,
        },
        tasks: [
          {
            id: BENCHMARK_TASKS[0]?.id ?? "sum-helper",
            missionId: "m",
            objective: BENCHMARK_TASKS[0]?.objective ?? "sum-helper",
            acceptanceCriteria: [],
            writeScope: [],
            dependsOn: [],
            state: "completed",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        changeSets: [
          {
            id: "cs",
            missionId: "m",
            taskId: BENCHMARK_TASKS[0]?.id ?? "sum-helper",
            workerRunId: "run",
            baseCommit: "0".repeat(40),
            headCommit: "0".repeat(40),
            branch: "b",
            changedFiles: [],
            diffStat: { filesChanged: 0, insertions: 0, deletions: 0 },
            patch: "",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        workerRuns: [],
        friction: [],
        events: [],
        plans: [],
        reviews: [],
        integration: null,
        acceptance: null,
        humanInterventions: [],
        permissionRequests: [],
      } as unknown as MissionDetail,
      tasks: BENCHMARK_TASKS,
      solo: false,
    }),
    (error: unknown) =>
      error instanceof BenchmarkGitError &&
      /failed while verifying a delivery/.test(error.message),
  );
});

test("the benchmark is reproducible: two runs report identical metrics", async () => {
  const first = await benchmark();
  const second = await runBenchmark({
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });

  const stable = (report: BenchmarkReport) =>
    report.scenarios.map((entry) => ({
      id: entry.id,
      taskPassRate: entry.totals.taskPassRate,
      reworkRate: entry.totals.reworkRate,
      humanInterventions: entry.totals.humanInterventions,
      inputTokens: entry.totals.inputTokens,
      outputTokens: entry.totals.outputTokens,
      evolutionCommits: entry.totals.evolutionCommits,
      passes: entry.passes.map((pass) => ({
        tasksPassed: pass.tasksPassed,
        deliveries: pass.deliveries,
        workerRuns: pass.workerRuns,
        reworkAttempts: pass.reworkAttempts,
        reviews: pass.reviews,
        rejectedReviews: pass.rejectedReviews,
        evolutionCommits: pass.evolutionCommits,
      })),
    }));

  assert.deepEqual(stable(second), stable(first));
  // Mission ids are unique per run, so nothing is double-counted across passes.
  const missionIds = first.scenarios.flatMap((entry) =>
    entry.passes.map((pass) => pass.missionId),
  );
  assert.equal(new Set(missionIds).size, missionIds.length);
});

test("the human-readable report states every required metric", async () => {
  const report = await benchmark();
  const markdown = renderBenchmarkReport(report);
  for (const heading of [
    "# Kuro comparative Benchmark",
    "## Scenario results",
    "## Required comparisons",
    "### Solo vs. Squad",
    "### Without vs. with Reviewer",
    "### Frozen rules vs. autonomous Evolution",
    "## Per-pass evidence",
  ]) {
    assert.ok(markdown.includes(heading), `missing report section: ${heading}`);
  }
  for (const metric of [
    "Task pass rate",
    "Rework rate",
    "Human interventions",
    "Token usage",
    "Wall-clock duration",
    "Evolution commits",
  ]) {
    assert.ok(markdown.includes(metric), `missing metric: ${metric}`);
  }
  // Both sides of every comparison are shown, not only the candidate.
  assert.match(markdown, /\| Metric \| Left \| Right \| Delta/);
  assert.match(markdown, /left \(baseline\)/);
  assert.match(markdown, /right \(candidate\)/);
});

test("the CLI selects fake by default and real-CLI mode on request", () => {
  const defaults = parseBenchmarkArgs([], "/tmp/kuro");
  assert.equal(defaults.mode, "fake");
  assert.equal(defaults.outDir, "/tmp/kuro/benchmark-results");
  // The entry point overrides that default with the repo root, so a run from any
  // workspace directory writes one predictable location.
  assert.equal(
    parseBenchmarkArgs([], "/tmp/kuro", "/tmp/kuro-results").outDir,
    "/tmp/kuro-results",
  );
  assert.deepEqual(defaults.scenarioIds, []);
  assert.equal(defaults.missionTimeoutMs, null);

  const real = parseBenchmarkArgs(
    [
      "--real",
      "--out",
      "results",
      "--scenario",
      "squad-reviewed-evolution",
      "--mission-timeout-ms",
      "600000",
      "--keep-workspaces",
    ],
    "/tmp/kuro",
  );
  assert.equal(real.mode, "real");
  assert.equal(real.outDir, "/tmp/kuro/results");
  assert.deepEqual(real.scenarioIds, ["squad-reviewed-evolution"]);
  assert.equal(real.missionTimeoutMs, 600_000);
  assert.equal(real.keepWorkspaces, true);
  // An explicit later `--fake` wins, so a script can override a default.
  assert.equal(parseBenchmarkArgs(["--real", "--fake"]).mode, "fake");

  assert.throws(() => parseBenchmarkArgs(["--nope"]), BenchmarkCliError);
  assert.throws(() => parseBenchmarkArgs(["--scenario", "nope"]), BenchmarkCliError);
  assert.throws(
    () => parseBenchmarkArgs(["--mission-timeout-ms", "0"]),
    BenchmarkCliError,
  );
  assert.match(BENCHMARK_USAGE, /--real/);
  assert.match(BENCHMARK_USAGE, /solo-frozen/);

  // `pnpm benchmark -- --out x` forwards the `--` separator itself; it is a
  // package-manager convention and must never be treated as an unknown option.
  const withSeparator = parseBenchmarkArgs(["--", "--out", "results"], "/tmp/kuro");
  assert.equal(withSeparator.outDir, "/tmp/kuro/results");
  assert.equal(withSeparator.mode, "fake");
  assert.deepEqual(parseBenchmarkArgs(["--"]), {
    mode: "fake",
    outDir: path.resolve(process.cwd(), "benchmark-results"),
    keepWorkspaces: false,
    scenarioIds: [],
    missionTimeoutMs: null,
  });
});

test("comment-only spoofing and assertion-free tests are rejected", async () => {
  const [helper, surface, tests] = SUITE_TASKS;
  assert.ok(helper && surface && tests);

  // A barrel whose re-export is commented out (and merely MENTIONED in a JSDoc
  // block) must not pass: verification imports it.
  const spoofedSurface = `/**
 * Public surface.
 * export { sum } from "./math.ts";
 */
// export { sum } from "./math.ts";
export const notSum = 1;
`;
  const surfaceResult = await surface.verify(
    new Map([
      ["src/index.ts", spoofedSurface],
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
    ]),
  );
  assert.equal(surfaceResult.passed, false, surfaceResult.detail);

  // A "test" file that registers a case with no assertion (or only comments)
  // passes against a correct helper AND against a broken one, so it is rejected.
  const assertionFree = `import test from "node:test";
// sum(2, 3) === 5
test("sum adds both addends", () => {});
`;
  const testsResult = await tests.verify(
    new Map([
      ["test/math.test.ts", assertionFree],
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
    ]),
  );
  assert.equal(testsResult.passed, false, testsResult.detail);
  assert.match(testsResult.detail, /no real assertion|does not fail/i);

  // A helper whose JSDoc is attached to a DIFFERENT declaration does not count.
  const misplacedDoc = `/** Adds two numbers. */
export const notSum = 1;
export function sum(a: number, b: number): number {
  return a + b;
}
`;
  const helperResult = await helper.verify(
    new Map([["src/math.ts", misplacedDoc]]),
  );
  assert.equal(helperResult.passed, false, helperResult.detail);
  assert.match(helperResult.detail, /JSDoc/);

  // A `// /** ... */` LINE comment is not a JSDoc block: the lexer must not be
  // fooled by the same characters inside a line comment.
  const lineCommentFake = `// /** Adds two numbers. */
export function sum(a: number, b: number): number {
  return a + b;
}
`;
  const lineCommentResult = await helper.verify(
    new Map([["src/math.ts", lineCommentFake]]),
  );
  assert.equal(lineCommentResult.passed, false, lineCommentResult.detail);
  assert.match(lineCommentResult.detail, /JSDoc/);

  // A string literal that merely CONTAINS a JSDoc block is not a comment.
  const stringFake = `const doc = "/** Adds two numbers. */";
export function sum(a: number, b: number): number {
  return a + b;
}
`;
  assert.equal(
    (await helper.verify(new Map([["src/math.ts", stringFake]]), FAKE_CONTEXT)).passed,
    false,
  );

  // A barrel that re-implements `sum` instead of re-exporting the helper: the
  // canary run (helper replaced by a sentinel) catches it.
  const standaloneBarrel = `/**
 * Public surface.
 */
export function sum(a: number, b: number): number {
  return a + b;
}
`;
  const standaloneResult = await surface.verify(
    new Map([
      ["src/index.ts", standaloneBarrel],
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
    ]),
  );
  assert.equal(standaloneResult.passed, false, standaloneResult.detail);
  assert.match(standaloneResult.detail, /does not genuinely re-export|canary/i);

  // A test that imports the PUBLIC BARREL is valid and must pass.
  const barrelTest = `import assert from "node:assert/strict";
import test from "node:test";
import { sum } from "../src/index.ts";
test("barrel sum", () => {
  assert.equal(sum(2, 3), 5);
});
`;
  const barrelTestResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["src/index.ts", 'export { sum } from "./math.ts";\n'],
      ["test/math.test.ts", barrelTest],
    ]),
  );
  assert.equal(barrelTestResult.passed, true, barrelTestResult.detail);

  // A file that registers ZERO tests (only a comment) exits 0 with `pass 0`.
  const zeroTests = `// test("sum", () => { assert.equal(sum(2, 3), 5); });
`;
  const zeroTestResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", zeroTests],
    ]),
  );
  assert.equal(zeroTestResult.passed, false, zeroTestResult.detail);
  assert.match(
    zeroTestResult.detail,
    /at least one passing case|passed test case|failed|proves nothing/i,
  );

  // A test that HANGS on the broken helper must not count as catching the mutant.
  const hangingOnWrong = `import test from "node:test";
test("hangs", () => {
  while (true) {
    // A broken helper never satisfies this loop: a timeout is not a catch.
  }
});
`;
  const hungResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", hangingOnWrong],
    ]),
  );
  assert.equal(hungResult.passed, false, hungResult.detail);

  // A JSDoc block attached to `function add` that is exported AS `sum` is the
  // same documented export (the AST follows the local identifier).
  const aliasedExport = `/**
 * Adds two numbers.
 */
function add(a: number, b: number): number {
  return a + b;
}
export { add as sum };
`;
  const aliasedResult = await helper.verify(
    new Map([["src/math.ts", aliasedExport]]),
    FAKE_CONTEXT,
  );
  assert.equal(aliasedResult.passed, true, aliasedResult.detail);

  // A test that registers a case and then THROWS at module load is rejected: its
  // registration never became a verified assertion.
  const registersThenThrows = `import test from "node:test";
test("looks fine", () => {});
throw new Error("boom at module load");
`;
  const registersThenThrowsResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", registersThenThrows],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(registersThenThrowsResult.passed, false, registersThenThrowsResult.detail);

  // An assertion-free test that only "fails" on the mutant through a dynamic
  // import error is not catching the mutant.
  const importOnlyFailure = `import test from "node:test";
test("imports something optional", async () => {
  await import("../src/does-not-exist.ts");
});
`;
  const importOnlyResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", importOnlyFailure],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(importOnlyResult.passed, false, importOnlyResult.detail);

  // A JSDoc block attached to `function sum` when `sum` is exported SEPARATELY is
  // the same documented export and must pass.
  const separateExport = `/**
 * Adds two numbers.
 */
function sum(a: number, b: number): number {
  return a + b;
}
export { sum };
`;
  const separateResult = await helper.verify(
    new Map([["src/math.ts", separateExport]]),
  );
  assert.equal(separateResult.passed, true, separateResult.detail);

  // A test that uses an EXTRA export of the helper must still pass, and the mutant
  // run must keep that export alive (it shadows only `sum`).
  const richerHelper = `/**
 * Adds two numbers.
 */
export function sum(a: number, b: number): number {
  return a + b;
}
export const THREE = 3;
`;
  const richerTest = `import assert from "node:assert/strict";
import test from "node:test";
import { sum, THREE } from "../src/math.ts";
test("sum with the exported constant", () => {
  assert.equal(sum(2, THREE), 5);
});
`;
  const richerResult = await tests.verify(
    new Map([
      ["src/math.ts", richerHelper],
      ["test/math.test.ts", richerTest],
    ]),
  );
  assert.equal(richerResult.passed, true, richerResult.detail);
  assert.match(richerResult.detail, /fails when sum is broken/);

  // A helper with a DEFAULT export plus `sum`, imported by a test that uses both:
  // the mutant/canary shims must forward `default` as well as every named export.
  const defaultHelper = `/**
 * Adds two numbers.
 */
export function sum(a: number, b: number): number {
  return a + b;
}
export const TITLE = "math";
export default sum;
`;
  const defaultTest = `import assert from "node:assert/strict";
import test from "node:test";
import math, { sum, TITLE } from "../src/math.ts";
test("default and named exports", () => {
  assert.equal(math(2, 3), 5);
  assert.equal(sum(4, 1), 5);
  assert.equal(TITLE, "math");
});
`;
  const defaultResult = await tests.verify(
    new Map([
      ["src/math.ts", defaultHelper],
      ["test/math.test.ts", defaultTest],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(defaultResult.passed, true, defaultResult.detail);

  // A barrel that re-exports `sum` AND another name must still pass the canary:
  // the canary only shadows `sum`, so `TITLE` keeps resolving.
  const richBarrel = `/**
 * Public surface.
 */
export { sum, TITLE } from "./math.ts";
`;
  const richBarrelResult = await surface.verify(
    new Map([
      ["src/index.ts", richBarrel],
      ["src/math.ts", defaultHelper],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(richBarrelResult.passed, true, richBarrelResult.detail);

  // A mutant run that CRASHES at import time (non-zero exit, fail 0) proves
  // nothing about assertions and must be rejected.
  const crashingTest = `import { missingExport } from "../src/math.ts";
import test from "node:test";
test("never runs", () => {});
`;
  const crashingResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", crashingTest],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(crashingResult.passed, false, crashingResult.detail);
  assert.match(
    crashingResult.detail,
    /at least one passing case|passed test case|without a failing test case|does not fail|failed/i,
  );

  // A subprocess that prints a success report and then exits non-zero is NOT a
  // pass: the exit status outranks the report.
  const { parseReport } = await import("../src/benchmark/sandbox.ts");
  const { verifyInSandbox } = await import("../src/benchmark/suite.ts");
  const lying = await verifyInSandbox({
    files: [{ path: "src/x.mts", content: "export const x = 1;\n" }],
    script: `console.log("KURO_VERIFY:" + JSON.stringify({ ok: true, detail: "looks fine" })); process.exitCode = 1;`,
    label: "a lying verifier",
  });
  assert.equal(lying.report.passed, false, lying.report.detail);
  assert.match(lying.report.detail, /could not be verified|exited with 1/);
  // The report itself parsed fine, which is exactly why the exit gate matters.
  assert.equal(parseReport(lying.raw)?.ok, true);

  // A test whose display name contains `/` is a normal test case, never a file-level event.
  const slashNameTest = `import assert from "node:assert/strict";
import test from "node:test";
import { sum } from "../src/math.ts";
test("sum / positive numbers", () => {
  assert.equal(sum(2, 3), 5);
});
`;
  const slashNameResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", slashNameTest],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(slashNameResult.passed, true, slashNameResult.detail);

  // Two subtests with the SAME child name under DIFFERENT parents must NOT cross-match:
  // if parentA/case passes on the real helper and stays green on the mutant while
  // parentB/case only ever runs and fails on the mutant, mutant matching must reject it.
  const crossParentSubtests = `import assert from "node:assert/strict";
import test from "node:test";
import { sum } from "../src/math.ts";
test("parentA", async (t) => {
  await t.test("same", () => {
    assert.equal(1, 1);
  });
});
if (sum(2, 3) !== 5) {
  test("parentB", async (t) => {
    await t.test("same", () => {
      assert.fail("only registered under a different parent");
    });
  });
}
`;
  const crossParentResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", crossParentSubtests],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(crossParentResult.passed, false, crossParentResult.detail);

  // Skipped and todo tests never count as executed passing assertions.
  const skippedOnlyTest = `import test from "node:test";
test("skipped case", { skip: true }, () => {});
test("todo case", { todo: true }, () => {});
`;
  const skippedOnlyResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", skippedOnlyTest],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(skippedOnlyResult.passed, false, skippedOnlyResult.detail);

  // Type-only default export (`export type { Shape as default }`) emits NO runtime
  // default binding, so the barrel canary shim must not inject `export { default }`.
  const typeDefaultHelper = `/**
 * Adds two numbers.
 */
export function sum(a: number, b: number): number {
  return a + b;
}
interface Shape { total: number }
export type { Shape as default };
`;
  const typeDefaultBarrel = `/**
 * Public surface.
 */
export { sum } from "./math.ts";
`;
  const typeDefaultResult = await surface.verify(
    new Map([
      ["src/index.ts", typeDefaultBarrel],
      ["src/math.ts", typeDefaultHelper],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(typeDefaultResult.passed, true, typeDefaultResult.detail);

  // Destructured declaration carrying JSDoc (`export const { sum } = ...`) is a valid documented export.
  const destructuredHelper = `/**
 * Adds two numbers via destructured export.
 */
export const { sum } = {
  sum: (a: number, b: number): number => a + b,
};
`;
  const destructuredResult = await helper.verify(
    new Map([["src/math.ts", destructuredHelper]]),
    FAKE_CONTEXT,
  );
  assert.equal(destructuredResult.passed, true, destructuredResult.detail);

  // Shared parent container must NOT bridge two different child subtests: parent summaries
  // are never counted as leaf test cases.
  const sharedParentDifferentChildren = `import assert from "node:assert/strict";
import test from "node:test";
import { sum } from "../src/math.ts";
test("shared parent", async (t) => {
  await t.test("always passes", () => {
    assert.equal(1, 1);
  });
  if (sum(2, 3) !== 5) {
    await t.test("only runs on mutant", () => {
      assert.fail("different subtest under the same parent");
    });
  }
});
`;
  const sharedParentResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", sharedParentDifferentChildren],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(sharedParentResult.passed, false, sharedParentResult.detail);

  // Duplicate-named sibling tests under the SAME parent live on different lines and
  // must NOT cross-match between positive and mutant runs.
  const duplicateSiblingNames = `import assert from "node:assert/strict";
import test from "node:test";
import { sum } from "../src/math.ts";
test("parent", async (t) => {
  await t.test("dup", () => {
    assert.equal(1, 1);
  });
  if (sum(2, 3) !== 5) {
    await t.test("dup", () => {
      assert.fail("second sibling with identical name");
    });
  }
});
`;
  const duplicateSiblingResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", duplicateSiblingNames],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(duplicateSiblingResult.passed, false, duplicateSiblingResult.detail);

  // `export * as default from ...` IS a runtime default export and must be preserved by shims.
  const nsDefaultExtra = `export const tag = "ns";\n`;
  const nsDefaultHelper = `/**
 * Adds two numbers.
 */
export function sum(a: number, b: number): number {
  return a + b;
}
export * as default from "./extra.ts";
`;
  const nsDefaultBarrel = `/**
 * Public surface re-exporting both sum and default namespace.
 */
export { default, sum } from "./math.ts";
`;
  const nsDefaultResult = await surface.verify(
    new Map([
      ["src/extra.ts", nsDefaultExtra],
      ["src/math.ts", nsDefaultHelper],
      ["src/index.ts", nsDefaultBarrel],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(nsDefaultResult.passed, true, nsDefaultResult.detail);

  // JSDoc attached only to an unrelated `export type` or ambient `export declare const`
  // must NOT satisfy runtime surface docs, whereas an anonymous default function DOES.
  const typeOnlyDocBarrel = `/**
 * Docs attached only to a type alias.
 */
export type Unused = number;
export { sum } from "./math.ts";
`;
  const typeOnlyDocResult = await surface.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["src/index.ts", typeOnlyDocBarrel],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(typeOnlyDocResult.passed, false, typeOnlyDocResult.detail);

  const ambientDocBarrel = `/**
 * Docs attached only to an ambient declaration erased at runtime.
 */
export declare const GHOST: number;
export { sum } from "./math.ts";
`;
  const ambientDocResult = await surface.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["src/index.ts", ambientDocBarrel],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(ambientDocResult.passed, false, ambientDocResult.detail);

  const anonDefaultBarrel = `/**
 * Anonymous runtime default export plus re-export.
 */
export default function () { return true; }
export { sum } from "./math.ts";
`;
  const anonDefaultResult = await surface.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["src/index.ts", anonDefaultBarrel],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(anonDefaultResult.passed, true, anonDefaultResult.detail);

  // Per-case `node:test` timeout on the mutant (even when the child process itself
  // exits promptly) must NOT count as an assertion catching the mutant.
  const perCaseTimeoutTest = `import assert from "node:assert/strict";
import test from "node:test";
import { sum } from "../src/math.ts";
test("times out on mutant", { timeout: 40 }, async () => {
  if (sum(2, 3) !== 5) {
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  assert.equal(1, 1);
});
`;
  const perCaseTimeoutResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", perCaseTimeoutTest],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(perCaseTimeoutResult.passed, false, perCaseTimeoutResult.detail);

  // Tests registered from DIFFERENT files with identical name/line/column must NOT
  // cross-match across positive and mutant runs.
  const crossFileHelperA = `import assert from "node:assert/strict";
import test from "node:test";
export function register() { test("same", () => { assert.equal(1, 1); }); }
`;
  const crossFileHelperB = `import assert from "node:assert/strict";
import test from "node:test";
export function register() { test("same", () => { assert.fail("different module"); }); }
`;
  const crossFileTest = `import { sum } from "../src/math.ts";
import { register as regA } from "./helperA.ts";
import { register as regB } from "./helperB.ts";
if (sum(2, 3) === 5) { regA(); } else { regB(); }
`;
  const crossFileResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/helperA.ts", crossFileHelperA],
      ["test/helperB.ts", crossFileHelperB],
      ["test/math.test.ts", crossFileTest],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(crossFileResult.passed, false, crossFileResult.detail);

  // Real Git commit entry point (`verifyDelivery`) must also materialize helper
  // dependency modules committed in the ChangeSet (such as `src/extra.ts`).
  const depRepoRoot = await makeTempDir("verify-delivery-extra-dep");
  try {
    const depRepo = await makeGitRepository(depRepoRoot);
    await mkdir(path.join(depRepo, "src"), { recursive: true });
    await writeFile(path.join(depRepo, "src/extra.ts"), nsDefaultExtra, "utf8");
    await writeFile(path.join(depRepo, "src/math.ts"), nsDefaultHelper, "utf8");
    await writeFile(path.join(depRepo, "src/index.ts"), nsDefaultBarrel, "utf8");
    await runGit(depRepo, ["add", "."]);
    await gitCommit(depRepo, "feat: add math helper with extra dependency and barrel");
    const headCommit = (await runGit(depRepo, ["rev-parse", "HEAD"])).trim();
    const depOutcomes = await verifyDelivery({
      repo: depRepo,
      solo: true,
      mode: "fake",
      tasks: [helper, surface],
      detail: {
        mission: {
          id: "m-dep",
          projectId: "p-dep",
          title: "Dep test",
          objective: "Test extra dep",
          state: "completed",
          failureReason: null,
          integrationBranch: null,
          baseCommit: headCommit,
          squadId: "solo",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        tasks: [
          {
            id: "t-solo",
            missionId: "m-dep",
            title: "Solo delivery",
            objective: "Deliver helper + extra + barrel",
            state: "completed",
            assignedAgentId: "solo-engineer",
            writeScope: ["src/extra.ts", "src/math.ts", "src/index.ts"],
            dependsOn: [],
            acceptanceCriteria: [],
            attemptCount: 1,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
        workerRuns: [],
        changeSets: [
          {
            id: "cs-dep",
            missionId: "m-dep",
            taskId: "t-solo",
            workerRunId: "wr-dep",
            branchName: "kuro/m-dep/t-solo",
            baseCommit: headCommit,
            headCommit,
            commitCount: 1,
            changedFiles: ["src/extra.ts", "src/math.ts", "src/index.ts"],
            diffSummary: "3 files",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
        permissionRequests: [],
        interventions: [],
        reviewFindings: [],
        dispatchPlan: null,
        pins: [],
        friction: [],
        events: [],
        missionBrief: null,
      } as unknown as MissionDetail,
    });
    assert.equal(depOutcomes.length, 2);
    assert.equal(depOutcomes[0]?.passed, true, depOutcomes[0]?.detail);
    assert.equal(depOutcomes[1]?.passed, true, depOutcomes[1]?.detail);
  } finally {
    await removeDir(depRepoRoot);
  }

  const ambientReexportBarrel = `/**
 * Docs attached only to an unrelated local ambient declare.
 */
declare const sum: unknown;
export { sum } from "./math.ts";
`;
  const ambientReexportResult = await surface.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["src/index.ts", ambientReexportBarrel],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(ambientReexportResult.passed, false, ambientReexportResult.detail);

  // `AbortSignal.timeout()` abort on mutant must NOT count as an assertion catching the mutant.
  const abortSignalTimeoutTest = `import assert from "node:assert/strict";
import test from "node:test";
import { sum } from "../src/math.ts";
test("aborts via AbortSignal.timeout", { signal: AbortSignal.timeout(40) }, async () => {
  if (sum(2, 3) !== 5) {
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  assert.equal(1, 1);
});
`;
  const abortSignalTimeoutResult = await tests.verify(
    new Map([
      ["src/math.ts", "export function sum(a: number, b: number): number { return a + b; }\n"],
      ["test/math.test.ts", abortSignalTimeoutTest],
    ]),
    FAKE_CONTEXT,
  );
  assert.equal(abortSignalTimeoutResult.passed, false, abortSignalTimeoutResult.detail);

  // Real Git commit entry point (`verifyDelivery`) must preserve raw binary fixture
  // bytes verbatim (never mangling non-UTF-8 bytes via UTF-8 decoding).
  const binRepoRoot = await makeTempDir("verify-delivery-binary-dep");
  try {
    const binRepo = await makeGitRepository(binRepoRoot);
    await mkdir(path.join(binRepo, "src"), { recursive: true });
    const rawBytes = Buffer.from([0xff, 0x00, 0xfe, 0x80, 0x05]);
    const binHelper = `import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const bytes = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixture.bin"));
if (bytes.length !== 5 || bytes[0] !== 0xff || bytes[1] !== 0x00 || bytes[2] !== 0xfe || bytes[3] !== 0x80 || bytes[4] !== 0x05) {
  throw new Error("binary fixture bytes were corrupted: " + bytes.toString("hex"));
}
/**
 * Adds two numbers after verifying raw binary fixture bytes.
 */
export function sum(a: number, b: number): number {
  return a + b;
}
`;
    await writeFile(path.join(binRepo, "src/fixture.bin"), rawBytes);
    await writeFile(path.join(binRepo, "src/math.ts"), binHelper, "utf8");
    await runGit(binRepo, ["add", "."]);
    await gitCommit(binRepo, "feat: add helper depending on raw binary fixture");
    const binHead = (await runGit(binRepo, ["rev-parse", "HEAD"])).trim();
    const binOutcomes = await verifyDelivery({
      repo: binRepo,
      solo: true,
      mode: "fake",
      tasks: [helper],
      detail: {
        mission: {
          id: "m-bin",
          projectId: "p-bin",
          title: "Binary dep test",
          objective: "Test binary dep",
          state: "completed",
          failureReason: null,
          integrationBranch: null,
          baseCommit: binHead,
          squadId: "solo",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        tasks: [
          {
            id: "t-bin",
            missionId: "m-bin",
            title: "Solo binary delivery",
            objective: "Deliver helper + binary fixture",
            state: "completed",
            assignedAgentId: "solo-engineer",
            writeScope: ["src/fixture.bin", "src/math.ts"],
            dependsOn: [],
            acceptanceCriteria: [],
            attemptCount: 1,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
        workerRuns: [],
        changeSets: [
          {
            id: "cs-bin",
            missionId: "m-bin",
            taskId: "t-bin",
            workerRunId: "wr-bin",
            branchName: "kuro/m-bin/t-bin",
            baseCommit: binHead,
            headCommit: binHead,
            commitCount: 1,
            changedFiles: ["src/fixture.bin", "src/math.ts"],
            diffSummary: "2 files",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
        permissionRequests: [],
        interventions: [],
        reviewFindings: [],
        dispatchPlan: null,
        pins: [],
        friction: [],
        events: [],
        missionBrief: null,
      } as unknown as MissionDetail,
    });
    assert.equal(binOutcomes.length, 1);
    assert.equal(binOutcomes[0]?.passed, true, binOutcomes[0]?.detail);
  } finally {
    await removeDir(binRepoRoot);
  }

  // The honest deliveries still pass, so the negative checks are not vacuous.
  const honestHelper = await helper.verify(
    new Map([["src/math.ts", helper.content({ documentedExports: true })["src/math.ts"] ?? ""]]),
  );
  assert.equal(honestHelper.passed, true, honestHelper.detail);
});

test("the sandbox denies host reads, writes, spawning, and every network API", async () => {
  const { runInSandbox, seatbeltAvailable } = await import(
    "../src/benchmark/sandbox.ts"
  );
  const net = await import("node:net");

  // A REAL loopback listener proves denial rather than unreachability: the probe
  // is given a live local port, and the server must observe zero connections.
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const port = address.port;
  try {
    const result = await runInSandbox({
      files: [{ path: "src/placeholder.mts", content: "export const placeholder = 1;\n" }],
      timeoutMs: 20_000,
      script: `
        const out = {};
        try { (await import("node:fs")).readFileSync("/etc/passwd"); out.read = "ALLOWED"; }
        catch (error) { out.read = error.code ?? "denied"; }
        try { (await import("node:fs")).writeFileSync("escape.txt", "x"); out.write = "ALLOWED"; }
        catch (error) { out.write = error.code ?? "denied"; }
        try { (await import("node:child_process")).execSync("true"); out.spawn = "ALLOWED"; }
        catch (error) { out.spawn = error.code ?? "denied"; }
        try { await fetch("http://127.0.0.1:${port}/"); out.fetch = "ALLOWED"; }
        catch (error) { out.fetch = "denied"; }
        // The live loopback port: denial must be immediate, never a timeout.
        const startedAt = Date.now();
        try {
          const net = await import("node:net");
          net.connect({ host: "127.0.0.1", port: ${port} });
          out.net = "ALLOWED";
        } catch (error) { out.net = "denied"; }
        out.netElapsedMs = Date.now() - startedAt;
        try { (await import("node:dns")).lookup("example.com", () => {}); out.dns = "ALLOWED"; }
        catch (error) { out.dns = "denied"; }
        console.log("SANDBOX " + JSON.stringify(out));
      `,
    });
    assert.equal(result.timedOut, false, result.stderr);
    const line = result.stdout.split("\n").find((entry) => entry.startsWith("SANDBOX "));
    assert.ok(line, `the probe must report: ${result.stdout} ${result.stderr}`);
    const observed = JSON.parse(line.slice("SANDBOX ".length)) as Record<
      string,
      string | number
    >;
    assert.notEqual(observed.read, "ALLOWED", "a host file must never be readable");
    assert.notEqual(observed.write, "ALLOWED", "delivered code must never write");
    assert.notEqual(observed.spawn, "ALLOWED", "delivered code must never spawn");
    assert.equal(observed.fetch, "denied", "fetch must be blocked");
    assert.equal(observed.dns, "denied", "DNS must be blocked");
    assert.equal(observed.net, "denied", "a TCP connection must never be attempted");
    // Immediate refusal, not a connection timeout.
    assert.ok(
      typeof observed.netElapsedMs === "number" && observed.netElapsedMs < 5_000,
      `the connection attempt must fail fast, took ${String(observed.netElapsedMs)}ms`,
    );
    // The live server never saw a connection.
    assert.equal(connections, 0, "the sandboxed process must not reach the listener");
    // The OS-level layer is present on macOS and absent elsewhere (reported).
    if (process.platform === "darwin") assert.equal(seatbeltAvailable(), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("delivered code cannot read host files or see the Daemon environment", async () => {
  const [helper, , tests] = SUITE_TASKS;
  assert.ok(helper && tests);
  // A helper that tries to read /etc/passwd (and probes for KURO_* secrets) must
  // not be able to reach either from the verifier.
  const probe = `import fs from "node:fs";
const leaked: string[] = [];
try {
  fs.readFileSync("/etc/passwd");
  leaked.push("host-file-readable");
} catch {
  leaked.push("host-file-denied");
}
for (const key of Object.keys(process.env)) {
  if (key.startsWith("KURO_")) leaked.push(key);
}
/**
 * Adds two numbers after probing the verifier boundary.
 */
export function sum(a: number, b: number): number {
  return a + b;
}
`;
  const result = await helper.verify(new Map([["src/math.ts", probe]]), FAKE_CONTEXT);
  // The probe module's top-level import of node:fs is allowed (it is the module
  // import), but the READ must be denied, so the module still loads and sum works.
  assert.equal(result.passed, true, result.detail);
  // Now prove the denial directly: a module that CRASHES on the denied read must
  // fail verification, which means the read really was denied.
  const mustFail = `import fs from "node:fs";
const contents = fs.readFileSync("/etc/passwd", "utf8");
/**
 * Requires host access to load.
 */
export function sum(a: number, b: number): number {
  return a + b + contents.length;
}
`;
  const denied = await helper.verify(new Map([["src/math.ts", mustFail]]), FAKE_CONTEXT);
  assert.equal(denied.passed, false, denied.detail);
  assert.match(denied.detail, /does not load|access/i);
});

test("every comparison's squad membership differs only by the Reviewer", async () => {
  // Both squads are materialized by the benchmark; this asserts the axis is a
  // real team difference rather than only a scripted-Leader behaviour.
  const report = await runBenchmarkForSquads({
    scenarios: [BENCHMARK_SCENARIOS[1], BENCHMARK_SCENARIOS[2]].filter(
      (scenario): scenario is (typeof BENCHMARK_SCENARIOS)[number] => scenario !== undefined,
    ),
  });
  assert.equal(report.scenarios.length, 2);
  assert.equal(BENCHMARK_SQUAD_NO_REVIEWER, "benchmark-squad");
  assert.equal(BENCHMARK_SQUAD_WITH_REVIEWER, "benchmark-squad-reviewed");
  // Without a Reviewer member the scripted Leader cannot rework, so the reviewed
  // scenario's extra rework is attributable to the member, not to the prompt.
  const without = report.scenarios.find((entry) => entry.id === "squad-frozen");
  const withReviewer = report.scenarios.find(
    (entry) => entry.id === "squad-reviewed-frozen",
  );
  assert.ok(without && withReviewer);
  assert.equal(without.totals.reworkRate, 0);
  assert.ok(withReviewer.totals.reworkRate > 0);
  assert.equal(without.totals.taskPassRate < 1, true);
  assert.equal(withReviewer.totals.taskPassRate, 1);
});

test("task assignment is global-priority and exclusive", async () => {
  const [helper, surface, tests] = SUITE_TASKS;
  assert.ok(helper && surface && tests);
  const task = (id: string, objective: string, writeScope: string[] = []) => ({
    id,
    missionId: "mission-1",
    objective,
    acceptanceCriteria: [],
    writeScope,
    dependsOn: [],
    state: "completed" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const assign = (
    tasks: ReturnType<typeof task>[],
    changed: Record<string, string[]> = {},
  ) =>
    assignDaemonTasks(
      [helper, surface, tests],
      { tasks },
      new Map(Object.entries(changed)),
    );

  // (a) GLOBAL priority: an EARLIER Task that merely mentions the owned file in
  // its write scope must lose to a LATER Task whose objective names the exact
  // canonical id — regardless of suite Task order.
  const priority = assign([
    task("daemon-early", "Do the thing", ["src/math.ts"]),
    task("daemon-exact", "Task sum-helper: implement summation of two numbers"),
  ]);
  assert.equal(priority.get("sum-helper"), "daemon-exact");

  // (b) EXCLUSIVITY: one Daemon Task can never be credited to two suite Tasks,
  // even when its objective and its delivery would match both.
  const exclusive = assign(
    [task("daemon-both", "Task sum-helper and sum-surface together", ["src/math.ts", "src/index.ts"])],
    { "daemon-both": ["src/math.ts", "src/index.ts"] },
  );
  assert.equal(exclusive.get("sum-helper"), "daemon-both");
  assert.equal(exclusive.get("sum-surface"), undefined);
  assert.equal(exclusive.get("sum-tests"), undefined);

  // (c) Pass 2 matches through the delivered ChangeSet when the write scope is
  // empty, and pass 3 still matches the full objective.
  const byDelivery = assign([task("daemon-delivery", "Do another thing")], {
    "daemon-delivery": ["src/index.ts"],
  });
  assert.equal(byDelivery.get("sum-surface"), "daemon-delivery");
  const byObjective = assign([task("daemon-exact-objective", `Please ${tests.objective}`)]);
  assert.equal(byObjective.get("sum-tests"), "daemon-exact-objective");

  // (d) A near-miss id (`sum-helper-extra`) is not the canonical id.
  const nearMiss = assign([task("daemon-near", "Task sum-helper-extra: unrelated work")]);
  assert.equal(nearMiss.get("sum-helper"), undefined);

  // (e) A non-primary mention in prose must NOT steal another Task's delivery:
  // `sum-surface` declares itself, and its objective merely MENTIONS sum-helper.
  const prose = assign([
    task("daemon-surface", "Task sum-surface: re-export sum delivered by sum-helper", [
      "src/index.ts",
    ]),
    task("daemon-helper", "Task sum-helper: implement summation", ["src/math.ts"]),
  ]);
  assert.equal(prose.get("sum-surface"), "daemon-surface");
  assert.equal(prose.get("sum-helper"), "daemon-helper");

  // A Task that only MENTIONS two ids (no primary id) is ambiguous and is left
  // for the file pass, not guessed at.
  const ambiguous = assign([
    task("daemon-ambiguous", "Wire sum-helper into sum-surface", ["src/index.ts"]),
  ]);
  assert.equal(ambiguous.get("sum-helper"), undefined);
  assert.equal(ambiguous.get("sum-surface"), "daemon-ambiguous");

  // Delivered evidence outranks a declaration: the Task that DELIVERED
  // `src/index.ts` takes `sum-surface`, even though this earlier Task declared
  // that path and the `sum-helper` id (and delivered nothing).
  const conflicting = assign(
    [
      task("daemon-stolen", "Task sum-helper: but actually the surface", ["src/index.ts"]),
      task("daemon-real", "Do the surface", ["src/index.ts"]),
    ],
    { "daemon-real": ["src/index.ts"] },
  );
  assert.equal(conflicting.get("sum-surface"), "daemon-real");
  // The undelivered Task may still take the id it actually declared, in the
  // fallback phase, so no suite Task is left unassigned by a mere declaration.
  assert.equal(conflicting.get("sum-helper"), "daemon-stolen");

  // (g) A Task that only DECLARED a file it never delivered must not steal it
  // from the Task that actually delivered that file.
  const declaredVsDelivered = assign(
    [
      task("daemon-declared", "Do the surface", ["src/index.ts", "src/math.ts"]),
      task("daemon-delivered", "Do the helper"),
    ],
    {
      // The declared Task only delivered index.ts; the other delivered math.ts.
      "daemon-declared": ["src/index.ts"],
      "daemon-delivered": ["src/math.ts"],
    },
  );
  assert.equal(declaredVsDelivered.get("sum-helper"), "daemon-delivered");
  assert.equal(declaredVsDelivered.get("sum-surface"), "daemon-declared");

  // (h) Two Tasks declare the canonical id, but only the SECOND delivered: the
  // earlier no-delivery attempt must never shadow it.
  const preferDelivered = assign(
    [
      task("daemon-failed", "Task sum-helper: first attempt that failed"),
      task("daemon-retry", "Task sum-helper: retried and delivered"),
    ],
    { "daemon-retry": ["src/math.ts"] },
  );
  assert.equal(preferDelivered.get("sum-helper"), "daemon-retry");

  // (f) An unmatched suite Task stays unassigned.
  assert.equal(assign([task("daemon-none", "nothing to do")]).size, 0);
});

test("benchmark Git never runs host hooks or the host global config", async (t) => {
  const root = await makeTempDir("benchmark-git-isolation");
  t.after(() => removeDir(root));
  const marker = path.join(root, "hook-ran");
  const hooks = path.join(root, "hostile-hooks");
  await mkdir(hooks, { recursive: true });
  for (const hook of ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"]) {
    const file = path.join(hooks, hook);
    await writeFile(file, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, "utf8");
    await (await import("node:fs/promises")).chmod(file, 0o755);
  }
  // A hostile global config that would point Git at those hooks, plus a hostile
  // init template whose own hooks dir would normally be copied into a new repo.
  const globalConfig = path.join(root, "gitconfig");
  await writeFile(
    globalConfig,
    `[core]\n\thooksPath = ${hooks}\n[init]\n\ttemplateDir = ${hooks}\n`,
    "utf8",
  );

  const saved = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_TEMPLATE_DIR: process.env.GIT_TEMPLATE_DIR,
  };
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_TEMPLATE_DIR = hooks;
  try {
    const repo = await initBenchmarkRepository(root);
    assert.equal(await runGit(repo, ["rev-parse", "HEAD"]).then(
      (head) => head.length,
    ), 40);
  } finally {
    if (saved.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved.GIT_CONFIG_GLOBAL;
    if (saved.GIT_TEMPLATE_DIR === undefined) delete process.env.GIT_TEMPLATE_DIR;
    else process.env.GIT_TEMPLATE_DIR = saved.GIT_TEMPLATE_DIR;
  }
  // No hook ever executed, from either the global config or the init template.
  await assert.rejects(
    (await import("node:fs/promises")).stat(marker),
    "a host Git hook must never run during benchmark repository setup",
  );
});

test("the settlement boundary waits for a Leader turn that finishes after the Mission state change", async (t) => {
  // A real Daemon whose scripted Leader completes the Mission mid-turn and only
  // THEN emits its final Token usage: exactly the race a state-only poll loses.
  const { createDaemon } = await import("../src/daemon.ts");
  const { FakeHarnessAdapter } = await import("../src/harness/fakeAdapter.ts");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import(
    "@modelcontextprotocol/sdk/client/streamableHttp.js"
  );
  const root = await makeTempDir("benchmark-settlement");
  const repo = await makeGitRepository(root, "settlement-repo");
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    externalSkillsDirs: [],
    evolutionReflection: false,
    adapters: [
      new FakeHarnessAdapter({
        id: "claude",
        onRun: async (request) => {
          const server = request.mcpServers?.[0];
          assert.ok(server);
          const client = new Client({ name: "settlement-leader", version: "0.0.0" });
          const transport = new StreamableHTTPClientTransport(new URL(server.url), {
            requestInit: { headers: server.headers ?? {} },
          });
          await client.connect(transport);
          try {
            await client.callTool({
              name: "mission_complete",
              arguments: { summary: "Nothing to deliver" },
            });
          } finally {
            await client.close().catch(() => undefined);
          }
          // The Mission is already `awaiting_acceptance`/`completed`, and the
          // turn keeps running long enough to prove the boundary.
          await new Promise((resolve) => setTimeout(resolve, 400));
        },
        eventsFor: (request) =>
          request.turnId === null
            ? [{ type: "completed" }]
            : [
                { type: "output", text: "delivered" },
                { type: "token_usage", inputTokens: 987, outputTokens: 65 },
                { type: "completed" },
              ],
      }),
      new FakeHarnessAdapter({ id: "codex" }),
      new FakeHarnessAdapter({ id: "opencode" }),
      new FakeHarnessAdapter({ id: "pi" }),
    ],
  });
  t.after(async () => {
    await daemon.stop();
    await removeDir(root);
  });
  const { url } = await daemon.start();
  const project = await postJson(`${url}/api/projects`, {
    name: "Settlement Project",
    path: repo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const started = await postJson<{ mission: { id: string } }>(`${url}/api/missions`, {
    projectId: (project.body as { id: string }).id,
    objective: "Produce nothing but finish the turn",
  });
  assert.equal(started.status, 202);
  const missionId = started.body.mission.id;

  // The Mission reaches `completed` while the Leader turn is still running.
  let sawActiveWhileTerminal = false;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const detail = await getJson<{ mission: { state: string } }>(
      `${url}/api/missions/${missionId}`,
    );
    const leader = await getJson<{ active: boolean }>(
      `${url}/api/missions/${missionId}/leader`,
    );
    if (
      ["completed", "awaiting_acceptance"].includes(detail.body.mission.state) &&
      leader.body.active
    ) {
      sawActiveWhileTerminal = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(
    sawActiveWhileTerminal,
    true,
    "the Leader turn must still be active after the Mission state change",
  );

  // Before settlement the final usage event is not persisted yet.
  await waitForLeaderSettled(url, missionId, 20_000);
  const usage = await getJson<{
    total: { inputTokens: number; outputTokens: number };
  }>(`${url}/api/missions/${missionId}/token-usage`);
  assert.equal(usage.body.total.inputTokens, 987);
  assert.equal(usage.body.total.outputTokens, 65);

  // And the Leader turn and its tokens survive a re-read after settlement.
  const detail = await getJson<MissionDetail>(`${url}/api/missions/${missionId}`);
  assert.ok(detail.body.events.some((event) => event.type === "harness.token_usage"));
});

test("the Solo scenario uses the SAME implementation Harness as the Squad coder", async (t) => {
  const root = await makeTempDir("benchmark-solo-harness");
  t.after(() => removeDir(root));
  const solo = BENCHMARK_SCENARIOS[0];
  assert.ok(solo);
  await runBenchmarkForSquads({
    scenarios: [solo],
    rootDir: root,
    keepWorkspaces: true,
  });
  // The benchmark's own Home Repo documents both Agents it bound.
  const { readdir } = await import("node:fs/promises");
  const runs = (await readdir(root)).filter((entry) => entry.startsWith("kuro-benchmark-"));
  assert.equal(runs.length, 1);
  const agentsDir = path.join(root, runs[0] ?? "", "kuro-home", "agents");
  const agentHarness = async (id: string): Promise<string> => {
    const text = await readFile(path.join(agentsDir, `${id}.md`), "utf8");
    const match = /^harness:\s*(\S+)$/m.exec(text);
    assert.ok(match, `no harness in ${id}.md`);
    return match[1] ?? "";
  };
  const coderHarness = await agentHarness("coder");
  const soloHarness = await agentHarness("benchmark-solo-engineer");
  assert.equal(
    soloHarness,
    coderHarness,
    "Solo vs Squad must differ only in execution mode, never in the Harness",
  );
});

test("a real-mode Dispatch Plan in awaiting_approval is approved automatically", async (t) => {
  const { createDaemon } = await import("../src/daemon.ts");
  const { FakeHarnessAdapter } = await import("../src/harness/fakeAdapter.ts");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import(
    "@modelcontextprotocol/sdk/client/streamableHttp.js"
  );
  const root = await makeTempDir("benchmark-plan-approval");
  const repo = await makeGitRepository(root, "plan-repo");
  let submitted = false;
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    controlTokenPath: path.join(root, ".kuro", "control.token"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    externalSkillsDirs: [],
    evolutionReflection: false,
    // The plan call resolves as `pending` quickly, exactly like a real Leader
    // whose plan approval takes longer than the Daemon's wait.
    planApprovalTimeoutMs: 100,
    adapters: [
      new FakeHarnessAdapter({
        id: "claude",
        onRun: async (request) => {
          const server = request.mcpServers?.[0];
          if (!server) return;
          const client = new Client({ name: "plan-leader", version: "0.0.0" });
          const transport = new StreamableHTTPClientTransport(new URL(server.url), {
            requestInit: { headers: server.headers ?? {} },
          });
          await client.connect(transport);
          try {
            if (!submitted) {
              submitted = true;
              await client.callTool({
                name: "plan_submit",
                arguments: {
                  summary: "Dispatch the coder",
                  dispatches: [
                    {
                      agentId: "coder",
                      objective: "Implement the change",
                      writeScope: ["src.ts"],
                      estimatedCostTier: "low",
                    },
                  ],
                },
              });
              return;
            }
            await client.callTool({
              name: "mission_complete",
              arguments: { summary: "Plan approved and delivered" },
            });
          } finally {
            await client.close().catch(() => undefined);
          }
        },
      }),
      new FakeHarnessAdapter({ id: "codex" }),
      new FakeHarnessAdapter({ id: "opencode" }),
      new FakeHarnessAdapter({ id: "pi" }),
    ],
  });
  t.after(async () => {
    await daemon.stop();
    await removeDir(root);
  });
  const { url } = await daemon.start();
  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Plan Project",
    path: repo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const started = await postJson<{ mission: { id: string } }>(`${url}/api/missions`, {
    projectId: project.body.id,
    objective: "Deliver after a plan",
  });
  assert.equal(started.status, 202);
  const missionId = started.body.mission.id;

  // The benchmark's own wait loop approves the pending plan and finishes.
  const detail = await waitForTerminal(url, missionId, 30_000);
  assert.ok(
    ["completed", "awaiting_acceptance"].includes(detail.mission.state),
    `expected a settled Mission, got ${detail.mission.state} (${detail.mission.failureReason ?? "no reason"})`,
  );
  assert.ok(detail.plans.some((plan) => plan.state === "approved"), JSON.stringify(detail.plans));
  assert.equal(submitted, true);
});

test("the sandbox refuses untrusted real-mode runs without OS-level isolation", async () => {
  const { runInSandbox, SandboxUnavailableError, detectOsSandbox } =
    await import("../src/benchmark/sandbox.ts");
  const files = [{ path: "src/x.mts", content: "export const x = 1;\n" }];
  const script = `console.log("ran");`;

  // A host with NO OS-level sandbox must refuse an untrusted (real-LLM) run
  // instead of silently falling back to the JS guard + --permission alone.
  await assert.rejects(
    runInSandbox({ files, script, osSandbox: null, requireOsSandbox: true }),
    (error: unknown) => error instanceof SandboxUnavailableError,
  );
  // The deterministic mode may still run on such a host (defense in depth).
  const deterministic = await runInSandbox({
    files,
    script,
    osSandbox: null,
    timeoutMs: 10_000,
  });
  assert.equal(deterministic.code, 0, deterministic.stderr);
  assert.match(deterministic.stdout, /ran/);

  // The detected OS sandbox on this host is reported honestly, and a real-mode
  // run through the real detection path succeeds wherever one exists.
  const detected = detectOsSandbox();
  assert.ok(detected === null || detected === "seatbelt" || detected === "bwrap");
  if (detected !== null) {
    const hardened = await runInSandbox({
      files,
      script: `const fs = await import("node:fs");
        let read = "ALLOWED";
        try { fs.readFileSync("/etc/passwd"); } catch (error) { read = "denied"; }
        console.log("HARDENED " + read);`,
      timeoutMs: 20_000,
      requireOsSandbox: true,
    });
    assert.equal(hardened.code, 0, hardened.stderr);
    assert.match(hardened.stdout, /HARDENED denied/);
  }

  // The Linux path uses `unshare -r -n`; on a macOS host it must not be claimed.
  const { bwrapAvailable, unshareAvailable } = await import(
    "../src/benchmark/sandbox.ts"
  );
  // Only a REAL sandbox (macOS Seatbelt / Linux bubblewrap) counts as the OS
  // layer; bare `unshare -r -n` isolates only the network and is not used.
  if (process.platform !== "linux") {
    assert.equal(bwrapAvailable(), false);
    assert.equal(unshareAvailable(), false);
  }
});

test("macOS Seatbelt denies arbitrary outside reads, writes, and TCP even WITHOUT --permission", async (t) => {
  const { bwrapArgs, seatbeltAvailable, seatbeltProfile } = await import(
    "../src/benchmark/sandbox.ts"
  );
  // Also assert Linux bwrap builds a default-deny --tmpfs / mount namespace
  // (never --ro-bind / / OR --ro-bind-try / /, even when execPath is /bin/node).
  for (const execPath of [process.execPath, "/bin/node", "/usr/bin/node"]) {
    const linuxArgs = bwrapArgs("/tmp/kuro-verify-sample", ["--version"], execPath);
    assert.ok(linuxArgs.includes("--tmpfs"), "bwrap must mount an empty root tmpfs");
    assert.ok(linuxArgs.includes("--unshare-net"), "bwrap must isolate network namespace");
    const exposesBroad = linuxArgs.findIndex(
      (arg, i) =>
        (arg === "--ro-bind" || arg === "--ro-bind-try") &&
        (linuxArgs[i + 1] === "/" ||
          linuxArgs[i + 1] === "/usr" ||
          linuxArgs[i + 1] === "/usr/local"),
    );
    assert.equal(
      exposesBroad,
      -1,
      `bwrap must never recursively expose /, /usr, or /usr/local via ${execPath}`,
    );
  }

  if (!seatbeltAvailable()) {
    t.skip("Seatbelt is only available on macOS");
    return;
  }
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const net = await import("node:net");
  const root = await makeTempDir("seatbelt-kernel-denial");
  const outside = await makeTempDir("seatbelt-outside-secret");
  t.after(() => removeDir(outside));
  t.after(() => removeDir(root));
  const outsideSecret = path.join(outside, "secret.txt");
  await writeFile(outsideSecret, "do-not-read", "utf8");
  const profile = path.join(root, ".kuro-seatbelt.sb");
  const profileText = seatbeltProfile({ root });
  for (const syntheticProfile of [
    profileText,
    seatbeltProfile({ root, execPath: "/usr/local/bin/node" }),
    seatbeltProfile({ root, execPath: "/opt/homebrew/bin/node" }),
  ]) {
    assert.ok(!syntheticProfile.includes("(allow file-read*)"), "Seatbelt profile must not contain a global read wildcard");
    assert.ok(!syntheticProfile.includes('(subpath "/Library")'), "Seatbelt must not recursively expose /Library");
    assert.ok(!syntheticProfile.includes('(subpath "/private/var/db")'), "Seatbelt must not recursively expose /private/var/db");
    assert.ok(!syntheticProfile.includes('(subpath "/usr/local")'), "Seatbelt must not recursively expose /usr/local");
    assert.ok(!syntheticProfile.includes('(subpath "/opt/homebrew")'), "Seatbelt must not recursively expose /opt/homebrew");
    assert.ok(!syntheticProfile.includes('(subpath "/")'), "Seatbelt must never recursively expose /");
  }
  await writeFile(profile, profileText, "utf8");

  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const probe = path.join(root, "probe.mjs");
  await writeFile(
    probe,
    `import fs from "node:fs";
     const out = {};
     try { fs.readFileSync("/etc/passwd"); out.etcRead = "ALLOWED"; } catch (error) { out.etcRead = error.code; }
     try { fs.readFileSync(${JSON.stringify(outsideSecret)}); out.outsideRead = "ALLOWED"; } catch (error) { out.outsideRead = error.code; }
     try { fs.writeFileSync(${JSON.stringify(path.join(root, "written.txt"))}, "x"); out.write = "ALLOWED"; } catch (error) { out.write = error.code; }
     try {
       const net = await import("node:net");
       out.tcp = await new Promise((resolve) => {
         const socket = net.connect({ host: "127.0.0.1", port: ${addr.port} });
         const timer = setTimeout(() => { socket.destroy(); resolve("timeout"); }, 3000);
         socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve("ALLOWED"); });
         socket.once("error", (error) => { clearTimeout(timer); resolve(error.code); });
       });
     } catch (error) { out.tcp = error.code; }
     console.log("KERNEL " + JSON.stringify(out));`,
    "utf8",
  );

  // No `--permission` here: the OS Seatbelt layer alone must deny all four.
  const child = spawn(
    "/usr/bin/sandbox-exec",
    ["-f", profile, process.execPath, probe],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, `${stdout} ${stderr}`);
  const line = stdout.split("\n").find((entry) => entry.startsWith("KERNEL "));
  assert.ok(line, `the probe must report: ${stdout} ${stderr}`);
  const observed = JSON.parse(line.slice("KERNEL ".length)) as Record<string, string>;
  // Kernel-level denials: EPERM from Seatbelt, not a Node permission error.
  assert.equal(observed.etcRead, "EPERM", "/etc/passwd must be kernel-denied");
  assert.equal(observed.outsideRead, "EPERM", "arbitrary outside host files must be kernel-denied");
  assert.equal(observed.write, "EPERM", "a write inside the verify dir must be denied");
  assert.equal(observed.tcp, "EPERM", "live loopback TCP must be kernel-denied (not timeout)");
  assert.equal(connections, 0, "Seatbelt must prevent any connection to the live listener");
  assert.equal(
    await (await import("node:fs/promises")).stat(path.join(root, "written.txt")).then(
      () => true,
      () => false,
    ),
    false,
    "nothing may have been written",
  );
});
