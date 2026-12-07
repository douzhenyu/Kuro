import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Supervises the independent Headless Daemon child process
 * (ADR-0002, ADR-0014, ADR-0016, `control-plane.md` §8.1).
 *
 * The shell never touches SQLite, Git, or a Harness: it only spawns
 * `apps/daemon` and waits for the Daemon's own JSON ready handshake
 * (`kernel/supervision.ts`). The shell MINTS the human control token and hands
 * it to the child through `KURO_CONTROL_TOKEN` with `KURO_EPHEMERAL_TOKEN=1`, so
 * the Daemon never writes a `control.token` file to disk in Electron mode. The
 * token lives in memory only — it is never logged, persisted, or placed in a
 * URL.
 */

/** What the renderer needs to talk to the supervised Daemon. */
export interface DaemonConnection {
  url: string;
  /** In-memory only. Never logged, never persisted, never put in a URL. */
  controlToken: string;
  pid: number;
  stateDbPath: string;
}

/** Liveness of the supervised Daemon, reported to the shell's UI. */
export interface DaemonStatus {
  running: boolean;
  pid: number | null;
  url: string | null;
  error: string | null;
}

/** The JSON handshake `apps/daemon/src/kernel/supervision.ts` publishes. */
interface ReadyHandshake {
  version: number;
  pid: number;
  url: string;
  stateDbPath: string;
  /** `null` when the token is ephemeral (the shell already owns it). */
  controlTokenPath: string | null;
}

export interface DaemonSupervisorOptions {
  /** Overrides the resolved Daemon entry (tests). */
  entry?: string;
  /** Overrides `process.execPath` (tests). */
  execPath?: string;
  /** Directory for the ready handshake file; defaults to a temp directory. */
  readyDir?: string;
  /** How long to wait for the handshake before giving up. */
  startupTimeoutMs?: number;
  /** How long SIGTERM gets before the child is SIGKILLed. */
  killGraceMs?: number;
  /** Extra environment; merged over `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Parent PID reported to the Daemon (`--parent-pid`). */
  parentPid?: number;
  /** Diagnostics sink; defaults to `console.error`. Never receives the token. */
  log?: (line: string) => void;
}

const HANDSHAKE_VERSION = 1;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_KILL_GRACE_MS = 3_000;
const HANDSHAKE_POLL_MS = 100;
const STDERR_TAIL_LINES = 20;

const currentDir = (): string =>
  path.dirname(fileURLToPath(import.meta.url));

/**
 * Rewrites a path inside `app.asar` to its `app.asar.unpacked` twin.
 *
 * `asarUnpack` (`electron-builder.yml`) keeps `dist-electron/daemon/**` OUTSIDE
 * the archive, and it mirrors that tree at `app.asar.unpacked/<same relative
 * path>`. Electron's own `fs` reads asar transparently, but the Daemon is
 * spawned as a plain Node child (`ELECTRON_RUN_AS_NODE=1`), and a child process
 * has no asar support: it would fail with ENOENT on the archive path. Rewriting
 * the one separator makes the staged Daemon executable in a packaged app.
 *
 * A path that is not inside `app.asar` is returned untouched, so dev runs and
 * unit tests see exactly what they passed in.
 */
export function unpackedAsarPath(candidate: string): string {
  const marker = `${path.sep}app.asar${path.sep}`;
  if (candidate.includes(marker)) {
    return candidate.split(marker).join(`${path.sep}app.asar.unpacked${path.sep}`);
  }
  // A Windows build may hand over forward slashes; both separators are legal.
  return candidate.replace(/[\\/]app\.asar[\\/]/g, (match) =>
    match.replace("app.asar", "app.asar.unpacked"),
  );
}

/**
 * Resolves the Daemon entry point.
 *
 * - A built/packaged shell ships `dist-electron/daemon/main.mjs` (staged by
 *   `scripts/stage-daemon.mjs`), and prefers its `app.asar.unpacked` twin when
 *   the app is packaged.
 * - A workspace dev run falls back to `apps/daemon/src/main.ts` so a developer
 *   can iterate on the Daemon without re-staging.
 */
export function resolveDaemonEntry(dir = currentDir()): string {
  const bundled = path.join(dir, "daemon", "main.mjs");
  const unpacked = unpackedAsarPath(bundled);
  if (unpacked !== bundled && existsSync(unpacked)) return unpacked;
  if (existsSync(bundled)) return bundled;
  const workspaceEntry = path.resolve(dir, "..", "..", "daemon", "src", "main.ts");
  if (existsSync(workspaceEntry)) return workspaceEntry;
  return bundled;
}

/** Literal loopback only: `localhost` can resolve off-machine. */
function isLiteralLoopbackHttpUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "[::1]";
}

