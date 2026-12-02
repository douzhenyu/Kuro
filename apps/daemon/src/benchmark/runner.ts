import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  latestChangeSetPerTask,
  type ChangeSetRecord,
  type MissionDetail,
  type MissionRecord,
  type ProjectBinding,
} from "@kuro/core";
import { createDaemon, type CreateDaemonOptions } from "../daemon.ts";
import type { KuroDaemon } from "../daemon.ts";
import {
  BENCHMARK_CODER_AGENT_ID,
  BENCHMARK_SOLO_AGENT_ID,
  createBenchmarkAdapters,
} from "./agents.ts";
import {
  BENCHMARK_COMPARISONS,
  BENCHMARK_SCENARIOS,
  BENCHMARK_TASKS,
  missionObjective,
  type BenchmarkAxis,
  type BenchmarkScenario,
  type BenchmarkTaskSpec,
} from "./suite.ts";

const execFileAsync = promisify(execFile);

/**
 * The only non-reproducible fields of a report are `generatedAt`, the per-pass
 * `missionId`, each `tasks[].changeSetId`, and every `durationMs`: they identify
 * or time one execution. Everything else (pass rates, rework rates, intervention
 * counts, Token usage, Evolution commit counts) is a deterministic function of
 * the controlled task suite.
 */
export const BENCHMARK_SCHEMA_VERSION = 1;

export type BenchmarkMode = "fake" | "real";

export interface BenchmarkTaskOutcome {
  taskId: string;
  name: string;
  passed: boolean;
  /** Human-readable evidence: which checks matched, or exactly what failed. */
  detail: string;
  changeSetId: string | null;
}

export interface BenchmarkPassMetrics {
  pass: number;
  missionId: string;
  /** The Mission's terminal state; `awaiting_acceptance` only if it stalled. */
  finalState: string;
  durationMs: number;
  tasks: BenchmarkTaskOutcome[];
  tasksPassed: number;
  deliveries: number;
  workerRuns: number;
  reworkAttempts: number;
  reviews: number;
  rejectedReviews: number;
  friction: number;
  humanInterventions: number;
  inputTokens: number;
  outputTokens: number;
  /** Evolution commits this pass produced (0 unless Evolution is enabled). */
  evolutionCommits: number;
}

export interface BenchmarkTotals {
  tasks: number;
  tasksPassed: number;
  taskPassRate: number;
  deliveries: number;
  reworkAttempts: number;
  /** Rework attempts per delivered Task: retries divided by deliveries. */
  reworkRate: number;
  reviews: number;
  rejectedReviews: number;
  humanInterventions: number;
  friction: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Wall-clock duration of every pass of this scenario, in milliseconds. */
  durationMs: number;
  evolutionCommits: number;
}

export interface BenchmarkScenarioMetrics {
  id: string;
  label: string;
  axis: BenchmarkAxis;
  description: string;
  /** The three controlled variables, as actually executed. */
  config: { solo: boolean; reviewer: boolean; evolution: boolean };
  passes: BenchmarkPassMetrics[];
  totals: BenchmarkTotals;
}

/** The five metrics every comparison reports, for BOTH sides and their delta. */
export interface BenchmarkMetricSet {
  taskPassRate: number;
  reworkRate: number;
  humanInterventions: number;
  totalTokens: number;
  durationMs: number;
}

export interface BenchmarkComparisonResult {
  axis: BenchmarkAxis;
  label: string;
  left: string;
  right: string;
  description: string;
  /** The baseline scenario's totals, never only the candidate's. */
  leftMetrics: BenchmarkMetricSet;
  rightMetrics: BenchmarkMetricSet;
  /** `rightMetrics - leftMetrics`, so a positive delta favours the right side. */
  delta: BenchmarkMetricSet;
}

export interface BenchmarkReport {
  schemaVersion: number;
  mode: BenchmarkMode;
  generatedAt: string;
  tasks: { id: string; name: string; writeScope: string[] }[];
  scenarios: BenchmarkScenarioMetrics[];
  comparisons: BenchmarkComparisonResult[];
}

/**
 * An optional automation seam. It runs once per pass AFTER a writable Worker Run
 * is in flight, so a caller (the deterministic test) can inject a real,
 * authenticated human intervention through the Daemon's HTTP control endpoint.
 * Deliberately not used by the reproducible matrix: an intervention that appears
 * in only some scenarios would confound every axis.
 */
export interface BenchmarkInterventionContext {
  pass: number;
  missionId: string;
  url: string;
  workerRunId: string;
  /** The human control token; the caller attaches it to a control endpoint. */
  controlToken: string;
}

export interface RunBenchmarkOptions {
  mode?: BenchmarkMode;
  scenarios?: readonly BenchmarkScenario[];
  tasks?: readonly BenchmarkTaskSpec[];
  /** Parent directory for the throwaway Home Repos and Projects. */
  rootDir?: string;
  /** Keep the generated repositories on disk for inspection. */
  keepWorkspaces?: boolean;
  now?: () => Date;
  log?: (message: string) => void;
  /**
   * Wall-clock bound on one benchmark Mission. Real Harnesses need minutes; the
   * deterministic mode finishes in seconds.
   */
  missionTimeoutMs?: number;
  /** Extra Daemon options (for example a model override in real mode). */
  daemonOptions?: CreateDaemonOptions;
  /** Test/automation seam: inject a real human intervention mid-Mission. */
  intervene?: (context: BenchmarkInterventionContext) => Promise<void>;
  /**
   * Makes the scripted Worker await that intervention, so a test can prove the
   * metric without racing the run. Never enabled by the matrix.
   */
  awaitInterjection?: boolean;
  /** Fires when the scripted Worker's interjection pipe is really attached. */
  onInterjectionAwaiting?: () => void;
}

export class BenchmarkTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    this.name = "BenchmarkTimeoutError";
  }
}

/** A Git infrastructure failure, as opposed to a file absent from a delivery. */
export class BenchmarkGitError extends Error {
  constructor(command: string, stderr: string) {
    super(
      `git ${command} failed while verifying a delivery${
        stderr.trim() ? `: ${stderr.trim()}` : ""
      }`,
    );
    this.name = "BenchmarkGitError";
  }
}

