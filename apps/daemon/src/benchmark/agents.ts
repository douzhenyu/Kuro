import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  HarnessAdapter,
  HarnessInterjection,
  HarnessRunRequest,
} from "@kuro/core";
import { FakeHarnessAdapter } from "../harness/fakeAdapter.ts";
import {
  DOCUMENTED_EXPORTS_MARKER,
  DOCUMENTED_EXPORTS_RULE,
  taskRequiresDocumentedExports,
  type BenchmarkScenario,
  type BenchmarkTaskSpec,
} from "./suite.ts";

/** The writable subordinate Agent the starter Squad binds to Codex. */
export const BENCHMARK_CODER_AGENT_ID = "coder";
/** The read-only Agent the Reviewer step runs. */
export const BENCHMARK_REVIEWER_AGENT_ID = "code-reviewer";
/** The writable Solo Agent the benchmark registers for the Solo scenario. */
export const BENCHMARK_SOLO_AGENT_ID = "benchmark-solo-engineer";

/** A deterministic JS JSON object the reflection turn reports as its answer. */
export const BENCHMARK_EVOLUTION_ANSWER = JSON.stringify({
  lesson: `Reviewer friction keeps catching undocumented exports, so make it a standing rule: ${DOCUMENTED_EXPORTS_RULE}`,
  signal: "review-rejection",
  title: "Document every exported function",
  rationale:
    "Every rework in the previous Mission was caused by a missing JSDoc comment on an exported symbol, so the rule belongs in a Habit instead of a repeated review finding.",
  target: { kind: "habit", id: "project-conventions" },
  delta: { kind: "append", target: null, content: DOCUMENTED_EXPORTS_RULE },
  authorityImpact: "reinforce",
} as const);

export interface WorkerStatusResult {
  workerRun: {
    workerRunId: string;
    taskId: string;
    state: string;
    attempt: number;
    changeSetId: string | null;
    permissionMode: string;
  };
  changeSet: {
    id: string;
    patch: string;
    changedFiles: string[];
  } | null;
  friction: { kind: string; message: string }[];
}

/** The Commander tools a scripted Leader Session calls, exactly like a real one. */
export interface LeaderTools {
  call(name: string, args?: Record<string, unknown>): Promise<unknown>;
}

const TERMINAL_WORKER_STATES = new Set([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
]);

