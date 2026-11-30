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

  constructor(options: FakeHarnessAdapterOptions = {}) {
    const spec = specFor(options.id ?? "claude");
    this.descriptor = descriptorFor(spec, {
      installed: true,
      version: options.version ?? "0.0.0-fake",
      binaryPath: null,
    });
    this.events = options.events ?? DEFAULT_FAKE_EVENTS;
    this.delayMs = options.delayMs ?? 0;
  }

  async *run(
    request: HarnessRunRequest,
    signal?: AbortSignal,
  ): AsyncIterable<HarnessStreamEvent> {
    this.requests.push(request);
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
