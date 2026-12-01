import type {
  HarnessAdapter,
  HarnessCapabilities,
  HarnessDescriptor,
  HarnessId,
  HarnessRunRequest,
  HarnessStreamEvent,
} from "@kuro/core";
import { descriptorFor, specFor } from "./specs.ts";

export interface FakeHarnessAdapterOptions {
  id?: HarnessId;
  /**
   * Scripted Worker behaviour: the seam where a deterministic test Agent writes
   * files into its isolated worktree or calls the Commander MCP endpoint. A
   * thrown error becomes the Run's failure evidence.
   */
  onRun?: (
    request: HarnessRunRequest,
    context: { signal: AbortSignal | undefined },
  ) => void | Promise<void>;
  events?: HarnessStreamEvent[];
  /**
   * Per-request event override. A deterministic test scripts a DIFFERENT answer
   * for the post-Mission reflection turn (a `taskId`/`workerRunId`-less request)
   * than for the Mission's own Leader or Worker turn.
   */
  eventsFor?: (request: HarnessRunRequest) => HarnessStreamEvent[] | undefined;
  /** Simulated latency between structured events, in milliseconds. */
  delayMs?: number;
  version?: string;
  /** Native session handle reported to the Daemon; one is generated if omitted. */
  sessionId?: string;
  /**
   * Fails the first native-resume attempt so tests can prove the Daemon falls
   * back to a Handoff Packet from its own transcript.
   */
  resumeFailureOnce?: boolean;
  /** Custom failure reason used when `resumeFailureOnce` triggers. */
  resumeFailureReason?: string;
  /**
   * Overrides the declared capability subset. Tests use it to drive every
   * live-interjection degradation path deterministically.
   */
  capabilities?: Partial<HarnessCapabilities>;
}

export const DEFAULT_FAKE_EVENTS: HarnessStreamEvent[] = [
  { type: "output", text: "Reading the Project and mission objective.\n" },
  { type: "tool", tool: "read", label: "Inspect repository", status: "running" },
  { type: "tool", tool: "read", label: "Inspect repository", status: "done" },
  {
    type: "output",
    text: "Applying the requested change and verifying it locally.\n",
  },
  { type: "token_usage", inputTokens: 512, outputTokens: 128 },
  { type: "completed", summary: "Mission objective addressed." },
];

/**
 * The only mock seam in the control plane (ADR-0007). Tests drive deterministic
 * Mission execution with this adapter; production uses CliHarnessAdapter.
 */
export class FakeHarnessAdapter implements HarnessAdapter {
  readonly descriptor: HarnessDescriptor;
  readonly requests: HarnessRunRequest[] = [];
  private readonly events: HarnessStreamEvent[];
  private readonly eventsFor:
    | ((request: HarnessRunRequest) => HarnessStreamEvent[] | undefined)
    | undefined;
  private readonly delayMs: number;
  private readonly sessionId: string;
  private readonly onRun:
    | ((
        request: HarnessRunRequest,
        context: { signal: AbortSignal | undefined },
      ) => void | Promise<void>)
    | undefined;
  private resumeFailureOnce: boolean;
  private readonly resumeFailureReason: string;

  constructor(options: FakeHarnessAdapterOptions = {}) {
    const spec = specFor(options.id ?? "claude");
    this.descriptor = descriptorFor(
      {
        ...spec,
        capabilities: { ...spec.capabilities, ...options.capabilities },
      },
      {
        installed: true,
        version: options.version ?? "0.0.0-fake",
        binaryPath: null,
      },
    );
    this.events = options.events ?? DEFAULT_FAKE_EVENTS;
    this.eventsFor = options.eventsFor;
    this.delayMs = options.delayMs ?? 0;
    this.sessionId =
      options.sessionId ?? `fake-${this.descriptor.id}-session-1`;
    this.onRun = options.onRun;
    this.resumeFailureOnce = options.resumeFailureOnce ?? false;
    this.resumeFailureReason =
      options.resumeFailureReason ??
      "native session not found: session resumed by the Harness is gone";
  }

  async *run(
    request: HarnessRunRequest,
    signal?: AbortSignal,
  ): AsyncIterable<HarnessStreamEvent> {
    this.requests.push(request);

    if (
      request.continuity?.mode === "native_resume" &&
      this.resumeFailureOnce
    ) {
      this.resumeFailureOnce = false;
      yield {
        type: "failed",
        reason: this.resumeFailureReason,
        resumeFailed: true,
      };
      return;
    }

    if (this.onRun) {
      try {
        await this.onRun(request, { signal });
      } catch (error) {
        if (signal?.aborted) {
          yield { type: "failed", reason: "Fake Harness Run aborted" };
          return;
        }
        yield {
          type: "failed",
          reason: error instanceof Error ? error.message : String(error),
        };
        return;
      }
      if (signal?.aborted) {
        yield { type: "failed", reason: "Fake Harness Run aborted" };
        return;
      }
    }

    if (this.descriptor.capabilities.sessionResume) {
      yield {
        type: "session_started",
        sessionId: request.continuity?.nativeSessionId ?? this.sessionId,
      };
    }

    const scripted = this.eventsFor?.(request) ?? this.events;
    for (const event of scripted) {
      if (signal?.aborted) {
        throw new Error("Fake Harness Run aborted");
      }
      if (this.delayMs > 0) {
        await abortableDelay(this.delayMs, signal);
      }
      if (signal?.aborted) {
        throw new Error("Fake Harness Run aborted");
      }
      yield event;
    }
  }
}

/** A delay that resolves early when the Run is cancelled, so tests stay fast. */
function abortableDelay(
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Fake Harness Run aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("Fake Harness Run aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
