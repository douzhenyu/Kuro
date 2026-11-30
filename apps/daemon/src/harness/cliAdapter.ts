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
    const closed = new Promise<{ code: number | null; signal: string | null }>(
      (resolve) => {
        child.once("error", (error) => {
          spawnError = error;
          stderr = `${stderr}${error.message}`.slice(-8000);
          resolve({ code: null, signal: null });
        });
        child.once("close", (code, exitSignal) =>
          resolve({ code, signal: exitSignal }),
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

    const harnessId = this.descriptor.id;
    const lineBuffer = new JsonlLineBuffer();
    let terminalSeen = false;
    let lastOutput = "";

    const consume = function* (lines: string[]): Generator<HarnessStreamEvent> {
      for (const line of lines) {
        for (const event of parseHarnessLine(harnessId, line)) {
          if (event.type === "output") lastOutput = event.text;
          yield event;
          if (event.type === "completed" || event.type === "failed") {
            terminalSeen = true;
            return;
          }
        }
      }
    };

    try {
      if (child.stdout) {
        try {
          for await (const chunk of child.stdout) {
            yield* consume(lineBuffer.push(chunk));
            if (terminalSeen) {
              terminate();
              break;
            }
            if (signal?.aborted) break;
          }
        } catch (error) {
          // Abort destroys the pipe on purpose; only genuine read failures
          // escape to the caller.
          if (!aborted && !signal?.aborted) throw error;
        }
      }

      if (!terminalSeen && !signal?.aborted) {
        yield* consume(lineBuffer.flush());
        if (terminalSeen) terminate();
      }

      const { code, signal: exitSignal } = await closed;
      if (terminalSeen) return;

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
      if (escalation) clearTimeout(escalation);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
