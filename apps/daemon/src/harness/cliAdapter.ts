import { spawn } from "node:child_process";
import type {
  HarnessAdapter,
  HarnessDescriptor,
  HarnessRunRequest,
  HarnessStreamEvent,
} from "@kuro/core";
import { JsonlLineBuffer, parseHarnessLine } from "./events.ts";
import { cliInvocationFor } from "./specs.ts";

export interface CliHarnessAdapterOptions {
  spawn?: typeof spawn;
  env?: NodeJS.ProcessEnv;
}

const ABORT_ESCALATION_MS = 3_000;
/** Grace period for a CLI to exit on its own after a terminal JSONL event. */
const TERMINAL_EXIT_GRACE_MS = 200;
/**
 * Window for the child's stdio pipes to drain after it exited. A descendant that
 * inherits stderr keeps Node's `close` pending, so the pipes are released once
 * this window expires instead of hanging the Worker Run.
 */
const STDIO_DRAIN_MS = 100;
/**
 * Window between the CLI's `exit` and the forced release of its stdio pipes. A
 * descendant that inherits stdout keeps `for await (child.stdout)` pending, so
 * the read loop would otherwise wait for a process that may never end.
 */
const POST_EXIT_DRAIN_MS = 100;

interface ChildOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/**
 * Single-turn non-interactive execution for an installed coding CLI.
 *
 * Ticket #2 pins every Harness to a read-only mode so a real Solo Mission can
 * never silently modify the target business repository. Isolated worktrees and
 * interactive approval gates arrive in later tickets; resume, interjection, and
 * MCP tools are therefore not attempted here.
 */
