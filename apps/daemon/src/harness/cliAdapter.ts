import { spawn } from "node:child_process";
import type {
  HarnessAdapter,
  HarnessDescriptor,
  HarnessRunRequest,
  HarnessStreamEvent,
} from "@kuro/core";
import { PERMISSION_PROMPT_TOOL_NAME } from "@kuro/core";
import { sanitizeGitEnv } from "../git.ts";
import { createProcessGroupController } from "../processGroup.ts";
import { JsonlLineBuffer, parseHarnessLine } from "./events.ts";
import { cliInvocationFor } from "./specs.ts";

export interface CliHarnessAdapterOptions {
  spawn?: typeof spawn;
  env?: NodeJS.ProcessEnv;
  /** Grace period between `SIGTERM` and repeated `SIGKILL` on cancellation. */
  abortEscalationMs?: number;
}

const DEFAULT_ABORT_ESCALATION_MS = 3_000;
/** Grace period for a CLI to exit on its own after a terminal JSONL event. */
const TERMINAL_EXIT_GRACE_MS = 200;
/**
 * Window for the child's stdout/stderr pipes to drain. A descendant that
 * inherits them keeps Node's `close` (and therefore `for await (child.stdout)`)
 * pending, so the pipes are released once this single deadline expires on every
 * path: after `exit`, after a terminal event, and when a run ends without one.
 */
