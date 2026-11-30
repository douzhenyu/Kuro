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

    let spawnError: Error | null = null;
    let exitInfo: { code: number | null; signal: string | null } | null = null;
    const closed = new Promise<{ code: number | null; signal: string | null }>(
      (resolve) => {
        const settle = (info: {
          code: number | null;
          signal: string | null;
        }): void => {
          exitInfo = info;
          resolve(info);
        };
        child.once("error", (error) => {
          spawnError = error;
          stderr = `${stderr}${error.message}`.slice(-8000);
          settle({ code: null, signal: null });
        });
        child.once("close", (code, exitSignal) =>
          settle({ code, signal: exitSignal }),
        );
      },
    );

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

    const waitForExit = async (graceMs: number): Promise<boolean> => {
      if (exitInfo !== null) return true;
      let timer: NodeJS.Timeout | null = null;
      const timedOut = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs);
      });
      try {
        return await Promise.race([closed.then(() => true as const), timedOut]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const harnessId = this.descriptor.id;
    const lineBuffer = new JsonlLineBuffer();
    let lastOutput = "";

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
          // Abort destroys the pipe on purpose; only genuine read failures
          // escape to the caller.
          if (!aborted && !signal?.aborted) throw error;
        }
      }

      if (terminal === null && !signal?.aborted) {
        terminal = yield* consume(lineBuffer.flush());
      }

      if (terminal !== null) {
        // Give the CLI a brief graceful window to exit on its own, then force
        // termination and wait for a real `close` before yielding the terminal
        // event. The consumer must never see a finished Mission whose child
        // process is still alive.
        if (!(await waitForExit(TERMINAL_EXIT_GRACE_MS))) {
          terminatedAfterTerminal = true;
          terminate();
          await closed;
        }

        const terminalEvent = terminal;
        if (terminalEvent.type === "completed" && !terminatedAfterTerminal) {
          // A CLI that announces `completed` and then exits on its own with a
          // failure status is reporting a broken run (e.g. a crash during
          // cleanup), so its voluntary exit status wins over the event.
          const { code, signal: exitSignal } = exitInfo ?? {
            code: null,
            signal: null,
          };
          if (exitSignal !== null) {
            yield {
              type: "failed",
              reason: `Harness ${this.descriptor.id} terminated by ${exitSignal}`,
            };
            return;
          }
          if (code !== 0) {
            yield {
              type: "failed",
              reason:
                stderr.trim() ||
                `Harness ${this.descriptor.id} exited with code ${code ?? "unknown"}`,
            };
            return;
          }
        }
        yield terminalEvent;
        return;
      }

      const { code, signal: exitSignal } = await closed;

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
      if (exitSignal) {
        yield {
          type: "failed",
          reason: `Harness ${this.descriptor.id} terminated by ${exitSignal}`,
        };
        return;
      }
      if (code !== 0) {
        yield {
          type: "failed",
          reason:
            stderr.trim() ||
            `Harness ${this.descriptor.id} exited with code ${code ?? "unknown"}`,
        };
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
      if (exitInfo === null) {
        terminate();
        await closed;
      }
      if (escalation) clearTimeout(escalation);
    }
  }
}
