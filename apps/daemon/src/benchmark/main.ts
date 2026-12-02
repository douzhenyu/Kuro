import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BENCHMARK_USAGE,
  BenchmarkCliError,
  parseBenchmarkArgs,
} from "./cli.ts";
import { renderBenchmarkReport, runBenchmark } from "./runner.ts";
import { BENCHMARK_SCENARIOS } from "./suite.ts";

/**
 * `pnpm benchmark` — the reproducible comparative Benchmark harness (Issue #11,
 * ADR-0014).
 *
 * It always writes BOTH a structured JSON report and a human-readable Markdown
 * report, and prints the Markdown one so CI logs are useful on their own.
 *
 *   pnpm benchmark                      # deterministic FakeHarnessAdapter mode
 *   pnpm benchmark -- --real            # optional real-CLI mode
 *   pnpm benchmark -- --out results \
 *                    --scenario squad-reviewed-evolution
 */

/**
 * Reports default to `<repo root>/benchmark-results`, so `pnpm benchmark` from
 * anywhere in the workspace writes one predictable, gitignored location.
 */
const DEFAULT_OUT_DIR = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "benchmark-results",
);

const rawArgs = process.argv.slice(2);
if (rawArgs.includes("--help")) {
  console.log(BENCHMARK_USAGE);
  process.exit(0);
}

const options = (() => {
  try {
    return parseBenchmarkArgs(rawArgs, process.cwd(), DEFAULT_OUT_DIR);
  } catch (error) {
    if (error instanceof BenchmarkCliError) {
      console.error(`Kuro Benchmark: ${error.message}\n`);
      console.error(BENCHMARK_USAGE);
      process.exit(2);
    }
    throw error;
  }
})();

const report = await runBenchmark({
  mode: options.mode,
  ...(options.scenarioIds.length > 0
    ? {
        scenarios: BENCHMARK_SCENARIOS.filter((scenario) =>
          options.scenarioIds.includes(scenario.id),
        ),
      }
    : {}),
  ...(options.missionTimeoutMs !== null
    ? { missionTimeoutMs: options.missionTimeoutMs }
    : {}),
  keepWorkspaces: options.keepWorkspaces,
  log: (message) => console.error(message),
});

const markdown = renderBenchmarkReport(report);
await mkdir(options.outDir, { recursive: true });
const jsonPath = path.join(options.outDir, "benchmark.json");
const reportPath = path.join(options.outDir, "benchmark.md");
await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
await writeFile(reportPath, markdown, "utf8");
process.stdout.write(markdown);
console.error(`\nBenchmark JSON: ${jsonPath}\nBenchmark report: ${reportPath}`);