/**
 * Runs the full comparative benchmark: one real Daemon per scenario, real Git
 * repositories per Project, and `FakeHarnessAdapter` (or real Harnesses in
 * `real` mode) driving the same controlled task suite. Nothing about the task
 * suite, the verification, or the metrics changes between modes.
 */
export async function runBenchmark(
  options: RunBenchmarkOptions = {},
): Promise<BenchmarkReport> {
  const mode = options.mode ?? "fake";
  const tasks = options.tasks ?? BENCHMARK_TASKS;
  const scenarios = options.scenarios ?? BENCHMARK_SCENARIOS;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const missionTimeoutMs =
    options.missionTimeoutMs ?? (mode === "real" ? 900_000 : 120_000);

  const results: BenchmarkScenarioMetrics[] = [];
  for (const scenario of scenarios) {
    log(`benchmark: running ${scenario.id} (${mode} mode)`);
    if (options.intervene && !options.awaitInterjection) {
      throw new Error(
        "intervene requires awaitInterjection: a Worker Run that is not awaiting a message would degrade it to another attempt",
      );
    }
    results.push(
      await runScenario({
        scenario,
        tasks,
        mode,
        missionTimeoutMs,
        ...(options.rootDir !== undefined ? { rootDir: options.rootDir } : {}),
        keepWorkspaces: options.keepWorkspaces ?? false,
        ...(options.daemonOptions !== undefined
          ? { daemonOptions: options.daemonOptions }
          : {}),
        ...(options.intervene ? { intervene: options.intervene } : {}),
        ...(options.awaitInterjection ? { awaitInterjection: true } : {}),
        ...(options.onInterjectionAwaiting
          ? { onInterjectionAwaiting: options.onInterjectionAwaiting }
          : {}),
        log,
      }),
    );
  }

  return {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    mode,
    generatedAt: now().toISOString(),
    tasks: tasks.map((task) => ({
      id: task.id,
      name: task.name,
      writeScope: task.writeScope,
    })),
    scenarios: results,
    comparisons: compareScenarios(results),
  };
}

interface RunScenarioInput {
  scenario: BenchmarkScenario;
  tasks: readonly BenchmarkTaskSpec[];
  mode: BenchmarkMode;
  missionTimeoutMs: number;
  rootDir?: string;
  keepWorkspaces: boolean;
  daemonOptions?: CreateDaemonOptions;
  intervene?: (context: BenchmarkInterventionContext) => Promise<void>;
  awaitInterjection?: boolean;
  onInterjectionAwaiting?: () => void;
  log: (message: string) => void;
}

async function runScenario(
  input: RunScenarioInput,
): Promise<BenchmarkScenarioMetrics> {
  const root = await mkdtemp(
    path.join(input.rootDir ?? tmpdir(), `kuro-benchmark-${input.scenario.id}-`),
  );
  const repo = await initBenchmarkRepository(root);
  const adapters =
    input.mode === "fake"
      ? createBenchmarkAdapters({
          scenario: input.scenario,
          tasks: input.tasks,
          workerTimeoutMs: Math.min(input.missionTimeoutMs, 60_000),
          ...(input.awaitInterjection ? { awaitInterjection: true } : {}),
          ...(input.onInterjectionAwaiting
            ? { onInterjectionAwaiting: input.onInterjectionAwaiting }
            : {}),
        })
      : undefined;

  let daemon: KuroDaemon;
  try {
    daemon = await createDaemon({
      ...input.daemonOptions,
      homeRepoPath: path.join(root, "kuro-home"),
      stateDbPath: path.join(root, ".kuro", "state.db"),
      // Explicit, so a developer's shell KURO_CONTROL_TOKEN_FILE can never be
      // written to (and deleted) by a benchmark run.
      controlTokenPath: path.join(root, ".kuro", "control.token"),
      worktreesRoot: path.join(root, "worktrees"),
      port: 0,
      externalSkillsDirs: [],
      // The Evolution axis is exactly this switch: frozen rules keep the Home Repo
      // untouched, while autonomous Evolution is allowed to learn from Friction.
      evolutionReflection: input.scenario.evolution,
      ...(adapters ? { adapters } : {}),
    });
  } catch (error) {
    // A Daemon that never booted owns nothing: drop its throwaway workspace
    // instead of leaving an orphaned Home Repo and repository behind.
    if (!input.keepWorkspaces) await rm(root, { recursive: true, force: true });
    throw error;
  }

  try {
    const { url } = await daemon.start();
    const project = await registerBenchmarkProject({
      url,
      repo,
      solo: input.scenario.solo,
      reviewer: input.scenario.reviewer,
    });

    const passes: BenchmarkPassMetrics[] = [];
    for (let pass = 1; pass <= input.scenario.passes; pass += 1) {
      input.log(`benchmark: ${input.scenario.id} pass ${pass}/${input.scenario.passes}`);
      passes.push(
        await runPass({
          daemon,
          url,
          repo,
          project,
          scenario: input.scenario,
          tasks: input.tasks,
          pass,
          missionTimeoutMs: input.missionTimeoutMs,
          mode: input.mode,
          // Pass 1 is where Reviewer friction teaches the Habit; later passes
          // run with it already in force.
          expectEvolution: input.scenario.evolution && pass === 1,
          ...(input.intervene ? { intervene: input.intervene } : {}),
        }),
      );
    }

    return {
      id: input.scenario.id,
      label: input.scenario.label,
      axis: input.scenario.axis,
      description: input.scenario.description,
      config: {
        solo: input.scenario.solo,
        reviewer: input.scenario.reviewer,
        evolution: input.scenario.evolution,
      },
      passes,
      totals: totalise(passes),
    };
  } finally {
    // Stopping the Daemon also reaps any child Harness process group a real
    // run left behind, so the benchmark never leaks processes between scenarios.
    await daemon.stop().catch(() => {
      // A teardown failure must not hide the benchmark result.
    });
    if (!input.keepWorkspaces) await rm(root, { recursive: true, force: true });
  }
}