async function waitForWorkerTerminal(
  tools: LeaderTools,
  workerRunId: string,
  timeoutMs: number,
): Promise<WorkerStatusResult> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = (await tools.call("worker_status", {
      workerRunId,
    })) as WorkerStatusResult;
    if (TERMINAL_WORKER_STATES.has(status.workerRun.state)) {
      if (status.workerRun.state !== "completed") {
        throw new Error(
          `Worker Run ${workerRunId} ended ${status.workerRun.state}: ${status.friction
            .map((record) => record.message)
            .join("; ")}`,
        );
      }
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Worker Run ${workerRunId} never reached a terminal state`);
}

/**
 * The scripted Leader Session: it talks to the REAL Commander MCP endpoint
 * through the REAL MCP client, so the benchmark exercises the same contract an
 * external Harness does. It dispatches one Task at a time, optionally asks a
 * read-only Reviewer to audit the ChangeSet, and records the Reviewer's verdict.
 */
async function runBenchmarkLeader(
  request: HarnessRunRequest,
  options: {
    scenario: BenchmarkScenario;
    tasks: readonly BenchmarkTaskSpec[];
    workerTimeoutMs: number;
    /** Mission ids that already received the one Leader follow-up. */
    intervenedMissions: Set<string>;
    /** True once the Worker's adapter is awaiting its interjection pipe. */
    waitForWorkerAttachment: (missionId: string) => Promise<boolean>;
    /** The deterministic Agent behaviour used when no Commander is available. */
    deliverTasks: (request: HarnessRunRequest) => Promise<void>;
  },
): Promise<void> {
  const server = request.mcpServers?.[0];
  if (!server) {
    // A Solo Mission has no Leader Session and no Commander surface: the Solo
    // Agent itself delivers the whole multi-step objective.
    await options.deliverTasks(request);
    return;
  }
  const client = new Client({ name: "kuro-benchmark-leader", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: server.headers ?? {} },
  });
  await client.connect(transport);
  const tools: LeaderTools = {
    async call(name, args = {}) {
      const result = (await client.callTool({ name, arguments: args })) as {
        content?: { type: string; text?: string }[];
        isError?: boolean;
      };
      const text = result.content?.find((entry) => entry.type === "text")?.text;
      if (result.isError) throw new Error(text ?? `Commander tool ${name} failed`);
      if (!text) throw new Error(`Commander tool ${name} returned no JSON`);
      return JSON.parse(text) as unknown;
    },
  };

  try {
    for (const [index, task] of options.tasks.entries()) {
      const dispatched = (await tools.call("worker_dispatch", {
        objective: task.objective,
        acceptanceCriteria: [
          `Deliver exactly ${task.writeScope.join(", ")}`,
          "Follow the Project's documented conventions",
        ],
        writeScope: task.writeScope,
        agentId: BENCHMARK_CODER_AGENT_ID,
      })) as { workerRunId: string };
      if (
        index === 0 &&
        options.scenario.humanIntervention &&
        !options.intervenedMissions.has(request.missionId)
      ) {
        // A Leader follow-up intervention (never a human override): recorded as a
        // HumanIntervention and delivered to the live Worker Run. Exactly one per
        // Mission, so the metric is comparable across scenarios and passes.
        options.intervenedMissions.add(request.missionId);
        // Only send once the Worker is really awaiting its interjection pipe;
        // `push()` never buffers, so an early message would degrade to a queued
        // follow-up attempt and change the measured rework rate.
        const attached = await options.waitForWorkerAttachment(request.missionId);
        if (attached) {
          await tools.call("worker_message", {
            workerRunId: dispatched.workerRunId,
            message: "Use the named export style the Project already follows.",
          });
        }
      }
      const status = await waitForWorkerTerminal(
        tools,
        dispatched.workerRunId,
        options.workerTimeoutMs,
      );

      if (options.scenario.reviewer) {
        const review = (await tools.call("worker_dispatch", {
          objective: `Task review-${task.id}: audit the delivered ChangeSet against the documented conventions.`,
          writeScope: [],
          agentId: BENCHMARK_REVIEWER_AGENT_ID,
        })) as { workerRunId: string };
        await waitForWorkerTerminal(tools, review.workerRunId, options.workerTimeoutMs);
        const patch = status.changeSet?.patch ?? "";
        const approved =
          !taskRequiresDocumentedExports(task) ||
          patch.includes(DOCUMENTED_EXPORTS_MARKER);
        // Only a REJECTION is recorded per ChangeSet: an approval of a single
        // delivery would move the Mission to `verifying` and legitimately block
        // the remaining dispatches. The integrated delivery is approved once, at
        // the end of the Mission.
        if (!approved) {
          const verdict = (await tools.call("mission_verify", {
            verdict: "rejected",
            summary: `${task.name} exports a symbol without a JSDoc comment`,
            findings: ["Every exported function needs a JSDoc comment"],
            changeSetId: status.changeSet?.id ?? undefined,
            reviewerWorkerRunId: review.workerRunId,
          })) as { reworkWorkerRunId: string | null };
          if (!verdict.reworkWorkerRunId) {
            throw new Error(`The Daemon admitted no rework run for ${task.id}`);
          }
          await waitForWorkerTerminal(
            tools,
            verdict.reworkWorkerRunId,
            options.workerTimeoutMs,
          );
        }
      }
    }

    const integrated = (await tools.call("mission_integrate")) as {
      merged: boolean;
    };
    if (!integrated.merged) throw new Error("The Mission integration was refused");
    await tools.call("mission_verify", {
      verdict: "approved",
      summary: "The integrated delivery matches the Mission objective",
      integrated: true,
    });
    await tools.call("mission_complete", {
      summary: "Benchmark task suite delivered",
    });
  } finally {
    await client.close().catch(() => {
      // The transport may already be closed by the Daemon.
    });
  }
}

/**
 * A same-process rendezvous between the scripted Leader and the scripted Worker.
 *
 * The Daemon hands a Leader follow-up to a live Worker Run only when the Worker's
 * adapter is actually awaiting the interjection pipe; otherwise it honestly
 * degrades to a queued follow-up attempt. Under load that 250ms startup window
 * can be missed, which would add a spurious rework attempt and make the
 * benchmark's rework rate non-reproducible. The Worker therefore registers its
 * awaiting pipe here, and the Leader waits for that registration before sending.
 */
function attachmentRegistry() {
  const attached = new Set<string>();
  return {
    markAttached(missionId: string): void {
      attached.add(missionId);
    },
    markDetached(missionId: string): void {
      attached.delete(missionId);
    },
    async waitForAttachment(
      missionId: string,
      timeoutMs: number,
    ): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (attached.has(missionId)) return true;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return false;
    },
  };
}

/** Awaits one live Leader intervention, or resolves on timeout. */
async function consumeFirstInterjection(
  interjections: AsyncIterable<HarnessInterjection>,
  onAttached: () => void,
  onDetached: () => void,
  timeoutMs: number,
): Promise<void> {
  const iterator = interjections[Symbol.asyncIterator]();
  // `next()` registers the waiter synchronously, so a `push()` that observes
  // `onAttached` can never find the pipe empty.
  const pending = iterator.next();
  onAttached();
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      pending,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    onDetached();
    // A closed channel ends the iteration cleanly; a live one stays attached and
    // is closed by the Daemon when the attempt settles.
  }
}

export interface BenchmarkAdaptersOptions {
  scenario: BenchmarkScenario;
  tasks: readonly BenchmarkTaskSpec[];
  workerTimeoutMs: number;
}

/**
 * The deterministic Agent squad the Benchmark drives in `fake` mode. There is no
 * hidden behaviour: the Coder writes exactly what the task suite names, the
 * Reviewer performs no write, and the Leader only ever uses Commander tools.
 */
export function createBenchmarkAdapters(
  options: BenchmarkAdaptersOptions,
): HarnessAdapter[] {
  // One live intervention per Mission; the Coder waits for it on the first
  // writable attempt of that Mission so delivery can never race the message.
  const waitedMissions = new Set<string>();
  const intervenedMissions = new Set<string>();
  const rendezvous = attachmentRegistry();

  const writeTasks = async (request: HarnessRunRequest): Promise<void> => {
    const documentedExports =
      (request.contextPrompt ?? "").includes(DOCUMENTED_EXPORTS_RULE) ||
      // A rework objective carries the Reviewer's finding, which is itself the
      // instruction to fix the documentation gap.
      request.objective.includes("JSDoc");
    // A Squad Leader dispatches one Task objective; a Solo Agent receives the
    // whole multi-step Mission objective and therefore owns every Task.
    const matched = options.tasks.filter(
      (task) =>
        request.objective.includes(task.objective) ||
        request.objective.includes(task.name),
    );
    const targets = matched.length > 0 ? matched : options.tasks;
    for (const task of targets) {
      for (const [relativePath, content] of Object.entries(
        task.content({ documentedExports }),
      )) {
        const absolute = path.join(request.projectPath, relativePath);
        await mkdir(path.dirname(absolute), { recursive: true });
        await writeFile(absolute, content, "utf8");
      }
    }
  };

  const coder = async (request: HarnessRunRequest): Promise<void> => {
    if (
      options.scenario.humanIntervention &&
      request.interjections &&
      !waitedMissions.has(request.missionId)
    ) {
      waitedMissions.add(request.missionId);
      await consumeFirstInterjection(
        request.interjections,
        () => rendezvous.markAttached(request.missionId),
        () => rendezvous.markDetached(request.missionId),
        5_000,
      );
    }
    if (request.agentId === BENCHMARK_REVIEWER_AGENT_ID) return;
    await writeTasks(request);
  };

  const leader = async (request: HarnessRunRequest): Promise<void> => {
    // The post-Mission reflection turn is not part of the Mission: it only READS
    // the Project and reports one JSON object, supplied by `eventsFor` below.
    if (isReflectionTurn(request)) return;
    await runBenchmarkLeader(request, {
      scenario: options.scenario,
      tasks: options.tasks,
      workerTimeoutMs: options.workerTimeoutMs,
      intervenedMissions,
      waitForWorkerAttachment: (missionId) =>
        rendezvous.waitForAttachment(missionId, 5_000),
      deliverTasks: writeTasks,
    });
  };

  const isReflectionTurn = (request: HarnessRunRequest): boolean =>
    request.turnId === null &&
    request.taskId === null &&
    request.workerRunId === null;

  return [
    new FakeHarnessAdapter({
      id: "claude",
      onRun: leader,
      // The ONLY turn that is not part of the Mission: the post-Mission
      // reflection, which reports the durable lesson as one JSON object.
      eventsFor: (request) =>
        isReflectionTurn(request)
          ? [
              { type: "output", text: BENCHMARK_EVOLUTION_ANSWER },
              { type: "completed" },
            ]
          : undefined,
    }),
    new FakeHarnessAdapter({
      id: "codex",
      // Live interjection is declared so a Leader follow-up is delivered to the
      // running Worker Run instead of degrading to another attempt.
      capabilities: { liveInterjection: true },
      onRun: coder,
    }),
    new FakeHarnessAdapter({ id: "opencode" }),
    new FakeHarnessAdapter({ id: "pi" }),
  ];
}
