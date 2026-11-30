import { spawn } from "node:child_process";
import type {
  HarnessAdapter,
  HarnessDescriptor,
  HarnessRunRequest,
  HarnessStreamEvent,
} from "@kuro/core";
import { cliArgsFor } from "./specs.ts";

export interface CliHarnessAdapterOptions {
  spawn?: typeof spawn;
  env?: NodeJS.ProcessEnv;
}

/**
 * Single-turn non-interactive execution for an installed coding CLI. Richer
 * capabilities (resume, interjection, permissions) are declared separately and
 * arrive in later tickets; here the Daemon only needs the observable stream.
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
    const executable = this.descriptor.binaryPath ?? this.descriptor.command;
    const child = this.spawnImpl(
      executable,
      cliArgsFor(this.descriptor.id, request.objective),
      {
        cwd: request.projectPath,
        env: this.env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-8000);
    });

    const closed = new Promise<{ code: number | null; signal: string | null }>(
      (resolve) => {
        child.once("error", (error) => {
          stderr = `${stderr}${error.message}`;
          resolve({ code: null, signal: null });
        });
        child.once("close", (code, exitSignal) => resolve({ code, signal: exitSignal }));
      },
    );

    const onAbort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (child.stdout) {
        for await (const chunk of child.stdout) {
          if (signal?.aborted) break;
          yield { type: "output", text: chunk.toString() };
        }
      }

      const { code, signal: exitSignal } = await closed;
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
      yield { type: "completed", summary: stderr.trim() || undefined };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
