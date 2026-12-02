import path from "node:path";
import { BENCHMARK_SCENARIOS } from "./suite.ts";
import type { BenchmarkMode } from "./runner.ts";

/** Parsed options for the `pnpm benchmark` entry point. */
export interface BenchmarkCliOptions {
  mode: BenchmarkMode;
  outDir: string;
  keepWorkspaces: boolean;
  scenarioIds: string[];
  missionTimeoutMs: number | null;
}

export class BenchmarkCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BenchmarkCliError";
  }
}

export const BENCHMARK_USAGE = [
  "Kuro comparative Benchmark",
  "",
  "  --real                  run against real installed Harnesses",
  "  --fake                  deterministic FakeHarnessAdapter mode (default)",
  "  --out <dir>             output directory (default ./benchmark-results)",
  "  --scenario <id>         run only the named scenario (repeatable)",
  "  --keep-workspaces       keep the throwaway repositories for inspection",
  "  --mission-timeout-ms    per-Mission bound (default: 120s fake / 900s real)",
  "",
  `Known scenarios: ${BENCHMARK_SCENARIOS.map((scenario) => scenario.id).join(", ")}`,
].join("\n");

/**
 * Parses the Benchmark CLI. Kept separate from the entry point so the optional
 * real-CLI mode is testable without spawning a real Harness.
 */
export function parseBenchmarkArgs(
  argv: readonly string[],
  cwd: string = process.cwd(),
  defaultOutDir: string = path.resolve(cwd, "benchmark-results"),
): BenchmarkCliOptions {
  const options: BenchmarkCliOptions = {
    mode: "fake",
    outDir: defaultOutDir,
    keepWorkspaces: false,
    scenarioIds: [],
    missionTimeoutMs: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    // `pnpm benchmark -- --out x` forwards the `--` separator itself. It is a
    // package-manager convention, not an option, so it is skipped wherever it
    // appears instead of failing as an unknown flag.
    if (argument === "--") continue;
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) {
        throw new BenchmarkCliError(`${argument} requires a value`);
      }
      index += 1;
      return next;
    };
    switch (argument) {
      case "--real":
        options.mode = "real";
        break;
      case "--fake":
        options.mode = "fake";
        break;
      case "--out":
        options.outDir = path.resolve(cwd, value());
        break;
      case "--keep-workspaces":
        options.keepWorkspaces = true;
        break;
      case "--scenario":
        options.scenarioIds.push(value());
        break;
      case "--mission-timeout-ms": {
        const parsed = Number.parseInt(value(), 10);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new BenchmarkCliError(
            "--mission-timeout-ms must be a positive integer",
          );
        }
        options.missionTimeoutMs = parsed;
        break;
      }
      default:
        throw new BenchmarkCliError(`Unknown benchmark option: ${argument}`);
    }
  }
  const known = new Set(BENCHMARK_SCENARIOS.map((scenario) => scenario.id));
  for (const id of options.scenarioIds) {
    if (!known.has(id)) {
      throw new BenchmarkCliError(
        `Unknown scenario ${id}; choose one of ${[...known].join(", ")}`,
      );
    }
  }
  return options;
}
