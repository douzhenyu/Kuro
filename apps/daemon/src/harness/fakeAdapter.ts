import type {
  HarnessAdapter,
  HarnessDescriptor,
  HarnessId,
  HarnessRunRequest,
  HarnessStreamEvent,
} from "@kuro/core";
import { descriptorFor, specFor } from "./specs.ts";

export interface FakeHarnessAdapterOptions {
  id?: HarnessId;
  events?: HarnessStreamEvent[];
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
  private readonly delayMs: number;
  private readonly sessionId: string;
  private resumeFailureOnce: boolean;
  private readonly resumeFailureReason: string;

  constructor(options: FakeHarnessAdapterOptions = {}) {
    const spec = specFor(options.id ?? "claude");
    this.descriptor = descriptorFor(spec, {
      installed: true,
      version: options.version ?? "0.0.0-fake",
      binaryPath: null,
    });
    this.events = options.events ?? DEFAULT_FAKE_EVENTS;
    this.delayMs = options.delayMs ?? 0;
    this.sessionId =
      options.sessionId ?? `fake-${this.descriptor.id}-session-1`;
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

    if (this.descriptor.capabilities.sessionResume) {
      yield {
        type: "session_started",
        sessionId: request.continuity?.nativeSessionId ?? this.sessionId,
      };
    }

    for (const event of this.events) {
      if (signal?.aborted) {
        throw new Error("Fake Harness Run aborted");
      }
      if (this.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      }
      yield event;
    }
  }
}