function parseHandshake(text: string): ReadyHandshake | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== HANDSHAKE_VERSION) return null;
  const url = typeof record.url === "string" ? record.url.trim() : "";
  const stateDbPath =
    typeof record.stateDbPath === "string" ? record.stateDbPath.trim() : "";
  const controlTokenPath =
    record.controlTokenPath === null || record.controlTokenPath === undefined
      ? null
      : typeof record.controlTokenPath === "string"
        ? record.controlTokenPath.trim()
        : "";
  if (
    !isLiteralLoopbackHttpUrl(url) ||
    stateDbPath.length === 0 ||
    controlTokenPath === "" ||
    typeof record.pid !== "number" ||
    !Number.isInteger(record.pid)
  ) {
    return null;
  }
  return {
    version: HANDSHAKE_VERSION,
    pid: record.pid,
    url,
    stateDbPath,
    controlTokenPath,
  };
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export class DaemonSupervisor {
  private readonly options: DaemonSupervisorOptions;
  private readonly log: (line: string) => void;
  private child: ChildProcess | null = null;
  private connection: DaemonConnection | null = null;
  private readyDir: string | null = null;
  private error: string | null = null;
  private stderrTail: string[] = [];
  private starting: Promise<DaemonConnection> | null = null;

  constructor(options: DaemonSupervisorOptions = {}) {
    this.options = options;
    this.log = options.log ?? ((line) => console.error(line));
  }

  /** The connection details, or `null` when no Daemon is running. */
  getConnection(): DaemonConnection | null {
    return this.connection;
  }

  getStatus(): DaemonStatus {
    return {
      running: this.connection !== null && this.child !== null,
      pid: this.child?.pid ?? null,
      url: this.connection?.url ?? null,
      error: this.error,
    };
  }

  /**
   * Spawns and handshakes the Daemon. A failure is recorded in `getStatus()`
   * and rethrown, so the shell can open its window and explain the problem
   * instead of dying before first paint.
   */
  async start(): Promise<DaemonConnection> {
    if (this.connection !== null) return this.connection;
    if (this.starting !== null) return this.starting;
    this.starting = this.launch().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async launch(): Promise<DaemonConnection> {
    this.error = null;
    this.stderrTail = [];
    const entry = unpackedAsarPath(this.options.entry ?? resolveDaemonEntry());
    if (!existsSync(entry)) {
      const message = `Kuro Daemon entry not found: ${entry}`;
      this.error = `${message} (run \`pnpm stage:daemon\`)`;
      throw new Error(message);
    }

    const readyDir =
      this.options.readyDir ?? (await mkdtemp(path.join(tmpdir(), "kuro-desktop-")));
    this.readyDir = readyDir;
    const readyFile = path.join(readyDir, "daemon-ready.json");
    const execPath = this.options.execPath ?? process.execPath;
    const parentPid = this.options.parentPid ?? process.pid;
    // The shell owns the token: the Daemon must never write it beside state.db.
    const controlToken = randomBytes(32).toString("hex");

    try {
      const child = spawn(
        execPath,
        [
          entry,
          "--ready-file",
          readyFile,
          "--parent-pid",
          String(parentPid),
          "--exit-on-stdin-eof",
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...(this.options.env ?? process.env),
            // Run with the Electron binary as a plain Node process.
            ELECTRON_RUN_AS_NODE: "1",
            KURO_PORT: "0",
            KURO_CONTROL_TOKEN: controlToken,
            KURO_EPHEMERAL_TOKEN: "1",
          },
        },
      );
      this.child = child;
      this.attachDiagnostics(child);

      const handshake = await this.awaitHandshake(child, readyFile);
      const connection: DaemonConnection = {
        url: handshake.url,
        controlToken,
        pid: handshake.pid,
        stateDbPath: handshake.stateDbPath,
      };
      this.connection = connection;
      this.log(`Kuro Daemon ready on ${handshake.url} (pid ${handshake.pid})`);
      return connection;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const tail = this.stderrTail.slice(-5).join(" ");
      this.error = tail.length > 0 ? `${message} — ${tail}` : message;
      this.log(`Kuro Daemon failed to start: ${this.error}`);
      await this.stop();
      this.error = tail.length > 0 ? `${message} — ${tail}` : message;
      throw new Error(this.error);
    }
  }

  private attachDiagnostics(child: ChildProcess): void {
    const collect = (chunk: Buffer | string): void => {
      const text = chunk.toString();
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        this.stderrTail.push(trimmed);
        if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
      }
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("exit", (code, signal) => {
      if (this.connection !== null && this.child === child) {
        // An unexpected exit is recorded; teardown clears the connection.
        this.error ??= `the Daemon exited (code ${code ?? "null"}, signal ${signal ?? "none"})`;
      }
      if (this.child === child) this.child = null;
      this.connection = null;
    });
    child.on("error", (error: Error) => {
      this.error = error.message;
    });
  }

  private async awaitHandshake(
    child: ChildProcess,
    readyFile: string,
  ): Promise<ReadyHandshake> {
    const timeoutMs = this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `the Daemon exited before signalling readiness (code ${child.exitCode ?? "null"})`,
        );
      }
      try {
        const handshake = parseHandshake(await readFile(readyFile, "utf8"));
        if (handshake !== null) return handshake;
      } catch {
        // Not written yet (or partially written): keep polling.
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `the Daemon did not signal readiness within ${timeoutMs}ms`,
        );
      }
      await delay(HANDSHAKE_POLL_MS);
    }
  }

  /** Closes stdin, asks politely with SIGTERM, then escalates to SIGKILL. */
  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.connection = null;
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
      try {
        child.stdin?.end();
      } catch {
        // A pipe that is already closed needs no closing.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // The child may already be gone.
      }
      const grace = this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
      const forced = await Promise.race([
        exited.then(() => true),
        delay(grace).then(() => false),
      ]);
      if (!forced) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Best effort: the process is already gone.
        }
        await Promise.race([exited, delay(grace)]);
      }
    }
    await this.cleanupReadyDir();
  }

  private async cleanupReadyDir(): Promise<void> {
    const dir = this.readyDir;
    this.readyDir = null;
    if (dir === null) return;
    await rm(dir, { recursive: true, force: true }).catch(() => {
      // A leftover temp directory is not a shutdown failure.
    });
  }
}
