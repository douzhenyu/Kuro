import { mkdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Daemon-side process supervision (ADR-0002, ADR-0014).
 *
 * The Desktop shell owns the Daemon's lifetime, but a shell can be killed
 * before it gets a chance to tear its child down (crash, force quit, `kill -9`).
 * Defense in depth therefore lives in the Daemon itself and is strictly
 * OPT-IN, so a standalone headless Daemon (`pnpm dev:daemon`, `node
 * apps/daemon/src/main.ts`, or a supervisor that opens `/dev/null` as stdin)
 * behaves exactly as before:
 *
 * - `--exit-on-stdin-eof` / `KURO_EXIT_ON_STDIN_EOF=1`: the parent holds our
 *   stdin open; EOF means the parent's pipe closed, so nobody can ever ask us
 *   to stop. The Daemon then runs its normal `daemon.stop()` teardown, which
 *   aborts and reaps every Harness process group.
 * - `--parent-pid <pid>` / `KURO_PARENT_PID=...`: additionally poll the parent
 *   PID and shut down when it disappears, covering a parent that closes the
 *   inherited stdin by accident.
 * - `--ready-file <path>` / `KURO_READY_FILE=...`: publish a JSON handshake
 *   once the HTTP listener is bound, so the shell never guesses a port or reads
 *   a log line.
 *
 * The handshake deliberately carries the control-token FILE PATH, never the
 * token itself: the token stays in a `0600` file that only a trusted local
 * client reads (ADR-0012), and it never enters a child Harness environment.
 */

export class SupervisionArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SupervisionArgumentError";
  }
}

export const DEFAULT_PARENT_POLL_MS = 1_000;
const MIN_PARENT_POLL_MS = 50;
const MAX_PARENT_POLL_MS = 60_000;

export interface SupervisionOptions {
  /** Shut down when stdin reaches EOF (the parent that owned the pipe died). */
  exitOnStdinEof: boolean;
  /** Shut down when this PID is gone; `null` disables the probe. */
  parentPid: number | null;
  /** Probe interval for `parentPid`. */
  parentPollMs: number;
  /** Where to publish the ready handshake; `null` disables it. */
  readyFile: string | null;
}

/** The JSON handshake a shell reads to connect to its Daemon. */
export interface DaemonReadyHandshake {
  /** Bumped only when the handshake shape changes incompatibly. */
  version: 1;
  pid: number;
  url: string;
  host: string;
  port: number;
  stateDbPath: string;
  /**
   * Where the trusted local client reads the human control token (0600), or
   * `null` when a supervising shell minted the token and owns it in memory.
   */
  controlTokenPath: string | null;
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

function envFlag(value: string | undefined): boolean {
  return value !== undefined && TRUE_VALUES.has(value.trim().toLowerCase());
}

function positiveInt(value: string, label: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new SupervisionArgumentError(`Invalid ${label}: ${value}`);
  }
  const parsed = Number.parseInt(value.trim(), 10);
  if (parsed <= 0) {
    throw new SupervisionArgumentError(`Invalid ${label}: ${value}`);
  }
  return parsed;
}

function boundedPollMs(value: string): number {
  const parsed = positiveInt(value, "parent poll interval");
  if (parsed < MIN_PARENT_POLL_MS || parsed > MAX_PARENT_POLL_MS) {
    throw new SupervisionArgumentError(
      `Parent poll interval must be between ${MIN_PARENT_POLL_MS} and ${MAX_PARENT_POLL_MS}ms: ${value}`,
    );
  }
  return parsed;
}

/**
 * Resolves the opt-in supervision configuration from argv and the environment.
 * The environment is read first and argv wins, so a shell can set a baseline
 * and one launch can override it. Nothing here has a side effect.
 */
export function parseSupervisionOptions(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): SupervisionOptions {
  const options: SupervisionOptions = {
    exitOnStdinEof: envFlag(env.KURO_EXIT_ON_STDIN_EOF),
    parentPid: null,
    parentPollMs: DEFAULT_PARENT_POLL_MS,
    // Normalized to an absolute path at parse time, so every later comparison
    // (and the shell's expectation) sees the same file.
    readyFile: env.KURO_READY_FILE?.trim()
      ? path.resolve(env.KURO_READY_FILE.trim())
      : null,
  };
  if (env.KURO_PARENT_PID?.trim()) {
    options.parentPid = positiveInt(env.KURO_PARENT_PID, "KURO_PARENT_PID");
  }
  if (env.KURO_PARENT_POLL_MS?.trim()) {
    options.parentPollMs = boundedPollMs(env.KURO_PARENT_POLL_MS);
  }

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    // A value is required for every option that takes one. A missing value is
    // an operator mistake that must fail loudly instead of silently disabling
    // supervision the shell is relying on.
    const value = (flag: string): string => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new SupervisionArgumentError(`${flag} requires a value`);
      }
      index += 1;
      return next;
    };
    switch (argument) {
      case "--exit-on-stdin-eof":
        options.exitOnStdinEof = true;
        break;
      case "--ready-file":
        options.readyFile = path.resolve(value(argument));
        break;
      case "--parent-pid":
        options.parentPid = positiveInt(value(argument), "--parent-pid");
        break;
      case "--parent-poll-ms":
        options.parentPollMs = boundedPollMs(value(argument));
        break;
      default:
        // An unrecognized flag is refused: a silently ignored `--exit-on-stdin-
        // eof` typo would leave the orphan protection the caller asked for off.
        throw new SupervisionArgumentError(
          `Unknown Daemon option: ${argument}`,
        );
    }
  }

  if (options.parentPid !== null) {
    // Watching ourselves is a guaranteed immediate shutdown.
    if (options.parentPid === process.pid) {
      throw new SupervisionArgumentError(
        "--parent-pid must not be the Daemon's own pid",
      );
    }
  }
  return options;
}