/** The Squad a scenario binds, materialized from its `reviewer` variable. */
export const BENCHMARK_SQUAD_NO_REVIEWER = "benchmark-squad";
export const BENCHMARK_SQUAD_WITH_REVIEWER = "benchmark-squad-reviewed";

/**
 * Creates (idempotently) the Squad this scenario binds.
 *
 * The `reviewer` axis must be a real difference in the team, not a difference in
 * what the scripted Leader chooses to do: in `--real` mode the Leader is a real
 * model reading its Squad. The two Squads therefore differ by EXACTLY one member
 * — `code-reviewer` — and share the same Leader and the same Coder.
 */
async function ensureBenchmarkSquad(input: {
  url: string;
  reviewer: boolean;
}): Promise<string> {
  const squadId = input.reviewer
    ? BENCHMARK_SQUAD_WITH_REVIEWER
    : BENCHMARK_SQUAD_NO_REVIEWER;
  const created = await postJson<{ squad: { id: string } }>(`${input.url}/api/squads`, {
    id: squadId,
    name: input.reviewer
      ? "Benchmark Squad (with Reviewer)"
      : "Benchmark Squad (no Reviewer)",
    leader: "solo-engineer",
    members: input.reviewer
      ? ["coder", "code-reviewer"]
      : ["coder"],
    description: input.reviewer
      ? "Leader, Coder, and a read-only Reviewer."
      : "Leader and Coder only: no Reviewer is bound.",
  });
  if (created.status === 201 || created.status === 200) return squadId;
  // A second pass (or a reused root) may already have created it.
  if (created.status === 409) return squadId;
  throw new Error(
    `Failed to create benchmark Squad ${squadId}: ${created.status} ${JSON.stringify(created.body)}`,
  );
}

/**
 * The Harness the Squad's `coder` Agent is bound to.
 *
 * The Solo scenario must use this exact Harness: binding Solo to a different CLI
 * would confound "Solo vs. Squad" with "claude vs. codex" in `--real` mode.
 */
export async function implementationHarness(url: string): Promise<string> {
  const response = await getJson<{ agents: { id: string; harness: string }[] }>(
    `${url}/api/agents`,
  );
  const coder = response.body.agents.find(
    (candidate) => candidate.id === BENCHMARK_CODER_AGENT_ID,
  );
  if (!coder) {
    throw new Error(
      `the benchmark Squad's ${BENCHMARK_CODER_AGENT_ID} Agent is missing from the Home Repo`,
    );
  }
  return coder.harness;
}

async function registerBenchmarkProject(input: {
  url: string;
  repo: string;
  solo: boolean;
  reviewer: boolean;
}): Promise<ProjectBinding> {
  if (input.solo) {
    // A Solo Project needs a WRITABLE Agent of its own: the starter Solo Agent is
    // read-only on purpose. It is bound to the SAME Harness the Squad's `coder`
    // uses, so a Solo-vs-Squad comparison changes exactly one variable (the
    // execution mode), never the implementation CLI.
    const coderHarness = await implementationHarness(input.url);
    const agent = await postJson<{ agent: { id: string } }>(
      `${input.url}/api/agents`,
      {
        id: BENCHMARK_SOLO_AGENT_ID,
        name: "Benchmark Solo Engineer",
        role: "Delivers the whole benchmark task suite in one Mission",
        harness: coderHarness,
        permissionMode: "workspace-write",
        locked: false,
        skills: [],
        args: [],
        worktreePreference: "auto",
        instructions:
          "You implement every step of the Mission objective in the isolated worktree, then report what you delivered.",
      },
    );
    const project = await postJson<ProjectBinding & { mode: string }>(
      `${input.url}/api/projects`,
      {
        name: "Benchmark Solo Project",
        path: input.repo,
        agentId: agent.body.agent.id,
      },
    );
    if (project.status !== 201 || project.body.mode !== "solo") {
      throw new Error(
        `Failed to register the Solo benchmark Project: ${project.status} ${JSON.stringify(project.body)}`,
      );
    }
    return project.body;
  }

  const squadId = await ensureBenchmarkSquad({
    url: input.url,
    reviewer: input.reviewer,
  });
  const project = await postJson<ProjectBinding & { mode: string }>(
    `${input.url}/api/projects`,
    {
      name: "Benchmark Squad Project",
      path: input.repo,
      squadId,
    },
  );
  if (project.status !== 201 || project.body.mode !== "squad") {
    throw new Error(
      `Failed to register the Squad benchmark Project: ${project.status} ${JSON.stringify(project.body)}`,
    );
  }
  return project.body;
}

interface RunPassInput {
  daemon: KuroDaemon;
  url: string;
  repo: string;
  project: ProjectBinding;
  scenario: BenchmarkScenario;
  tasks: readonly BenchmarkTaskSpec[];
  pass: number;
  missionTimeoutMs: number;
  expectEvolution: boolean;
  /** The run mode: `real` verification requires an OS-level sandbox. */
  mode: "fake" | "real";
  intervene?: (context: BenchmarkInterventionContext) => Promise<void>;
}

