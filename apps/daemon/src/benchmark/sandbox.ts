import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * A sandboxed execution boundary for benchmark verification (ADR-0012, ADR-0014).
 *
 * Benchmark Task verification must EXECUTE model-written code: a text check
 * cannot tell a working implementation from a plausible-looking one. Running that
 * code inside the benchmark process would be a real privilege escalation — the
 * Benchmark holds the Daemon's control token and the user's environment, and
 * nothing in a delivered module should ever be able to touch either.
 *
 * Every verification therefore runs in a separate `node` process with:
 *
 * - a minimal environment (no `KURO_*`, no provider API keys, no tokens);
 * - Node's built-in permission model, with read access to the throwaway
 *   verification directory and nothing else — so the delivered code cannot read
 *   host files, and (because no write/child/worker permissions are granted)
 *   cannot write, spawn processes, or open a worker thread;
 * - a hard wall-clock timeout, escalated to a process-group SIGKILL.
 *
 * Note on `--allow-fs-read`: Node canonicalizes the entry path's ancestors, so the
 * allowed path must be the REAL path of the verification directory. Passing the
 * uncanonicalized `mkdtemp` path makes Node demand read access to `/var`.
 */

/** The only environment a verification child gets. */
export function sandboxEnv(): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    NODE_NO_WARNINGS: "1",
  };
}

export interface SandboxFile {
  /** POSIX path relative to the verification root, e.g. `src/math.ts`. */
  path: string;
  content: string;
}

export interface SandboxRunOptions {
  /** Files to materialize inside the isolated verification directory. */
  files: readonly SandboxFile[];
  /** ESM source the child runs with `node -e` (may use top-level `await`). */
  script: string;
  timeoutMs?: number;
}

export interface SandboxResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** True when the child was killed for exceeding the timeout. */
  timedOut: boolean;
}

export const DEFAULT_SANDBOX_TIMEOUT_MS = 20_000;
const OUTPUT_LIMIT = 16_000;

/**
 * Materializes `files` in a fresh temporary directory and runs `script` there in
 * an isolated, permission-restricted child process.
 */
export async function runInSandbox(
  options: SandboxRunOptions,
): Promise<SandboxResult> {
  const created = await mkdtemp(path.join(tmpdir(), "kuro-verify-"));
  // `--allow-fs-read` must name the canonical path (see the module comment).
  const root = await realpath(created);
  try {
    for (const file of options.files) {
      const absolute = path.join(root, file.path);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, file.content, "utf8");
    }
    return await runNode({
      cwd: root,
      args: [
        // `--permission` with no write/child-process permission granted: the
        // delivered code may read only the verification directory.
        "--permission",
        `--allow-fs-read=${root}`,
        "--no-warnings",
        "--input-type=module",
        "-e",
        options.script,
      ],
      timeoutMs: options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
    });
  } finally {
    await rm(created, { recursive: true, force: true });
  }
}

function runNode(input: {
  cwd: string;
  args: readonly string[];
  timeoutMs: number;
}): Promise<SandboxResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...input.args], {
      cwd: input.cwd,
      env: sandboxEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      // Its own group, so the timeout can kill it AND anything it somehow
      // started, and nothing is left behind.
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child, "SIGKILL");
    }, input.timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < OUTPUT_LIMIT) stderr += chunk.toString();
    });

    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: stdout.slice(0, OUTPUT_LIMIT),
        stderr: stderr.slice(0, OUTPUT_LIMIT),
        timedOut,
      });
    };
    child.once("error", (error) => {
      stderr += error.message;
      finish(null, null);
    });
    child.once("close", finish);
  });
}

function killGroup(child: { pid?: number; kill: (signal: NodeJS.Signals) => boolean }, signal: NodeJS.Signals): void {
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group may already be gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

/** One machine-readable result line a sandboxed driver prints. */
export interface VerificationReport {
  ok: boolean;
  detail: string;
  /** Executed test cases, when the driver ran a delivered test file. */
  passed?: number;
  failed?: number;
}

export const REPORT_PREFIX = "KURO_VERIFY:";

/** Renders the driver's final line (as a statement the driver can print). */
export function formatReport(report: VerificationReport): string {
  return `console.log(${JSON.stringify(`${REPORT_PREFIX}${JSON.stringify(report)}`)});`;
}

/** Reads the LAST report line a driver printed, or `null`. */
export function parseReport(stdout: string): VerificationReport | null {
  const lines = stdout.split("\n").filter((line) => line.startsWith(REPORT_PREFIX));
  const last = lines.at(-1);
  if (last === undefined) return null;
  try {
    const parsed = JSON.parse(last.slice(REPORT_PREFIX.length)) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as { ok?: unknown }).ok === "boolean" &&
      typeof (parsed as { detail?: unknown }).detail === "string"
    ) {
      return parsed as VerificationReport;
    }
    return null;
  } catch {
    return null;
  }
}