const PIPE_RELEASE_DELAY_MS = 100;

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
  private readonly abortEscalationMs: number;

  constructor(
    descriptor: HarnessDescriptor,
    options: CliHarnessAdapterOptions = {},
  ) {
    this.descriptor = descriptor;
    this.spawnImpl = options.spawn ?? spawn;
    this.env = options.env ?? process.env;
    this.abortEscalationMs =
      options.abortEscalationMs ?? DEFAULT_ABORT_ESCALATION_MS;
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
        prompt: request.contextPrompt,
        nativeSessionId:
          request.continuity?.mode === "native_resume"
            ? request.continuity.nativeSessionId
            : null,
        sessionResume: this.descriptor.capabilities.sessionResume,
        permissionMode: request.permissionMode,
        model: request.model,
        args: request.args,
        worktreePreference: request.worktreePreference,
        mcpServers: request.mcpServers,
        ...(request.permissionGate?.promptServer
          ? {
              permissionPrompt: {
                server: request.permissionGate.promptServer,
                toolName:
                  request.permissionGate.promptToolName ??
                  PERMISSION_PROMPT_TOOL_NAME,
              },
            }
          : {}),
      },
      this.env,
    );
    const executable = this.descriptor.binaryPath ?? this.descriptor.command;
    // The CLI owns its own process group on POSIX so a tool it spawns cannot
    // outlive a cancelled Worker Run, and every inherited `GIT_*` locator is
    // stripped so the child can never resolve Git against an enclosing repo.
    const detached = process.platform !== "win32";
    const child = this.spawnImpl(executable, invocation.args, {
      cwd: request.projectPath,
      env: sanitizeGitEnv({ ...this.env, ...invocation.env }),
      // stdin stays piped only when a permission gate may answer a structured
      // mid-turn request; otherwise it stays closed so no CLI waits on it.
      stdio: [request.permissionGate ? "pipe" : "ignore", "pipe", "pipe"],
      detached,
    });
    // A CLI that exits while a decision is being written must not crash the run.
    child.stdin?.on("error", () => {
      // EPIPE after a denied run terminated the child is expected.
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
    let resolvePipesSettled!: () => void;
    const pipesSettled = new Promise<void>((resolve) => {
      resolvePipesSettled = resolve;
    });
    const releasePipes = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolvePipesSettled();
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

    const settleExit = (outcome: ChildOutcome): void => {
      if (exitOutcome !== null) return;
      exitOutcome = outcome;
      resolveExit(outcome);
    };
    const settleClose = (outcome: ChildOutcome): void => {
      if (closeOutcome !== null) return;
      closeOutcome = outcome;
    };

    child.once("error", (error) => {
      spawnError = error;
      stderr = `${stderr}${error.message}`.slice(-8000);
      // A failed spawn has no process, so it is both the exit and the close.
      const outcome: ChildOutcome = { code: null, signal: null };
      settleExit(outcome);
      settleClose(outcome);
    });

    let pipeRelease: NodeJS.Timeout | null = null;
    const cancelPipeRelease = (): void => {
      if (pipeRelease === null) return;
      clearTimeout(pipeRelease);
      pipeRelease = null;
    };
    /**
     * The single pipe-release deadline. It arms once per run and resolves when
     * the child closes its pipes or the deadline force-releases them, so every
     * path that must not hang on an inherited pipe shares one schedule.
     */
    const releasePipesAfter = (): Promise<void> => {
      if (closeOutcome !== null) return Promise.resolve();
      pipeRelease ??= setTimeout(() => {
        pipeRelease = null;
        if (closeOutcome === null) releasePipes();
      }, PIPE_RELEASE_DELAY_MS);
      pipeRelease.unref?.();
      return pipesSettled;
    };

    child.once("exit", (code, exitSignal) => {
      settleExit({ code, signal: exitSignal });
      // `void`: the drain is awaited by whichever path still needs the pipes.
      void releasePipesAfter();
    });
    child.once("close", (code, closeSignal) => {
      settleClose({ code, signal: closeSignal });
      cancelPipeRelease();
      resolvePipesSettled();
    });

    let aborted = false;
    const group = createProcessGroupController(child, {
      detached,
      escalationMs: this.abortEscalationMs,
    });
    const terminate = (): void => group.terminate();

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

    const harnessId = this.descriptor.id;
    const isNativeResume = request.continuity?.mode === "native_resume";
    const lineBuffer = new JsonlLineBuffer();
    let lastOutput = "";
    let sawSessionStarted = false;
    let sawOutput = false;

    const markResumeFailure = (
      event: Extract<HarnessStreamEvent, { type: "failed" }>,
    ): Extract<HarnessStreamEvent, { type: "failed" }> => {
      // A native-resume invocation that fails before starting a session or
      // emitting any output could not resume its handle; flag it explicitly so
      // ContinuityRunner never has to guess by regex-matching stderr prose.
      if (isNativeResume && !sawSessionStarted && !sawOutput && !aborted) {
        return { ...event, resumeFailed: true };
      }
      return event;
    };

    /**
     * Converts an exit status into a terminal `failed` event, or `null` when the
     * exit itself evidences a healthy run. Shared by the terminal-event and
     * no-terminal-event paths so both report an exit identically.
     */
    const exitFailure = (
      outcome: ChildOutcome,
      stderrText: string,
    ): Extract<HarnessStreamEvent, { type: "failed" }> | null => {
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
    const consume = async function* (
      lines: string[],
    ): AsyncGenerator<HarnessStreamEvent, HarnessStreamEvent | null> {
      for (const line of lines) {
        for (const event of parseHarnessLine(harnessId, line)) {
          if (event.type === "permission_request") {
            const gate = request.permissionGate;
            if (!gate) {
              return {
                type: "failed",
                reason: `Harness ${harnessId} requested permission but no permission gate is configured`,
              };
            }
            // Pause stream processing until the Daemon's authoritative gate
            // answers. The CLI may have no other way to reach the user.
            const outcome = await gate.authorize(event.request);
            const decision = {
              type: "permission_decision",
              requestId: outcome.requestId,
              decision: outcome.decision,
              note: outcome.note,
            };
            child.stdin?.write(`${JSON.stringify(decision)}\n`);
            if (outcome.decision === "allow") {
              yield {
                type: "tool",
                tool: "permission",
                label: `allow ${event.request.kind}: ${event.request.action}`,
                status: "done",
              };
              continue;
            }
            // A denied action ends the run: the child is terminated even if it
            // ignored the decision line.
            aborted = true;
            terminate();
            return {
              type: "failed",
              reason:
                outcome.note ??
                `Permission denied for ${event.request.kind} ${event.request.action}`,
            };
          }
          if (event.type === "session_started") sawSessionStarted = true;
          if (event.type === "output") {
            sawOutput = true;
            lastOutput = event.text;
          }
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
          await releasePipesAfter();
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
            yield markResumeFailure(failure);
            return;
          }
        }
        yield terminalEvent.type === "failed"
          ? markResumeFailure(terminalEvent)
          : terminalEvent;
        return;
      }

      // No terminal event: `exit` still decides the outcome, so a CLI that
      // spawned a pipe-holding descendant cannot hang the run either.
      if (exitOutcome === null) await exited;
      await releasePipesAfter();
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
        yield markResumeFailure(failure);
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
      // Reap any surviving descendants in the detached group unconditionally —
      // whether the CLI was aborted or exited on its own with an error while
      // leaving child processes running.
      try {
        await group.reap();
      } finally {
        releasePipes();
        cancelPipeRelease();
      }
    }
  }
}