async function runPass(input: RunPassInput): Promise<BenchmarkPassMetrics> {
  const objective = missionObjective(input.tasks);
  const startedAt = Date.now();
  const started = await postJson<{ mission: MissionRecord }>(
    `${input.url}/api/missions`,
    { projectId: input.project.id, objective },
  );
  if (started.status !== 202) {
    throw new Error(
      `Failed to start a benchmark Mission: ${started.status} ${JSON.stringify(started.body)}`,
    );
  }
  const missionId = started.body.mission.id;

  if (input.intervene) {
    const workerRun = await waitForInflightWritableRun(
      input.url,
      missionId,
      input.missionTimeoutMs,
    );
    await input.intervene({
      pass: input.pass,
      missionId,
      url: input.url,
      workerRunId: workerRun.id,
      controlToken: input.daemon.controlToken,
    });
  }

  let detail = await waitForTerminal(input.url, missionId, input.missionTimeoutMs);
  // A Commander tool call can move the Mission to a terminal state MID-TURN: the
  // Leader Harness is still streaming its final assistant message and its final
  // `harness.token_usage`. Acting on the state change alone would accept a
  // delivery (and record a duration) while the turn is still running, so every
  // read below happens after TRUE Leader-turn settlement.
  await waitForLeaderSettled(input.url, missionId, input.missionTimeoutMs);

  // A reviewed delivery stops at the Acceptance Boundary. Accepting it here (as
  // the benchmark's scripted human) is what lets the Mission complete and the
  // post-Mission Evolution pass run; `keep_branch` never touches the primary
  // checkout, so every pass starts from the same clean baseline.
  if (detail.mission.state === "awaiting_acceptance") {
    const accepted = await postJson<{ mission: MissionRecord }>(
      `${input.url}/api/missions/${missionId}/acceptance/keep-branch`,
      { name: `benchmark-${input.scenario.id}-pass-${input.pass}` },
    );
    if (accepted.status !== 200) {
      throw new Error(
        `Failed to accept the benchmark delivery: ${accepted.status} ${JSON.stringify(accepted.body)}`,
      );
    }
    detail = await waitForState(input.url, missionId, "completed", input.missionTimeoutMs);
    await waitForLeaderSettled(input.url, missionId, input.missionTimeoutMs);
  }
  // Re-read the Mission AFTER settlement: this snapshot is what the metrics and
  // the wall-clock duration are computed from.
  detail = (
    await getJson<MissionDetail>(`${input.url}/api/missions/${missionId}`)
  ).body;
  const durationMs = Date.now() - startedAt;

  // Only the FIRST pass of the Evolution scenario is expected to learn: later
  // passes inherit the Habit that first pass committed, so there is nothing new
  // to wait for (and waiting would poll a Mission that will never evolve).
  const evolutionCommits = input.expectEvolution
    ? await waitForEvolution(input.daemon, missionId)
    : 0;

  const outcomes = await verifyDelivery({
    repo: input.repo,
    detail,
    tasks: input.tasks,
    solo: input.scenario.solo,
    mode: input.mode,
  });

  const usage = input.daemon.workbench.missionTokenUsage(missionId);
  const writableRuns = detail.workerRuns.filter(
    (run) => run.permissionMode === "workspace-write",
  );
  return {
    pass: input.pass,
    missionId,
    finalState: detail.mission.state,
    durationMs,
    tasks: outcomes,
    tasksPassed: outcomes.filter((outcome) => outcome.passed).length,
    deliveries: latestChangeSetPerTask(detail.changeSets).length,
    workerRuns: detail.workerRuns.length,
    reworkAttempts: writableRuns.filter((run) => run.attempt > 1).length,
    reviews: detail.reviews.length,
    rejectedReviews: detail.reviews.filter((review) => review.verdict === "rejected")
      .length,
    friction: detail.friction.length,
    humanInterventions: detail.humanInterventions.length,
    inputTokens: usage.total.inputTokens,
    outputTokens: usage.total.outputTokens,
    evolutionCommits,
  };
}

const TERMINAL_MISSION_STATES = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "awaiting_acceptance",
]);

export async function waitForTerminal(
  url: string,
  missionId: string,
  timeoutMs: number,
): Promise<MissionDetail> {
  const deadline = Date.now() + timeoutMs;
  let last: MissionDetail | null = null;
  // A REAL Leader may submit a Dispatch Plan, which parks the Mission in
  // `awaiting_approval` until a human decides. The benchmark's scripted human
  // approves it (once per revision) so `--real` runs are not blocked forever.
  const approvedRevisions = new Set<number>();
  while (Date.now() < deadline) {
    const detail = (await getJson<MissionDetail>(`${url}/api/missions/${missionId}`))
      .body;
    if (TERMINAL_MISSION_STATES.has(detail.mission.state)) return detail;
    if (detail.mission.state === "awaiting_approval") {
      const pending = detail.plans.filter((plan) => plan.state === "pending").at(-1);
      const revision = pending?.revision ?? 0;
      if (pending && !approvedRevisions.has(revision)) {
        approvedRevisions.add(revision);
        const approved = await postJson<unknown>(
          `${url}/api/missions/${missionId}/plan/approve`,
          { note: "benchmark: approved automatically" },
        );
        if (approved.status !== 200) {
          throw new Error(
            `Failed to approve the scratch Dispatch Plan: ${approved.status} ${JSON.stringify(approved.body)}`,
          );
        }
      }
    }
    last = detail;
    await delay(25);
  }
  // A timeout must explain WHERE the Mission stalled, not just that it did.
  const stalled = last;
  throw new BenchmarkTimeoutError(
    `Mission ${missionId} to settle (state ${stalled?.mission.state ?? "unknown"}; ` +
      `tasks ${stalled?.tasks.map((task) => task.state).join(",") ?? "-"}; ` +
      `worker runs ${stalled?.workerRuns.map((run) => run.state).join(",") ?? "-"}; ` +
      `last events ${stalled?.events.slice(-6).map((event) => event.type).join(",") ?? "-"})`,
    timeoutMs,
  );
}

async function waitForState(
  url: string,
  missionId: string,
  state: MissionRecord["state"],
  timeoutMs: number,
): Promise<MissionDetail> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const detail = (await getJson<MissionDetail>(`${url}/api/missions/${missionId}`))
      .body;
    if (detail.mission.state === state) return detail;
    await delay(25);
  }
  throw new BenchmarkTimeoutError(`Mission ${missionId} to reach ${state}`, timeoutMs);
}

/**
 * The first in-flight writable Worker Run of a Mission. Used only by the
 * intervention seam: the scripted Worker blocks on its interjection pipe, so the
 * run stays in flight until the caller's message arrives.
 */