export interface ParentWatchdogOptions {
  /** Receives the human-readable reason the parent vanished. */
  onParentGone: (reason: string) => void;
  /** Injected for deterministic tests; defaults to the real stdin. */
  stdin?: NodeJS.ReadStream;
  /** Injected for deterministic tests; defaults to `setInterval`/`clearInterval`. */
  setIntervalImpl?: typeof setInterval;
  clearIntervalImpl?: typeof clearInterval;
}

export interface ParentWatchdog {
  /** True while the watchdog is armed. */
  readonly armed: boolean;
  /** Disarms every probe. Called once shutdown begins. */
  stop(): void;
}

/**
 * Arms the opt-in parent-liveness probes. Both signals are best-effort defence
 * in depth — the shell's own teardown is the primary path — but each one arms
 * the SAME graceful `daemon.stop()`, which is what reaps Harness process groups.
 */
export function installParentWatchdog(
  options: SupervisionOptions,
  watchdog: ParentWatchdogOptions,
): ParentWatchdog {
  const stdin = watchdog.stdin ?? process.stdin;
  const setIntervalImpl = watchdog.setIntervalImpl ?? setInterval;
  const clearIntervalImpl = watchdog.clearIntervalImpl ?? clearInterval;
  const disposers: (() => void)[] = [];
  let armed = false;
  let fired = false;

  const fire = (reason: string): void => {
    if (!armed || fired) return;
    fired = true;
    stop();
    watchdog.onParentGone(reason);
  };

  const onStdinEnd = (): void => {
    fire("stdin reached EOF (the supervising parent is gone)");
  };
  const onStdinClose = (): void => {
    fire("stdin closed (the supervising parent is gone)");
  };
  const onStdinError = (error: NodeJS.ErrnoException): void => {
    // EPIPE/EIO mean the pipe peer disappeared; anything else is a stdin
    // failure this process does not own, so only those end the Daemon.
    if (
      error.code === "EPIPE" ||
      error.code === "EIO" ||
      error.code === "ENXIO"
    ) {
      fire(`stdin failed (${error.code}): the supervising parent is gone`);
    }
  };

  let interval: ReturnType<typeof setInterval> | null = null;

  const stop = (): void => {
    armed = false;
    if (interval !== null) {
      clearIntervalImpl(interval);
      interval = null;
    }
    for (const dispose of disposers.splice(0)) dispose();
  };

  armed = true;

  if (options.exitOnStdinEof) {
    stdin.on("end", onStdinEnd);
    stdin.on("close", onStdinClose);
    stdin.on("error", onStdinError);
    disposers.push(() => {
      stdin.off("end", onStdinEnd);
      stdin.off("close", onStdinClose);
      stdin.off("error", onStdinError);
    });
    // A paused stdin never emits `end`, so flowing mode is what makes EOF
    // observable at all. `resume()` keeps the Daemon's event loop alive while
    // the parent is healthy, which is exactly the desired supervision.
    stdin.resume();
    disposers.push(() => stdin.pause());
  }

  if (options.parentPid !== null) {
    const parentPid = options.parentPid;
    interval = setIntervalImpl(() => {
      if (!processExists(parentPid)) {
        fire(
          `parent process ${parentPid} is gone (orphaned Daemon: shutting down)`,
        );
      }
    }, options.parentPollMs);
    // The probe must never be the reason the Daemon refuses to exit.
    interval.unref?.();
    const armedInterval = interval;
    disposers.push(() => {
      if (armedInterval !== null) clearIntervalImpl(armedInterval);
    });
  }

  return {
    get armed() {
      return armed;
    },
    stop,
  };
}

/**
 * Whether `pid` is still alive.
 *
 * Only `ESRCH` means the process is gone. `EPERM` means it exists but belongs to
 * another user (still alive). Any OTHER errno is unexpected and is treated
 * fail-safe as alive — with a single warning, because killing a Daemon whose
 * parent might still be there is worse than a late shutdown — instead of
 * silently declaring the parent dead on an unrelated probe failure.
 */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code !== "EPERM") {
      console.warn(
        `Kuro Daemon: parent-liveness probe for pid ${pid} failed with ${code ?? "an unknown error"}; assuming it is alive`,
      );
    }
    return true;
  }
}

/**
 * Publishes the ready handshake atomically (write a sibling temp file, then
 * rename), so a shell that polls the path can never read a half-written JSON
 * document. The file is `0600`: it names trusted local paths, not a secret.
 */
export async function publishReadyHandshake(
  readyFile: string,
  handshake: DaemonReadyHandshake,
): Promise<void> {
  await mkdir(path.dirname(readyFile), { recursive: true, mode: 0o700 });
  const temporary = `${readyFile}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(handshake, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(temporary, readyFile);
}

/**
 * Removes a published handshake. `force: true` ignores ONLY a missing file;
 * any other failure (permissions, a directory in the way) is a real error the
 * caller must see, so it is not swallowed here.
 *
 * When the handshake lives in the shell's private per-launch directory
 * (`kuro-shell-*`), an empty directory is removed too: a shell killed outright
 * cannot clean its own workspace, and leaving one tiny directory per crash is
 * needless. `rmdir` only ever removes an EMPTY directory, so anything else the
 * shell may still own is left alone.
 */
export async function removeReadyHandshake(readyFile: string): Promise<void> {
  await rm(readyFile, { force: true });
  const directory = path.dirname(readyFile);
  if (path.basename(directory).startsWith("kuro-shell-")) {
    await rmdir(directory).catch(() => {
      // Not empty (or already gone): the shell owns the rest of its directory.
    });
  }
}
