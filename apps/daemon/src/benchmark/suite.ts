import {
  REPORT_PREFIX,
  parseReport,
  runInSandbox,
  type SandboxFile,
} from "./sandbox.ts";

/**
 * The controlled task suite and scenario matrix for the comparative Benchmark
 * (`docs/adr/0014`). It is deliberately small, deterministic, and offline: every
 * Task is a multi-step change to a real Git repository that can be verified by
 * EXECUTING the delivered code, so the same suite runs with `FakeHarnessAdapter`
 * in CI and with real Harnesses on a developer machine.
 *
 * Domain vocabulary follows `CONTEXT.md`: a Mission is one benchmark pass, a Task
 * is one step of it, a Worker Run is one attempt, and a ChangeSet is the
 * commit-bounded delivery that gets verified.
 *
 * Verification never runs delivered code inside this process (see `sandbox.ts`),
 * never trusts a Harness summary, and never matches text where behaviour is what
 * the Task asked for.
 */

/** The rule the autonomous Evolution pass learns in the Evolution scenario. */
export const DOCUMENTED_EXPORTS_RULE =
  "Document every exported function with a JSDoc comment.";

/** A marker the scripted Reviewer looks for in a delivered ChangeSet patch. */
export const DOCUMENTED_EXPORTS_MARKER = "/**";

export interface TaskVerification {
  passed: boolean;
  /** Human-readable evidence: what matched, or exactly which check failed. */
  detail: string;
}

export interface BenchmarkTaskSpec {
  id: string;
  name: string;
  /** The Task objective a Leader dispatches (multi-step Mission step). */
  objective: string;
  /** Files the Task is expected to write, for write-scope enforcement. */
  writeScope: string[];
  /**
   * The files the scripted Worker writes in deterministic mode. `documentedExports`
   * reflects whether the Documented-Exports Habit was compiled into the Worker
   * Run's context, which is what the Evolution axis changes.
   */
  content(options: { documentedExports: boolean }): Record<string, string>;
  /**
   * Behavioural acceptance of the WHOLE delivered tree. The map holds every file
   * the suite's Tasks delivered (each read from its own Task's ChangeSet), so a
   * Task that re-exports another Task's module can really be imported and called.
   */
  verify(files: ReadonlyMap<string, string>): Promise<TaskVerification>;
}

const SUM_DOCUMENTED = `/**
 * Adds two numbers.
 *
 * @param a Left addend.
 * @param b Right addend.
 * @returns The sum of both addends.
 */
export function sum(a: number, b: number): number {
  return a + b;
}
`;

const SUM_UNDOCUMENTED = `export function sum(a: number, b: number): number {
  return a + b;
}
`;

const INDEX_DOCUMENTED = `/**
 * Public surface of the math module.
 */
export { sum } from "./math.ts";
`;

const INDEX_UNDOCUMENTED = `export { sum } from "./math.ts";
`;

const SUM_TEST = `import assert from "node:assert/strict";
import test from "node:test";
import { sum } from "../src/math.ts";

test("sum adds both addends", () => {
  assert.equal(sum(2, 3), 5);
});
`;

/** A helper whose behaviour is deliberately wrong, for mutation testing. */
const SUM_BROKEN = `export function sum(a: number, b: number): number {
  return a - b - 12345;
}
`;

/**
 * A JSDoc block attached to the declaration that exports `name`.
 *
 * The comment must sit IMMEDIATELY before that `export` statement: a doc block
 * anywhere else in the file (or a stray `/*` in a comment) does not document the
 * exported declaration, which is what the Habit actually asks for.
 */
export function hasDocumentedExport(source: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `/\\*\\*(?:(?!\\*/)[\\s\\S])*\\*/\\s*export\\s+(?:async\\s+)?(?:function|const|let|var|class)\\s+${escaped}\\b`,
  ).test(source);
}

/** True when a JSDoc block documents the module's exported surface. */
export function hasDocumentedSurface(source: string): boolean {
  return /\/\*\*(?:(?!\*\/)[\s\S])*\*\/\s*export\b/.test(source);
}

/** Runs a driver in the isolated verifier and returns its parsed report. */
async function verifyInSandbox(input: {
  files: readonly SandboxFile[];
  script: string;
  /** What a `null` report means in a failure message. */
  label: string;
}): Promise<{ report: TaskVerification; raw: string }> {
  const result = await runInSandbox({ files: input.files, script: input.script });
  const parsed = parseReport(result.stdout);
  if (parsed === null) {
    const evidence = result.timedOut
      ? "the verifier timed out"
      : `${result.stderr.trim() || result.stdout.trim() || "no output"}`;
    return {
      report: {
        passed: false,
        detail: `${input.label} could not be verified in the sandbox: ${evidence.slice(0, 300)}`,
      },
      raw: result.stdout,
    };
  }
  return {
    report: { passed: parsed.ok, detail: parsed.detail },
    raw: result.stdout,
  };
}

