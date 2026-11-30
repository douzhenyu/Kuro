import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { HarnessDescriptor } from "@kuro/core";
import { HARNESS_SPECS, descriptorFor } from "./specs.ts";

const execFileAsync = promisify(execFile);

export interface HarnessDiscovery {
  discover(): Promise<HarnessDescriptor[]>;
}

export interface LocalHarnessDiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * Detects the locally installed Harnesses and reports their versions. Missing
 * binaries are reported as not installed rather than failing discovery.
 */
export class LocalHarnessDiscovery implements HarnessDiscovery {
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(options: LocalHarnessDiscoveryOptions = {}) {
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async discover(): Promise<HarnessDescriptor[]> {
    return Promise.all(HARNESS_SPECS.map((spec) => this.discoverOne(spec)));
  }

  private async discoverOne(
    spec: (typeof HARNESS_SPECS)[number],
  ): Promise<HarnessDescriptor> {
    const binaryPath = resolveBinaryPath(spec.command, this.env);
    let version: string | null = null;
    try {
      const { stdout, stderr } = await execFileAsync(
        spec.command,
        ["--version"],
        {
          timeout: this.timeoutMs,
          env: this.env,
          maxBuffer: 1024 * 1024,
        },
      );
      version = parseVersion(`${stdout}\n${stderr}`);
    } catch (error) {
      if (isMissingBinary(error)) {
        return descriptorFor(spec, {
          installed: false,
          version: null,
          binaryPath: null,
        });
      }
      version = parseVersion(readOutput(error));
    }

    return descriptorFor(spec, {
      installed: binaryPath !== null,
      version,
      binaryPath,
    });
  }
}

export function resolveBinaryPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (command.includes(path.sep)) {
    return existsSync(command) ? path.resolve(command) : null;
  }
  const searchPath = env.PATH ?? "";
  for (const directory of searchPath.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next PATH entry.
    }
  }
  return null;
}

/** Extracts the first semantic-ish version token from CLI `--version` output. */
export function parseVersion(output: string): string | null {
  const cleaned = output.replace(/\u001b\[[0-9;]*m/g, "");
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(cleaned);
  if (match?.[1]) return match[1];
  const short = /(\d+\.\d+)/.exec(cleaned);
  return short?.[1] ?? null;
}

function isMissingBinary(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "EACCES")
  );
}

function readOutput(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  const parts: string[] = [];
  if ("stdout" in error && typeof error.stdout === "string") {
    parts.push(error.stdout);
  }
  if ("stderr" in error && typeof error.stderr === "string") {
    parts.push(error.stderr);
  }
  return parts.join("\n");
}