async function waitForInflightWritableRun(
  url: string,
  missionId: string,
  timeoutMs: number,
): Promise<{ id: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const detail = (await getJson<MissionDetail>(`${url}/api/missions/${missionId}`))
      .body;
    const run = detail.workerRuns.find(
      (candidate) =>
        candidate.permissionMode === "workspace-write" &&
        candidate.state === "running",
    );
    if (run) return { id: run.id };
    await delay(20);
  }
  throw new BenchmarkTimeoutError(
    `an in-flight writable Worker Run for Mission ${missionId}`,
    timeoutMs,
  );
}

/** Waits for the post-Mission Evolution pass and reports how many commits applied. */
async function waitForEvolution(
  daemon: KuroDaemon,
  missionId: string,
  timeoutMs = 120_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const applied = daemon.store
      .listEvolutions(missionId)
      .filter((evolution) => evolution.status === "applied");
    if (applied.length > 0) return applied.length;
    await delay(25);
  }
  // An Evolution axis that learns nothing is a real (and reportable) outcome,
  // not a reason to fail the whole benchmark.
  return 0;
}

/**
 * Assigns Daemon Tasks to suite Tasks with GLOBAL PRIORITY PASSES, so the
 * strongest evidence wins across the whole Mission instead of being consumed by
 * whichever suite Task happens to be graded first.
 *
 * 1a. The PRIMARY declared id: `Task sum-helper: ...` — an id at the START of the
 *     objective (or the bare id, or `<id>: ...`). An id that merely appears later
 *     in the prose is not a declaration: `"Task sum-surface: re-export sum
 *     delivered by sum-helper"` must stay with `sum-surface`.
 * 1b. An objective that names exactly ONE suite id anywhere (and no primary id).
 * 2a. A file the Task ACTUALLY delivered (its latest ChangeSet contains an owned
 *     file).
 * 2b. A declared write scope (fallback only: a Task that merely LISTED a file it
 *     never delivered must not beat one that delivered it).
 * 3.  The full objective / display name.
 *
 * Every tier prefers a candidate that really has a persisted ChangeSet, so an
 * earlier failed/no-delivery attempt declaring the same canonical id can never
 * shadow the later Task that delivered. Every Daemon Task can be claimed by
 * exactly ONE suite Task (`claimedTaskIds`).
 */
export function assignDaemonTasks(
  specs: readonly BenchmarkTaskSpec[],
  detail: Pick<MissionDetail, "tasks">,
  changedFilesByTask: ReadonlyMap<string, readonly string[]>,
): Map<string, string> {
  const claimed = new Set<string>();
  const assigned = new Map<string, string>();
  const escape = (value: string): string =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wordBoundary = (needle: string): RegExp =>
    new RegExp(`(^|[^\\w-])${escape(needle)}([^\\w-]|$)`);
  const delivered = (taskId: string): boolean => changedFilesByTask.has(taskId);
  const changedFiles = (taskId: string): readonly string[] =>
    changedFilesByTask.get(taskId) ?? [];
  const unclaimed = (): MissionDetail["tasks"] =>
    detail.tasks
      .filter((candidate) => !claimed.has(candidate.id))
      // Prefer a Task that actually delivered, in EVERY tier.
      .sort(
        (left, right) =>
          Number(delivered(right.id)) - Number(delivered(left.id)),
      );
  /**
   * True when the files the candidate ACTUALLY DELIVERED belong exclusively to a
   * DIFFERENT suite Task.
   *
   * Only the ChangeSet's files count: a wide declared `writeScope` says what a
   * Task was allowed to touch, never what it delivered, so mixing the two would
   * let a Task that only delivered `src/index.ts` steal `sum-helper`.
   */
  const conflicts = (
    spec: BenchmarkTaskSpec,
    candidate: MissionDetail["tasks"][number],
  ): boolean => {
    const files = changedFiles(candidate.id);
    if (files.length === 0) return false;
    const ownedByThis = files.some((file) => spec.writeScope.includes(file));
    const ownedByOther = files.some((file) =>
      specs.some(
        (other) => other.id !== spec.id && other.writeScope.includes(file),
      ),
    );
    return ownedByOther && !ownedByThis;
  };
  const primaryId = (spec: BenchmarkTaskSpec, objective: string): boolean =>
    new RegExp(
      // `(?![-\\w])` so `sum-helper-extra` is NOT a primary `sum-helper`.
      `^\\s*(?:task\\s+)?${escape(spec.id)}(?![-\\w])(?:\\s*[:\\-\u2014]|$)`,
      "i",
    ).test(objective);
  const mentionedIds = (objective: string): BenchmarkTaskSpec[] =>
    specs.filter((spec) => wordBoundary(spec.id).test(objective));

  const passes: ((
    spec: BenchmarkTaskSpec,
    candidate: MissionDetail["tasks"][number],
  ) => boolean)[] = [
    // 1a. Primary declared id, unless the Task clearly belongs to another spec.
    (spec, candidate) =>
      primaryId(spec, candidate.objective) && !conflicts(spec, candidate),
    // 1b. Exactly one suite id mentioned anywhere.
    (spec, candidate) => {
      const mentioned = mentionedIds(candidate.objective);
      return (
        mentioned.length === 1 &&
        mentioned[0]?.id === spec.id &&
        !conflicts(spec, candidate)
      );
    },
    // 2a. A file the Task ACTUALLY delivered.
    (spec, candidate) =>
      delivered(candidate.id) &&
      spec.writeScope.some((file) => changedFiles(candidate.id).includes(file)),
    // 2b. A declared write scope (only a fallback, and only for a Task that
    // delivered nothing at all — a delivered ChangeSet is the stronger evidence).
    (spec, candidate) =>
      !delivered(candidate.id) &&
      spec.writeScope.some((file) => candidate.writeScope.includes(file)),
    // 3. The full objective or the display name.
    (spec, candidate) =>
      candidate.objective.includes(spec.objective) ||
      candidate.objective.includes(spec.name),
  ];

  /**
   * Runs every pass over ONE candidate class. Delivered candidates are resolved
   * first, so a Task that never produced a ChangeSet can never shadow — in any
   * tier — a Task that actually delivered.
   */
  const runPhases = (candidateClass: (taskId: string) => boolean): void => {
    for (const matches of passes) {
      for (const spec of specs) {
        if (assigned.has(spec.id)) continue;
        const match = unclaimed().find(
          (candidate) =>
            candidateClass(candidate.id) && matches(spec, candidate),
        );
        if (!match) continue;
        claimed.add(match.id);
        assigned.set(spec.id, match.id);
      }
    }
  };
  runPhases((taskId) => delivered(taskId));
  runPhases((taskId) => !delivered(taskId));
  return assigned;
}

