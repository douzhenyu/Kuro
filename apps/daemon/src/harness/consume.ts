import type {
  HarnessAdapter,
  HarnessRunRequest,
  MissionEventType,
} from "@kuro/core";
import type { RuntimeStore } from "../store.ts";

/** Placeholder stored when a Harness settles without emitting assistant text. */
export const EMPTY_HARNESS_OUTPUT = "(the Harness produced no output)";

export interface HarnessStreamOutcome {
  output: string;
  summary: string | undefined;
  sessionId: string | null;
  failure: string | null;
  /** True when the adapter reported that native session resume itself failed. */
  resumeFailed: boolean;
}

export interface ConsumeHarnessStreamOptions {
  adapter: HarnessAdapter;
  request: HarnessRunRequest;
  store: RuntimeStore;
  signal?: AbortSignal;
  /** Extra fields attached to every emitted harness.* Mission event payload. */
  eventScope: Record<string, unknown>;
  record: (
    missionId: string,
    type: MissionEventType,
    payload: Record<string, unknown>,
  ) => void;
  /** Optional hook invoked immediately when a `completed` event arrives. */
  onCompleted?: (summary: string | undefined) => void;
  /**
   * Whether a `session_started` handle may be cached for native resume. Only a
   * Leader turn may own that handle: a Worker Run must never overwrite it.
   */
  persistSession?: boolean;
}

/**
 * Shared reducer over a `HarnessAdapter.run()` stream for both Worker Runs and
 * follow-up Leader turns. Never throws on a Harness failure event: callers
 * decide whether to fail a Mission or fall back from a broken native resume.
 */
export async function consumeHarnessStream(
  options: ConsumeHarnessStreamOptions,
): Promise<HarnessStreamOutcome> {
  const {
    adapter,
    request,
    store,
    signal,
    eventScope,
    record,
    onCompleted,
    persistSession = true,
  } = options;
  let output = "";
  let summary: string | undefined;
  let sessionId: string | null = null;
  let failure: string | null = null;
  let resumeFailed = false;
  let terminal = false;

  try {
    for await (const event of adapter.run(request, signal)) {
      switch (event.type) {
        case "output":
          output += event.text;
          record(request.missionId, "harness.output", {
            ...eventScope,
            text: event.text,
          });
          break;
        case "tool":
          record(request.missionId, "harness.tool", {
            ...eventScope,
            tool: event.tool,
            label: event.label,
            status: event.status,
          });
          break;
        case "token_usage":
          record(request.missionId, "harness.token_usage", {
            ...eventScope,
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
          });
          break;
        case "session_started":
          // Only cache native handles for Harnesses that actually support resume.
          if (adapter.descriptor.capabilities.sessionResume) {
            sessionId = event.sessionId;
            if (!persistSession) break;
            store.upsertHarnessSession({
              missionId: request.missionId,
              harnessId: request.harnessId,
              sessionId: event.sessionId,
            });
          }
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

  return { output, summary, sessionId, failure, resumeFailed };
}