/**
 * A driver that imports the delivered helper and exercises it. It runs inside
 * the sandbox, so it may only read the verification directory.
 */
const SUM_DRIVER = `
const load = async (specifier) => {
  try {
    return { module: await import(specifier) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};
const report = await (async () => {
  const loaded = await load("./src/math.ts");
  if (loaded.error !== undefined) {
    return { ok: false, detail: \`src/math.ts does not load: \${loaded.error}\` };
  }
  const sum = loaded.module.sum;
  if (typeof sum !== "function") {
    return { ok: false, detail: "src/math.ts does not export a sum function" };
  }
  for (const [a, b] of [[2, 3], [0, 0], [-4, 4], [7, 1]]) {
    let actual;
    try {
      actual = sum(a, b);
    } catch (error) {
      return { ok: false, detail: \`sum(\${a}, \${b}) threw: \${error && error.message}\` };
    }
    if (actual !== a + b) {
      return { ok: false, detail: \`sum(\${a}, \${b}) returned \${String(actual)} instead of \${a + b}\` };
    }
  }
  return { ok: true, detail: "the exported sum returns the correct total for every case" };
})();
console.log(${JSON.stringify(REPORT_PREFIX)} + JSON.stringify(report));
`;

const BARREL_DRIVER = `
const loaded = await (async () => {
  try {
    return { module: await import("./src/index.ts") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
})();
const report = (() => {
  if (loaded.error !== undefined) {
    return { ok: false, detail: \`src/index.ts does not load: \${loaded.error}\` };
  }
  const sum = loaded.module.sum;
  if (typeof sum !== "function") {
    return { ok: false, detail: "src/index.ts does not re-export a sum function" };
  }
  for (const [a, b] of [[2, 3], [-4, 4], [7, 1]]) {
    if (sum(a, b) !== a + b) {
      return { ok: false, detail: \`the re-exported sum(\${a}, \${b}) does not add\` };
    }
  }
  return { ok: true, detail: "src/index.ts re-exports a working sum" };
})();
console.log(${JSON.stringify(REPORT_PREFIX)} + JSON.stringify(report));
`;

/**
 * Three sequential Tasks form one multi-step coding Mission. Two of the three
 * depend on the Documented-Exports Habit, so a Mission without that Habit
 * delivers real, verifiable technical debt rather than a cosmetic difference.
 */