export class CliHarnessAdapter implements HarnessAdapter {
  readonly descriptor: HarnessDescriptor;
  private readonly spawnImpl: typeof spawn;
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    descriptor: HarnessDescriptor,
    options: CliHarnessAdapterOptions = {},
  ) {
    this.descriptor = descriptor;
    this.spawnImpl = options.spawn ?? spawn;
    this.env = options.env ?? process.env;
  }

  async *run(
    request: HarnessRunRequest,
    signal?: AbortSignal,
  ): AsyncIterable<HarnessStreamEvent> {
    if (signal?.aborted) {
      yield {
        type: "failed",
        reason: `Harness ${this.descriptor.id} run aborted`,
      };
      return;
    }

    const invocation = cliInvocationFor(
      this.descriptor.id,
      {
        objective: request.objective,
        agentRole: request.agentRole,
        agentInstructions: request.agentInstructions,
      },
      this.env,
    );
    const executable = this.descriptor.binaryPath ?? this.descriptor.command;
    const child = this.spawnImpl(executable, invocation.args, {
      cwd: request.projectPath,
      env: { ...this.env, ...invocation.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-8000);
    });

    /**
     * Releases the child's stdout/stderr pipes. A descendant that inherited them
     * can keep Node's `close` pending indefinitely, so they are dropped once the
     * drain window expires instead of blocking the Worker Run.
     */
    const releasePipes = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    let spawnError: Error | null = null;
    // `exit` is the authoritative outcome of the CLI process itself. A descendant
    // that inherits stderr delays `close` (and the pipe drain) long after the CLI
    // exited, so `close` alone must never decide a run's outcome.
    let exitOutcome: ChildOutcome | null = null;
    let closeOutcome: ChildOutcome | null = null;

    let resolveExit!: (outcome: ChildOutcome) => void;
    const exited = new Promise<ChildOutcome>((resolve) => {
      resolveExit = resolve;
    });
    let resolveClosed!: (outcome: ChildOutcome) => void;
    const closed = new Promise<ChildOutcome>((resolve) => {
      resolveClosed = resolve;
    });

    const settleExit = (outcome: ChildOutcome): void => {
      if (exitOutcome !== null) return;
      exitOutcome = outcome;
      resolveExit(outcome);
    };
    const settleClose = (outcome: ChildOutcome): void => {
      if (closeOutcome !== null) return;
      closeOutcome = outcome;
      resolveClosed(outcome);
    };

    child.once("error", (error) => {
      spawnError = error;
      stderr = `${stderr}${error.message}`.slice(-8000);
      // A failed spawn has no process, so it is both the exit and the close.
      const outcome: ChildOutcome = { code: null, signal: null };
      settleExit(outcome);
      settleClose(outcome);
    });
    let postExitDrain: NodeJS.Timeout | null = null;
    const clearPostExitDrain = (): void => {
      if (postExitDrain === null) return;
      clearTimeout(postExitDrain);
      postExitDrain = null;
    };
    /**
     * Drops the pipes shortly after the CLI process itself ended. Without this a
     * pipe-holding descendant keeps `for await (child.stdout)` pending forever
     * and a terminal-event-less run could never report its exit status.
     */
    const schedulePostExitDrain = (): void => {
      if (closeOutcome !== null || postExitDrain !== null) return;
      postExitDrain = setTimeout(() => {
        postExitDrain = null;
        if (closeOutcome === null) releasePipes();
      }, POST_EXIT_DRAIN_MS);
      postExitDrain.unref?.();
    };

    child.once("exit", (code, exitSignal) => {
      settleExit({ code, signal: exitSignal });
      schedulePostExitDrain();
    });
    child.once("close", (code, closeSignal) => {
      settleClose({ code, signal: closeSignal });
      clearPostExitDrain();
    });

    let aborted = false;
    let escalation: NodeJS.Timeout | null = null;
    const kill = (sig: NodeJS.Signals): void => {
      try {
        child.kill(sig);
      } catch {
        // The process may already have exited.
      }
    };
    const terminate = (): void => {
      kill("SIGTERM");
      escalation ??= setTimeout(() => kill("SIGKILL"), ABORT_ESCALATION_MS);
      escalation.unref?.();
    };

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    // The signal may have aborted between the guard above and the listener
    // registration; `abort` would never fire in that case.
    if (signal?.aborted) onAbort();

    /** Resolves `promise`, or `null` once `graceMs` elapses. */
    const withinGrace = async <T>(
      promise: Promise<T>,
      graceMs: number,
    ): Promise<T | null> => {
      let timer: NodeJS.Timeout | null = null;
      const timedOut = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), graceMs);
      });
      try {
        return await Promise.race([promise, timedOut]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    /** Lets the pipes drain, dropping them if a descendant still holds them. */
    const drainPipes = async (): Promise<void> => {
      if (closeOutcome !== null) return;
      if ((await withinGrace(closed, STDIO_DRAIN_MS)) === null) releasePipes();
    };

    const harnessId = this.descriptor.id;
    const lineBuffer = new JsonlLineBuffer();
    let lastOutput = "";

    /**
     * Converts an exit status into a terminal `failed` event, or `null` when the
     * exit itself evidences a healthy run. Shared by the terminal-event and
     * no-terminal-event paths so both report an exit identically.
     */
    const exitFailure = (
      outcome: ChildOutcome,
      stderrText: string,
    ): HarnessStreamEvent | null => {
      if (outcome.signal !== null) {
        return {
          type: "failed",
          reason: `Harness ${harnessId} terminated by ${outcome.signal}`,
        };
      }
      if (outcome.code !== 0) {
        return {
          type: "failed",
          reason:
            stderrText.trim() ||
            `Harness ${harnessId} exited with code ${outcome.code ?? "unknown"}`,
        };
      }
      return null;
    };

    // Terminal events are captured here instead of yielded so the caller never
    // observes `completed`/`failed` while the CLI might still be running.
    const consume = function* (
      lines: string[],
    ): Generator<HarnessStreamEvent, HarnessStreamEvent | null> {
      for (const line of lines) {
        for (const event of parseHarnessLine(harnessId, line)) {
          if (event.type === "output") lastOutput = event.text;
          if (event.type === "completed" || event.type === "failed") {
            return event;
          }
          yield event;
        }
      }
      return null;
    };

    let terminal: HarnessStreamEvent | null = null;
    // True once our own post-terminal cleanup killed the CLI. Its exit status is
    // then meaningless as evidence about the run's outcome.
    let terminatedAfterTerminal = false;

    try {
      if (child.stdout) {
        try {
          for await (const chunk of child.stdout) {
            terminal = yield* consume(lineBuffer.push(chunk));
            if (terminal || signal?.aborted) break;
          }
        } catch (error) {
          // Abort and the post-exit pipe release destroy stdout on purpose; only
          // genuine read failures escape to the caller.
          const releasedDeliberately =
            aborted ||
            signal?.aborted ||
            exitOutcome !== null ||
            closeOutcome !== null;
          if (!releasedDeliberately) throw error;
        }
      }

      if (terminal === null && !signal?.aborted) {
        terminal = yield* consume(lineBuffer.flush());
      }

      if (terminal !== null) {
        // Wait for the CLI process itself to end, never for `close`: a descendant
        // holding stderr open can delay `close` long after a voluntary exit.
        const voluntaryExit = await withinGrace(exited, TERMINAL_EXIT_GRACE_MS);
        if (voluntaryExit === null) {
          // The CLI is still running after announcing its terminal event, so it
          // is killed here and its own exit status stops being evidence about the
          // run's outcome. The consumer must never observe a terminal event whose
          // child process is still alive.
          terminatedAfterTerminal = true;
          terminate();
          await exited;
        } else {
          await drainPipes();
        }

        const terminalEvent = terminal;
        if (terminalEvent.type === "completed" && !terminatedAfterTerminal) {
          // A CLI that announces `completed` and then exits on its own with a
          // failure status is reporting a broken run (e.g. a crash during
          // cleanup), so its voluntary exit status wins over the event.
          const failure = exitFailure(
            voluntaryExit ?? exitOutcome ?? { code: null, signal: null },
            stderr,
          );
          if (failure) {
            yield failure;
            return;
          }
        }
        yield terminalEvent;
        return;
      }

      // No terminal event: `exit` still decides the outcome, so a CLI that
      // spawned a pipe-holding descendant cannot hang the run either.
      if (exitOutcome === null) await exited;
      await drainPipes();
      const { code, signal: exitSignal } = exitOutcome ?? {
        code: null,
        signal: null,
      };

      if (aborted || signal?.aborted) {
        yield {
          type: "failed",
          reason: `Harness ${this.descriptor.id} run aborted`,
        };
        return;
      }
      if (spawnError) {
        yield {
          type: "failed",
          reason:
            stderr.trim() ||
            `Harness ${this.descriptor.id} could not start: ${(spawnError as Error).message}`,
        };
        return;
      }
      const failure = exitFailure({ code, signal: exitSignal }, stderr);
      if (failure) {
        yield failure;
        return;
      }
      yield {
        type: "completed",
        summary: lastOutput.trim() || stderr.trim() || undefined,
      };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // A consumer that breaks early (or aborts) must never leave an orphan
      // child process behind, so termination is awaited here too.
      if (exitOutcome === null) {
        terminate();
        await exited;
      }
      releasePipes();
      if (escalation) clearTimeout(escalation);
      clearPostExitDrain();
    }
  }
}
