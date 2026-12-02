import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The controlled task suite and scenario matrix for the comparative Benchmark
 * (`docs/adr/0014`). It is deliberately small, deterministic, and offline: every
 * Task is a multi-step change to a real Git repository that can be verified by
 * evaluating the delivered code, so the same suite runs with
 * `FakeHarnessAdapter` in CI and with real Harnesses on a developer machine.
 *
 * Domain vocabulary follows `CONTEXT.md`: a Mission is one benchmark pass, a
 * Task is one step of it, a Worker Run is one attempt, and a ChangeSet is the
 * commit-bounded delivery that gets verified.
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
   * Behavioural acceptance of the delivered files. Verification never trusts a
   * Harness summary and never compares byte-for-byte against one blessed answer:
   * it imports the delivered module and calls it, so a real Harness's valid
   * alternative implementation still passes (and a broken one still fails).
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

/** True when the source carries at least one JSDoc block comment. */
function hasJsDoc(source: string): boolean {
  return /\/\*\*[\s\S]*?\*\//.test(source);
}

/**
 * Imports a delivered TypeScript module in an isolated temporary directory and
 * returns whatever it exports. Node's own type stripping runs it, so the check
 * executes the REAL delivered code instead of pattern-matching its text.
 */
async function evaluateDeliveredModule(
  source: string,
  fileName: string,
): Promise<{ exports: Record<string, unknown> } | { error: string }> {
  // `mkdtemp` appends its own random suffix, so no counter is needed.
  const directory = await mkdtemp(path.join(tmpdir(), "kuro-benchmark-eval-"));
  try {
    const file = path.join(directory, fileName);
    await writeFile(file, source, "utf8");
    const imported = (await import(`${pathToFileURL(file).href}`)) as Record<
      string,
      unknown
    >;
    return { exports: imported };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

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
      if (!hasJsDoc(source)) {
        return {
          passed: false,
          detail: "src/math.ts has no JSDoc comment on its exported function",
        };
      }
      // `.mts` is unambiguously an ES module, so Node's type stripping imports
      // the delivered TypeScript instead of treating it as CommonJS.
      const evaluated = await evaluateDeliveredModule(source, "math.mts");
      if ("error" in evaluated) {
        return {
          passed: false,
          detail: `src/math.ts does not load: ${evaluated.error}`,
        };
      }
      const sum = evaluated.exports.sum;
      if (typeof sum !== "function") {
        return { passed: false, detail: "src/math.ts does not export a sum function" };
      }
      for (const [a, b] of [
        [2, 3],
        [0, 0],
        [-4, 4],
      ] as const) {
        let actual: unknown;
        try {
          actual = (sum as (x: number, y: number) => unknown)(a, b);
        } catch (error) {
          return {
            passed: false,
            detail: `sum(${a}, ${b}) threw: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        if (actual !== a + b) {
          return {
            passed: false,
            detail: `sum(${a}, ${b}) returned ${String(actual)} instead of ${a + b}`,
          };
        }
      }
      return {
        passed: true,
        detail: "src/math.ts exports a documented sum that returns the correct total",
      };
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
      const source = files.get("src/index.ts");
      if (source === undefined) {
        return { passed: false, detail: "src/index.ts was not delivered" };
      }
      if (!hasJsDoc(source)) {
        return {
          passed: false,
          detail: "src/index.ts has no JSDoc comment on its public surface",
        };
      }
      if (!/\bexport\b[\s\S]*\bsum\b/.test(source)) {
        return {
          passed: false,
          detail: "src/index.ts does not re-export sum",
        };
      }
      return {
        passed: true,
        detail: "src/index.ts documents and re-exports the sum surface",
      };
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
      const source = files.get("test/math.test.ts");
      if (source === undefined) {
        return { passed: false, detail: "test/math.test.ts was not delivered" };
      }
      if (!/\b(?:test|it)\s*\(/.test(source)) {
        return {
          passed: false,
          detail: "test/math.test.ts declares no test case",
        };
      }
      if (!/\bsum\s*\(/.test(source)) {
        return {
          passed: false,
          detail: "test/math.test.ts never exercises sum",
        };
      }
      return {
        passed: true,
        detail: "test/math.test.ts exercises sum with a node:test case",
      };
    },
  },
];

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

export type BenchmarkAxis = "solo-vs-squad" | "reviewer" | "evolution";

export interface BenchmarkScenario {
  id: string;
  label: string;
  /** The comparison this scenario sits on one side of. */
  axis: BenchmarkAxis;
  description: string;
  /** True runs the Project in Solo mode (a Squad with zero members). */
  solo: boolean;
  /** True audits every delivery with a read-only Reviewer. */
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
      "A Leader delegating every Task to the Coder in an isolated worktree, with post-Mission Evolution disabled and no Reviewer.",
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
      "The same Squad plus a read-only Reviewer whose rejection starts a bounded rework Worker Run, with post-Mission Evolution disabled.",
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
