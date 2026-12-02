import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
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
import { makeTempDir, removeDir, runGit } from "./helpers.ts";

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
});