/**
 * Verifies a delivery against the controlled task suite by reading each Task's
 * OWN ChangeSet `headCommit` out of the Project's Git object database and
 * EXECUTING the delivered code in an isolated verifier (`sandbox.ts`).
 *
 * A commit created in a disposable worktree shares that object database, so this
 * works after the worktree and its delivery branch were cleaned up. ChangeSets are
 * matched by `taskId` (never by array position): a Task that delivers nothing, or
 * a Task reworked after a later Task already delivered, must still be graded
 * against its own latest delivery.
 *
 * Every Task's expected files are collected into ONE delivered tree, so a Task
 * that re-exports another Task's module can really be imported and called (the
 * two deliveries live on separate branches, so neither commit contains the other).
 */
export async function verifyDelivery(input: {
  repo: string;
  detail: MissionDetail;
  tasks: readonly BenchmarkTaskSpec[];
  solo: boolean;
  /** `real` model-written code requires OS-level isolation (fails closed). */
  mode?: "fake" | "real";
}): Promise<BenchmarkTaskOutcome[]> {
  const latest = latestChangeSetPerTask(input.detail.changeSets);
  const byTaskId = new Map<string, ChangeSetRecord>(
    latest.map((changeSet) => [changeSet.taskId, changeSet]),
  );
  const changedFilesByTask = new Map<string, readonly string[]>(
    latest.map((changeSet) => [changeSet.taskId, changeSet.changedFiles]),
  );
  // A Solo Mission delivers the whole multi-step objective in ONE Worker Run, so
  // it has exactly one Daemon Task and one ChangeSet, looked up by that Task's OWN
  // id — a count-based `latest[0]` guess would mis-grade anything else the Daemon
  // reports (a retry, an extra row).
  const soloTask = input.solo ? input.detail.tasks[0] : undefined;
  const soloDelivery =
    soloTask !== undefined ? byTaskId.get(soloTask.id) : undefined;
  const assignments = input.solo
    ? new Map<string, string>()
    : assignDaemonTasks(input.tasks, input.detail, changedFilesByTask);
  const deliveryFor = (task: BenchmarkTaskSpec): ChangeSetRecord | undefined => {
    if (input.solo) return soloDelivery;
    const daemonTaskId = assignments.get(task.id);
    return daemonTaskId === undefined ? undefined : byTaskId.get(daemonTaskId);
  };

  // Collect the whole delivered tree first: materialize every committed file as
  // raw bytes from each matched ChangeSet (preserving binary fixtures and helper
  // modules such as `src/extra.ts`), then read each Task's required files from
  // the ChangeSet that owns that Task so required deliverables take precedence.
  const deliveredFiles = new Map<string, Buffer>();
  const missingByTask = new Map<string, string[]>();
  const isSafeRelativeRepoPath = (relativePath: string): boolean => {
    if (relativePath.length === 0 || relativePath.startsWith("/")) return false;
    const segments = relativePath.split("/");
    return !segments.some((segment) => segment === "" || segment === "." || segment === "..");
  };
  for (const task of input.tasks) {
    const changeSet = deliveryFor(task);
    if (!changeSet) continue;
    for (const relativePath of changeSet.changedFiles) {
      if (!isSafeRelativeRepoPath(relativePath)) continue;
      const content = await readCommitFile(
        input.repo,
        changeSet.headCommit,
        relativePath,
      );
      if (content !== null) deliveredFiles.set(relativePath, content);
    }
  }
  for (const task of input.tasks) {
    const changeSet = deliveryFor(task);
    if (!changeSet) continue;
    const missing: string[] = [];
    for (const relativePath of Object.keys(
      task.content({ documentedExports: true }),
    )) {
      const content = await readCommitFile(
        input.repo,
        changeSet.headCommit,
        relativePath,
      );
      if (content === null) missing.push(relativePath);
      else deliveredFiles.set(relativePath, content);
    }
    if (missing.length > 0) missingByTask.set(task.id, missing);
  }

  const outcomes: BenchmarkTaskOutcome[] = [];
  for (const task of input.tasks) {
    const changeSet = deliveryFor(task);
    if (!changeSet) {
      outcomes.push({
        taskId: task.id,
        name: task.name,
        passed: false,
        detail:
          input.detail.mission.state === "failed"
            ? `Mission failed: ${input.detail.mission.failureReason ?? "unknown reason"}`
            : "No ChangeSet was delivered for this Task",
        changeSetId: null,
      });
      continue;
    }
    const missing = missingByTask.get(task.id);
    if (missing !== undefined) {
      outcomes.push({
        taskId: task.id,
        name: task.name,
        passed: false,
        detail: `Missing from the delivery: ${missing.join(", ")}`,
        changeSetId: changeSet.id,
      });
      continue;
    }
    const verification = await task.verify(deliveredFiles, {
      mode: input.mode ?? "fake",
    });
    outcomes.push({
      taskId: task.id,
      name: task.name,
      passed: verification.passed,
      detail: `${verification.detail} (${changeSet.headCommit.slice(0, 12)})`,
      changeSetId: changeSet.id,
    });
  }
  return outcomes;
}

/**
 * Reads one file out of a commit. A path the commit genuinely does not contain is
 * `null`; anything else (a missing `git` binary, a corrupt repository, a rejected
 * command) is an INFRASTRUCTURE error that must fail the benchmark loudly instead
 * of being reported as a failed Task.
 */
