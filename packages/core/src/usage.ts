import { z } from "zod";
import type { ContextSnapshotRecord } from "./continuity.ts";
import type { MissionEvent } from "./mission.ts";

/**
 * Deterministic read model for a Mission's token spend. The Daemon never lets a
 * Harness report its own aggregate: usage is summed from the ordered
 * `harness.token_usage` events it actually persisted, so the number the user
 * inspects is the same one the Mission stream can be replayed from.
 */

export interface TokenCount {
  inputTokens: number;
  outputTokens: number;
}

export const tokenCountSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});

/** One Worker Run attempt's usage; `null` groups events with no attempt scope. */
export interface MissionWorkerTokenUsage extends TokenCount {
  workerRunId: string | null;
}

export const missionWorkerTokenUsageSchema = tokenCountSchema.extend({
  workerRunId: z.string().min(1).nullable(),
});

/** One compiled Context Snapshot's prompt size, kept separate from API usage. */
export interface MissionContextUsage {
  snapshotId: string;
  scope: ContextSnapshotRecord["scope"];
  turnId: string | null;
  workerRunId: string | null;
  tokenEstimate: number;
}

export const missionContextUsageSchema = z.object({
  snapshotId: z.string().min(1),
  scope: z.enum(["leader_turn", "worker_run"]),
  turnId: z.string().min(1).nullable(),
  workerRunId: z.string().min(1).nullable(),
  tokenEstimate: z.number().int().nonnegative(),
});

export interface MissionTokenUsage {
  missionId: string;
  /** Leader Session turns plus every Worker Run attempt. */
  total: TokenCount;
  /** Every Leader Session turn of the Mission, across Harness switches. */
  leader: TokenCount;
  workerRuns: MissionWorkerTokenUsage[];
  /** Compiled context delivered to each turn/attempt, in creation order. */
  contexts: MissionContextUsage[];
  /** Sum of every Context Snapshot's `tokenEstimate`. */
  contextTokens: number;
}

export const missionTokenUsageSchema = z.object({
  missionId: z.string().min(1),
  total: tokenCountSchema,
  leader: tokenCountSchema,
  workerRuns: z.array(missionWorkerTokenUsageSchema),
  contexts: z.array(missionContextUsageSchema),
  contextTokens: z.number().int().nonnegative(),
});

function nonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

/** True when the usage event belongs to a Worker Run attempt, not a Leader turn. */
function workerRunScope(event: MissionEvent): string | null {
  const workerRunId = event.payload.workerRunId;
  return typeof workerRunId === "string" && workerRunId.length > 0
    ? workerRunId
    : null;
}

/**
 * Sums one Mission's token usage. It is a pure fold over persisted events so it
 * stays testable without a Daemon and can be reused by any client.
 */
export function summarizeMissionTokenUsage(input: {
  missionId: string;
  events: readonly MissionEvent[];
  snapshots: readonly ContextSnapshotRecord[];
}): MissionTokenUsage {
  const leader: TokenCount = { inputTokens: 0, outputTokens: 0 };
  const byWorkerRun = new Map<string | null, TokenCount>();
  let total: TokenCount = { inputTokens: 0, outputTokens: 0 };

  for (const event of input.events) {
    if (event.type !== "harness.token_usage") continue;
    const inputTokens = nonNegative(event.payload.inputTokens);
    const outputTokens = nonNegative(event.payload.outputTokens);
    if (inputTokens === 0 && outputTokens === 0) continue;
    const workerRunId = workerRunScope(event);
    const bucket =
      workerRunId === null
        ? leader
        : (byWorkerRun.get(workerRunId) ?? { inputTokens: 0, outputTokens: 0 });
    bucket.inputTokens += inputTokens;
    bucket.outputTokens += outputTokens;
    if (workerRunId !== null) byWorkerRun.set(workerRunId, bucket);
    total = {
      inputTokens: total.inputTokens + inputTokens,
      outputTokens: total.outputTokens + outputTokens,
    };
  }

  const contexts = input.snapshots.map((snapshot) => ({
    snapshotId: snapshot.id,
    scope: snapshot.scope,
    turnId: snapshot.turnId,
    workerRunId: snapshot.workerRunId,
    tokenEstimate: nonNegative(snapshot.tokenEstimate),
  }));

  return {
    missionId: input.missionId,
    total,
    leader: { ...leader },
    workerRuns: [...byWorkerRun.entries()]
      .map(([workerRunId, count]) => ({ workerRunId, ...count }))
      .sort((left, right) =>
        (left.workerRunId ?? "").localeCompare(right.workerRunId ?? ""),
      ),
    contexts,
    contextTokens: contexts.reduce(
      (sum, context) => sum + context.tokenEstimate,
      0,
    ),
  };
}