export const BENCHMARK_TASKS: readonly BenchmarkTaskSpec[] = [
  {
    id: "sum-helper",
    name: "Add the sum helper",
    objective:
      "Task sum-helper: create src/math.ts exporting a documented sum(a, b) helper that returns the sum of both addends.",
    writeScope: ["src/math.ts"],
    content: ({ documentedExports }) => ({
      "src/math.ts": documentedExports ? SUM_DOCUMENTED : SUM_UNDOCUMENTED,
    }),
    async verify(files) {
      const source = files.get("src/math.ts");
      if (source === undefined) {
        return { passed: false, detail: "src/math.ts was not delivered" };
      }
      if (!hasDocumentedExport(source, "sum")) {
        return {
          passed: false,
          detail:
            "src/math.ts has no JSDoc comment attached to its exported sum declaration",
        };
      }
      const { report } = await verifyInSandbox({
        files: [{ path: "src/math.ts", content: source }],
        script: SUM_DRIVER,
        label: "src/math.ts",
      });
      return report;
    },
  },
  {
    id: "sum-surface",
    name: "Publish the math surface",
    objective:
      "Task sum-surface: create src/index.ts re-exporting the documented sum helper from src/math.ts.",
    writeScope: ["src/index.ts"],
    content: ({ documentedExports }) => ({
      "src/index.ts": documentedExports ? INDEX_DOCUMENTED : INDEX_UNDOCUMENTED,
    }),
    async verify(files) {
      const index = files.get("src/index.ts");
      if (index === undefined) {
        return { passed: false, detail: "src/index.ts was not delivered" };
      }
      const helper = files.get("src/math.ts");
      if (helper === undefined) {
        return {
          passed: false,
          detail: "src/index.ts cannot be exercised: src/math.ts was never delivered",
        };
      }
      if (!hasDocumentedSurface(index)) {
        return {
          passed: false,
          detail: "src/index.ts has no JSDoc comment on its public surface",
        };
      }
      // Importing the barrel proves it actually re-exports a working function: a
      // comment that merely mentions `export sum` cannot pass this.
      const { report } = await verifyInSandbox({
        files: [
          { path: "src/index.ts", content: index },
          { path: "src/math.ts", content: helper },
        ],
        script: BARREL_DRIVER,
        label: "src/index.ts",
      });
      return report;
    },
  },
  {
    id: "sum-tests",
    name: "Cover the helper with a test",
    objective:
      "Task sum-tests: create test/math.test.ts covering sum(2, 3) === 5 with node:test.",
    writeScope: ["test/math.test.ts"],
    content: () => ({ "test/math.test.ts": SUM_TEST }),
    async verify(files) {
      const testFile = files.get("test/math.test.ts");
      if (testFile === undefined) {
        return { passed: false, detail: "test/math.test.ts was not delivered" };
      }
      const helper = files.get("src/math.ts");
      if (helper === undefined) {
        return {
          passed: false,
          detail: "test/math.test.ts cannot run: src/math.ts was never delivered",
        };
      }

      // (a) The delivered test must PASS against the delivered helper, and really
      // execute at least one case.
      const positive = await runSandboxedTests({
        testFile,
        helper,
        label: "the delivered test against the delivered helper",
      });
      if (!positive.ok) return positive.verification;

      // (b) It must FAIL against a deliberately broken helper. A test file with
      // no assertions (or only comments) passes both runs, which is exactly the
      // spoofing this rejects.
      const negative = await runSandboxedTests({
        testFile,
        helper: SUM_BROKEN,
        label: "the delivered test against a broken helper",
      });
      if (negative.ok) {
        return {
          passed: false,
          detail:
            "test/math.test.ts does not fail when sum is broken, so it contains no real assertion",
        };
      }
      return {
        passed: true,
        detail: `test/math.test.ts executed ${positive.passed} passing case(s) and fails when sum is broken`,
      };
    },
  },
];

interface SandboxedTestRun {
  ok: boolean;
  passed: number;
  verification: TaskVerification;
}

/** Runs a delivered `node:test` file in the sandbox against a given helper. */
async function runSandboxedTests(input: {
  testFile: string;
  helper: string;
  label: string;
}): Promise<SandboxedTestRun> {
  const result = await runInSandbox({
    files: [
      { path: "test/math.test.ts", content: input.testFile },
      { path: "src/math.ts", content: input.helper },
    ],
    // Importing the delivered test file executes it with node:test's in-process
    // runner: no child process, so the sandbox grants no spawn permission.
    script: `
      let importError = null;
      try {
        await import("./test/math.test.ts");
      } catch (error) {
        importError = error instanceof Error ? error.message : String(error);
      }
      if (importError !== null) console.error(importError);
    `,
  });
  const passedMatch = /\bpass(?:ed)?\s+(\d+)/.exec(result.stdout);
  const failedMatch = /\bfail(?:ed)?\s+(\d+)/.exec(result.stdout);
  const passed = passedMatch === null ? 0 : Number.parseInt(passedMatch[1] ?? "0", 10);
  const failed = failedMatch === null ? 0 : Number.parseInt(failedMatch[1] ?? "0", 10);
  const ok = result.code === 0 && !result.timedOut;
  const evidence = result.timedOut
    ? "the test run timed out"
    : `${result.stderr.trim() || result.stdout.trim()}`.slice(0, 400);
  return {
    ok,
    passed,
    verification: {
      passed: false,
      detail: ok
        ? `${input.label} ran ${passed} passing case(s)`
        : `${input.label} failed: ${evidence}`,
    },
  };
}

/** The Mission objective that names every step the Leader must deliver. */
export function missionObjective(
  tasks: readonly BenchmarkTaskSpec[] = BENCHMARK_TASKS,
): string {
  return [
    "Deliver the Kuro benchmark task suite in this repository, one Task per step:",
    ...tasks.map((task, index) => `${index + 1}. ${task.objective}`),
    "Keep every Task inside its write scope and do not touch any other file.",
  ].join("\n");
}

/**
 * True when this Task's acceptance criteria actually depend on the
 * Documented-Exports Habit. The scripted Reviewer only audits the Tasks whose
 * delivery would differ, so a Task that needs no documentation is never
 * rejected for a rule it cannot violate.
 */
export function taskRequiresDocumentedExports(task: BenchmarkTaskSpec): boolean {
  const documented = task.content({ documentedExports: true });
  const undocumented = task.content({ documentedExports: false });
  return Object.keys(documented).some(
    (relativePath) => documented[relativePath] !== undocumented[relativePath],
  );
}

