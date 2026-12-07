import type {
  HarnessAdapter,
  HarnessRunRequest,
  HarnessStreamEvent,
} from "@kuro/core";

/** Placeholder stored when a Harness settles without emitting assistant text. */
export const EMPTY_HARNESS_OUTPUT = "(the Harness produced no output)";

/** One tool call a run reported, kept for the Timeline's `tool_call` items. */
export interface HarnessToolActivity {
  tool: string;
  label: string;
  status: "running" | "done";
}

export interface HarnessStreamOutcome {
  output: string;
  summary: string | undefined;
  sessionId: string | null;
  failure: string | null;
  /** True when the adapter reported that native session resume itself failed. */
  resumeFailed: boolean;
  /** Every tool call the run reported, in arrival order. */
  tools: HarnessToolActivity[];
  inputTokens: number;
  outputTokens: number;
}

export interface ConsumeHarnessStreamOptions {
  adapter: HarnessAdapter;
  request: HarnessRunRequest;
  signal?: AbortSignal;
  /**
   * Called for EVERY structured event the moment it arrives, before the outcome
   * is known. The runtime uses it to stream text deltas and tool cards into the
   * Thread's timeline without waiting for the turn to end.
   */
  onEvent?: (event: HarnessStreamEvent) => void;
  /** Optional hook invoked immediately when a `completed` event arrives. */
  onCompleted?: (summary: string | undefined) => void;
}

/**
 * Shared reducer over a `HarnessAdapter.run()` stream.
 *
 * It is deliberately the ONLY place that interprets adapter events, so a Thread
 * Turn and a `delegate` Subtask aggregate identically. It never throws on a
 * Harness failure event: callers decide whether to fail the Thread or fall back
 * from a broken native resume. Everything a caller needs to persist is returned
 * as data, never written as a side effect.
 */
export async function consumeHarnessStream(
  options: ConsumeHarnessStreamOptions,
): Promise<HarnessStreamOutcome> {
  const { adapter, request, signal, onEvent, onCompleted } = options;
  let output = "";
  let summary: string | undefined;
  let sessionId: string | null = null;
  let failure: string | null = null;
  let resumeFailed = false;
  let inputTokens = 0;
  let outputTokens = 0;
  const tools: HarnessToolActivity[] = [];
  let terminal = false;

  try {
    for await (const event of adapter.run(request, signal)) {
      try {
        onEvent?.(event);
      } catch {
        // A broken timeline writer must never abort the Harness run itself.
      }
      switch (event.type) {
        case "output":
          output += event.text;
          break;
        case "tool":
          tools.push({
            tool: event.tool,
            label: event.label,
            status: event.status,
          });
          break;
        case "token_usage":
          inputTokens += event.inputTokens;
          outputTokens += event.outputTokens;
          break;
        case "session_started":
          // Only cache native handles for Harnesses that actually support resume.
          if (adapter.descriptor.capabilities.sessionResume) {
            sessionId = event.sessionId;
          }
          break;
        case "permission_request":
          // Answered by the adapter through the Daemon's gate; nothing to
          // aggregate here.
          break;
        case "failed":
          failure = event.reason;
          resumeFailed = event.resumeFailed === true;
          terminal = true;
          break;
        case "completed":
          summary = event.summary;
          onCompleted?.(event.summary);
          terminal = true;
          break;
      }
      if (terminal) break;
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    terminal = true;
  }

  if (!terminal) {
    failure = `Harness ${request.harnessId} ended without a terminal event`;
  }

  return {
    output,
    summary,
    sessionId,
    failure,
    resumeFailed,
    tools,
    inputTokens,
    outputTokens,
  };
}