async function readCommitFile(
  repo: string,
  commit: string,
  relativePath: string,
): Promise<Buffer | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      [...HERMETIC_GIT_ARGS, "-C", repo, "show", `${commit}:${relativePath}`],
      {
        encoding: "buffer",
        maxBuffer: 8 * 1024 * 1024,
        env: sanitizedGitEnv(),
      },
    );
    return stdout;
  } catch (error) {
    const rawStderr = (error as { stderr?: unknown }).stderr;
    const stderr = Buffer.isBuffer(rawStderr)
      ? rawStderr.toString("utf8")
      : String(rawStderr ?? "");
    if (isMissingCommitPath(stderr)) return null;
    throw new BenchmarkGitError(`show ${commit}:${relativePath}`, stderr);
  }
}

/** Git's own wording for "this commit does not contain that path". */
function isMissingCommitPath(stderr: string): boolean {
  return /does not exist in|exists on disk, but not in|path .* does not exist/i.test(
    stderr,
  );
}

/**
 * The same repository-locator sanitization the Daemon uses: an inherited
 * `GIT_DIR`/`GIT_WORK_TREE` could otherwise make a verification read a DIFFERENT
 * repository than the Project under test.
 */
export function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_CEILING_DIRECTORIES",
    "GIT_SUPER_PREFIX",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
  ]) {
    delete env[name];
  }
  // The benchmark creates and commits throwaway repositories. A host user's
  // global/system Git configuration and init template are arbitrary executable
  // content (`core.hooksPath`, `init.templateDir`, commit filters), so they are
  // neutralized exactly as the Daemon does for its own Git children: no global
  // config, no system config, no template directory.
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_SYSTEM = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TEMPLATE_DIR = "";
  // `$XDG_CONFIG_HOME/git/ignore` (or `~/.config/git/ignore`) is read as the
  // global excludes file even when the config files are disabled. A host rule
  // ignoring `README.md` would make the benchmark's own initial commit fail, so
  // the XDG config location is cleared as well.
  delete env.XDG_CONFIG_HOME;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  return env;
}

/**
 * Flags every benchmark Git call carries. `--no-verify` skips `pre-commit` and
 * `commit-msg` but NOT `prepare-commit-msg`, and a repository can be configured
 * with `core.hooksPath` before the first commit, so hooks are disabled OUTRIGHT
 * and the init template is pinned to an empty value.
 */
const HERMETIC_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "init.templateDir=",
  "-c",
  // Belt and braces: no global excludes file, no matter how Git was configured.
  "core.excludesFile=/dev/null",
  "-c",
  "commit.gpgsign=false",
] as const;

function totalise(passes: readonly BenchmarkPassMetrics[]): BenchmarkTotals {
  const totals = passes.reduce(
    (accumulator, pass) => {
      accumulator.tasks += pass.tasks.length;
      accumulator.tasksPassed += pass.tasksPassed;
      accumulator.deliveries += pass.deliveries;
      accumulator.reworkAttempts += pass.reworkAttempts;
      accumulator.reviews += pass.reviews;
      accumulator.rejectedReviews += pass.rejectedReviews;
      accumulator.humanInterventions += pass.humanInterventions;
      accumulator.friction += pass.friction;
      accumulator.inputTokens += pass.inputTokens;
      accumulator.outputTokens += pass.outputTokens;
      accumulator.durationMs += pass.durationMs;
      accumulator.evolutionCommits += pass.evolutionCommits;
      return accumulator;
    },
    {
      tasks: 0,
      tasksPassed: 0,
      deliveries: 0,
      reworkAttempts: 0,
      reviews: 0,
      rejectedReviews: 0,
      humanInterventions: 0,
      friction: 0,
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 0,
      evolutionCommits: 0,
    },
  );
  return {
    ...totals,
    taskPassRate: ratio(totals.tasksPassed, totals.tasks),
    reworkRate: ratio(totals.reworkAttempts, totals.deliveries),
    totalTokens: totals.inputTokens + totals.outputTokens,
  };
}