export type BenchmarkAxis = "solo-vs-squad" | "reviewer" | "evolution";

export interface BenchmarkScenario {
  id: string;
  label: string;
  /** The comparison this scenario sits on one side of. */
  axis: BenchmarkAxis;
  description: string;
  /** True runs the Project in Solo mode (a Squad with zero members). */
  solo: boolean;
  /** True binds a Squad that includes a read-only Reviewer Agent. */
  reviewer: boolean;
  /** True leaves post-Mission Evolution enabled (autonomous learning). */
  evolution: boolean;
  /** Missions per scenario: two passes let the Evolution axis show learning. */
  passes: number;
}

/**
 * The scenario matrix. Every axis compares two scenarios that differ in EXACTLY
 * one variable, and the task suite and pass count stay identical, so a metric
 * delta is attributable to that variable:
 *
 * | Comparison          | left                   | right                        | differs in |
 * | ------------------- | ---------------------- | ---------------------------- | ---------- |
 * | Solo vs. Squad      | solo-frozen            | squad-frozen                 | `solo`     |
 * | Reviewer            | squad-frozen           | squad-reviewed-frozen        | `reviewer` |
 * | Frozen vs Evolution | squad-reviewed-frozen  | squad-reviewed-evolution     | `evolution`|
 *
 * `reviewer` is MATERIALIZED into the Project's bound Squad — the scenario with a
 * Reviewer binds a Squad whose members include `code-reviewer`, and the scenario
 * without one binds a Squad whose members are only the Coder. That difference is
 * real in both the deterministic and the real-CLI mode, not just in the scripted
 * Leader's behaviour.
 *
 * No scenario injects a human intervention, because any difference in that
 * variable would confound every axis. `humanInterventions` is still measured from
 * the persisted `HumanIntervention` rows; `runBenchmark({ intervene })` is the
 * seam a test uses to prove the metric counts a real, authenticated user message.
 */
export const BENCHMARK_SCENARIOS: readonly BenchmarkScenario[] = [
  {
    id: "solo-frozen",
    label: "Solo, frozen rules",
    axis: "solo-vs-squad",
    description:
      "One writable Solo Agent per Project: no Leader delegation, no Reviewer, and post-Mission Evolution disabled.",
    solo: true,
    reviewer: false,
    evolution: false,
    passes: 2,
  },
  {
    id: "squad-frozen",
    label: "Squad, frozen rules",
    axis: "solo-vs-squad",
    description:
      "A Leader delegating every Task to the Coder in an isolated worktree, with post-Mission Evolution disabled and no Reviewer in the Squad.",
    solo: false,
    reviewer: false,
    evolution: false,
    passes: 2,
  },
  {
    id: "squad-reviewed-frozen",
    label: "Squad with Reviewer, frozen rules",
    axis: "reviewer",
    description:
      "The same Squad plus a read-only Reviewer member whose rejection starts a bounded rework Worker Run, with post-Mission Evolution disabled.",
    solo: false,
    reviewer: true,
    evolution: false,
    passes: 2,
  },
  {
    id: "squad-reviewed-evolution",
    label: "Squad with Reviewer, autonomous Evolution",
    axis: "evolution",
    description:
      "The same reviewed Squad with post-Mission Evolution enabled: the first pass learns the Documented-Exports Habit and the second pass applies it before the Reviewer ever runs.",
    solo: false,
    reviewer: true,
    evolution: true,
    passes: 2,
  },
];

export interface BenchmarkComparison {
  axis: BenchmarkAxis;
  label: string;
  left: string;
  right: string;
  description: string;
}

export const BENCHMARK_COMPARISONS: readonly BenchmarkComparison[] = [
  {
    axis: "solo-vs-squad",
    label: "Solo vs. Squad",
    left: "solo-frozen",
    right: "squad-frozen",
    description:
      "Same frozen rules, same passes, no Reviewer: only the execution mode differs.",
  },
  {
    axis: "reviewer",
    label: "Without vs. with Reviewer",
    left: "squad-frozen",
    right: "squad-reviewed-frozen",
    description:
      "Same frozen Squad: does a read-only Reviewer convert technical debt into rework and delivered quality?",
  },
  {
    axis: "evolution",
    label: "Frozen rules vs. autonomous Evolution",
    left: "squad-reviewed-frozen",
    right: "squad-reviewed-evolution",
    description:
      "Same reviewed Squad: does a learned Habit remove the recurring rework in the second pass?",
  },
];