/** A ratio rounded to four decimals, so the JSON report stays reproducible. */
function ratio(numerator: number, denominator: number): number {
  if (denominator === 0) return 0;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

function metricSet(totals: BenchmarkTotals): BenchmarkMetricSet {
  return {
    taskPassRate: totals.taskPassRate,
    reworkRate: totals.reworkRate,
    humanInterventions: totals.humanInterventions,
    totalTokens: totals.totalTokens,
    durationMs: totals.durationMs,
  };
}

function compareScenarios(
  scenarios: readonly BenchmarkScenarioMetrics[],
): BenchmarkComparisonResult[] {
  const byId = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  const results: BenchmarkComparisonResult[] = [];
  for (const comparison of BENCHMARK_COMPARISONS) {
    const left = byId.get(comparison.left);
    const right = byId.get(comparison.right);
    // A caller may run a subset of scenarios; a comparison only exists when BOTH
    // sides did run, so a partial run never reports a fabricated delta.
    if (!left || !right) continue;
    const leftMetrics = metricSet(left.totals);
    const rightMetrics = metricSet(right.totals);
    results.push({
      axis: comparison.axis,
      label: comparison.label,
      left: comparison.left,
      right: comparison.right,
      description: comparison.description,
      leftMetrics,
      rightMetrics,
      delta: {
        taskPassRate: round(rightMetrics.taskPassRate - leftMetrics.taskPassRate),
        reworkRate: round(rightMetrics.reworkRate - leftMetrics.reworkRate),
        humanInterventions:
          rightMetrics.humanInterventions - leftMetrics.humanInterventions,
        totalTokens: rightMetrics.totalTokens - leftMetrics.totalTokens,
        durationMs: rightMetrics.durationMs - leftMetrics.durationMs,
      },
    });
  }
  return results;
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** Renders the human-readable report that always accompanies the JSON one. */
export function renderBenchmarkReport(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push("# Kuro comparative Benchmark");
  lines.push("");
  lines.push(
    `Mode: **${report.mode}** · Task suite: ${report.tasks.length} Tasks per Mission · Generated: ${report.generatedAt}`,
  );
  lines.push("");
  lines.push(
    "Reproducibility: pass rates, rework rates, intervention counts, Token usage, and Evolution commit counts are deterministic. Only `generatedAt`, each pass's `missionId`, each Task outcome's `changeSetId`, and every `durationMs` vary between runs.",
  );
  lines.push("");
  lines.push("## Scenario results");
  lines.push("");
  lines.push(
    "| Scenario | Configuration | Task pass rate | Rework rate | Human interventions | Tokens | Wall clock | Evolution commits |",
  );
  lines.push(
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const scenario of report.scenarios) {
    const totals = scenario.totals;
    const configuration = [
      scenario.config.solo ? "Solo" : "Squad",
      scenario.config.reviewer ? "Reviewer" : "no Reviewer",
      scenario.config.evolution ? "Evolution" : "frozen rules",
    ].join(" · ");
    lines.push(
      [
        `| ${scenario.label}`,
        configuration,
        percent(totals.taskPassRate),
        percent(totals.reworkRate),
        String(totals.humanInterventions),
        String(totals.totalTokens),
        `${Math.round(totals.durationMs / 100) / 10}s`,
        String(totals.evolutionCommits),
      ].join(" | ") + " |",
    );
  }
  lines.push("");
  lines.push(
    "Task pass rate = verified Task deliveries / Tasks attempted (verification imports the delivered module and calls it). Rework rate = rework Worker Run attempts / delivered ChangeSets. Human interventions counts every recorded `HumanIntervention` (a user message or a Leader follow-up); the reproducible matrix injects none, so every axis differs in exactly one variable. Token usage is the Daemon's own persisted `harness.token_usage` sum.",
  );
  lines.push("");
  lines.push("## Required comparisons");
  for (const comparison of report.comparisons) {
    lines.push("");
    lines.push(`### ${comparison.label}`);
    lines.push("");
    lines.push(comparison.description);
    lines.push("");
    lines.push(`- left (baseline): \`${comparison.left}\``);
    lines.push(`- right (candidate): \`${comparison.right}\``);
    lines.push("");
    lines.push("| Metric | Left | Right | Delta (right − left) |");
    lines.push("| --- | --- | --- | --- |");
    lines.push(
      `| Task pass rate | ${percent(comparison.leftMetrics.taskPassRate)} | ${percent(comparison.rightMetrics.taskPassRate)} | ${percent(comparison.delta.taskPassRate)} |`,
    );
    lines.push(
      `| Rework rate | ${percent(comparison.leftMetrics.reworkRate)} | ${percent(comparison.rightMetrics.reworkRate)} | ${percent(comparison.delta.reworkRate)} |`,
    );
    lines.push(
      `| Human interventions | ${comparison.leftMetrics.humanInterventions} | ${comparison.rightMetrics.humanInterventions} | ${comparison.delta.humanInterventions} |`,
    );
    lines.push(
      `| Token usage | ${comparison.leftMetrics.totalTokens} | ${comparison.rightMetrics.totalTokens} | ${comparison.delta.totalTokens} |`,
    );
    lines.push(
      `| Wall-clock duration | ${comparison.leftMetrics.durationMs}ms | ${comparison.rightMetrics.durationMs}ms | ${comparison.delta.durationMs}ms |`,
    );
  }
  lines.push("");
  lines.push("## Per-pass evidence");
  for (const scenario of report.scenarios) {
    lines.push("");
    lines.push(`### ${scenario.label} (\`${scenario.id}\`)`);
    lines.push("");
    for (const pass of scenario.passes) {
      lines.push(
        `- Pass ${pass.pass} · Mission \`${pass.missionId}\` · ${pass.finalState} · ${pass.tasksPassed}/${pass.tasks.length} Tasks passed · ${pass.deliveries} ChangeSets · ${pass.reworkAttempts} rework attempt(s) · ${pass.rejectedReviews}/${pass.reviews} review(s) rejected · ${pass.humanInterventions} intervention(s) · ${pass.inputTokens + pass.outputTokens} tokens · ${pass.durationMs}ms`,
      );
      for (const task of pass.tasks) {
        lines.push(
          `  - ${task.passed ? "PASS" : "FAIL"} \`${task.taskId}\` — ${task.detail}`,
        );
      }
    }
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function percent(value: number): string {
  return `${Math.round(value * 10_000) / 100}%`;
}

/**
 * Waits until no Leader turn is running for this Mission.
 *
 * `/api/missions/:id/leader` answers from the Daemon's own in-flight turn
 * bookkeeping, which is cleared only AFTER the turn's assistant message and Token
 * usage events are persisted. That makes it the settlement boundary a benchmark
 * (or a test) must cross before reading final numbers.
 */
export async function waitForLeaderSettled(
  url: string,
  missionId: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await getJson<{ active?: unknown }>(
      `${url}/api/missions/${missionId}/leader`,
    );
    if (response.status === 200 && response.body.active === false) return;
    await delay(25);
  }
  throw new BenchmarkTimeoutError(
    `Mission ${missionId}'s Leader turn to settle`,
    timeoutMs,
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A real Git Project with one initial commit, isolated per scenario. */
export async function initBenchmarkRepository(root: string): Promise<string> {
  const repo = path.join(root, "benchmark-project");
  await mkdir(repo, { recursive: true });
  await git(root, ["init", "--initial-branch=main", repo]);
  await writeFile(
    path.join(repo, "README.md"),
    "# Benchmark Project\n\nA tiny TypeScript project used by the Kuro benchmark.\n",
    "utf8",
  );
  await git(repo, ["add", "--all"]);
  await git(repo, [
    "-c",
    "user.name=Kuro Benchmark",
    "-c",
    "user.email=benchmark@kuro.local",
    "commit",
    "-m",
    "chore: initial benchmark commit",
  ]);
  return repo;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    [...HERMETIC_GIT_ARGS, ...args],
    { cwd, env: sanitizedGitEnv() },
  );
  return stdout.trim();
}

async function getJson<T>(url: string): Promise<{ status: number; body: T }> {
  const response = await fetch(url);
  return { status: response.status, body: (await response.json()) as T };
}

async function postJson<T>(
  url: string,
  body: unknown,
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}
