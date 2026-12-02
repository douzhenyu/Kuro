import type {
  FrictionKind,
  MissionEventType,
  WorkerRunRecord,
  WorkerRunState,
} from "@kuro/core";
import type { RuntimeStore } from "./store.ts";

/**
 * Shared terminal-failure settlement for a writable Worker Run attempt
 * (ADR-0014).
 *
 * Delegated Worker Runs (`commander/dispatch.ts`) and a writable Solo Mission
 * (`missionRunner.ts`) execute the same kind of isolated, gated, commit-bounded
 * attempt. Their checkout/cleanup policies differ (a delegated attempt can be
 * checkpointed or preserved for a follow-up; a Solo attempt is always discarded
 * on failure), but the terminal SQLite transaction must not: one place decides
 * how a failed attempt, its Task, its Friction, and its events are recorded, so
 * the two paths can never drift.
 */

/**
 * The wall-clock bound a writable attempt gets when neither its Dispatch Plan
 * nor the operator names one. Delegated and Solo attempts share it so one kind
 * of work can never hang indefinitely while the other is bounded.
 */
export const DEFAULT_WORKER_TIMEOUT_MS = 15 * 60 * 1000;

/** The terminal failure of one attempt, in the shape its events expect. */
export interface AttemptFailure {
  state: Extract<
    WorkerRunState,
    "failed" | "timed_out" | "cancelled" | "interrupted"
  >;
  kind: FrictionKind;
  reason: string;
  event: Extract<
    MissionEventType,
    "worker_run.failed" | "worker_run.timed_out" | "worker_run.cancelled"
  >;
  permissionRequestId?: string | null;
  action?: string | null;
}

export interface SettleFailedAttemptInput {
  store: RuntimeStore;
  /** The Daemon's id factory, so tests keep deterministic identifiers. */
  idFactory: () => string;
  missionId: string;
  workerRun: WorkerRunRecord;
  failure: AttemptFailure;
  append: (type: MissionEventType, payload: Record<string, unknown>) => void;
  /** Sets the durable "do not sweep this checkout" flag on the terminal row. */
  preservedWorktree?: boolean;
  /**
   * Applies the Task's own terminal transition. A delegated attempt only
   * transitions the Task while it is still the Task's latest attempt; a Solo
   * Mission has exactly one attempt.
   */
  transitionTask?: (
    append: (type: MissionEventType, payload: Record<string, unknown>) => void,
  ) => void;
}

/**
 * Records one failed attempt inside the caller's terminal transaction: the
 * Worker Run state, the Task transition, the event that describes them, and the
 * structured Friction evidence. A `permission_denied` request already persisted
 * its Friction atomically with the human decision, so it is never duplicated.
 *
 * The caller owns the transaction (`store.withTransaction` / `commitTerminal`)
 * and the checkout cleanup, which is why neither happens here.
 */
export function settleFailedAttempt(
  input: SettleFailedAttemptInput,
): WorkerRunRecord {
  const failed = input.store.updateWorkerRunState(
    input.workerRun.id,
    input.failure.state,
    {
      failureReason: input.failure.reason,
      preservedWorktree: input.preservedWorktree ?? false,
    },
  );
  input.transitionTask?.(input.append);
  input.append(input.failure.event, {
    workerRunId: input.workerRun.id,
    taskId: input.workerRun.taskId,
    attempt: input.workerRun.attempt,
    reason: input.failure.reason,
    ...(input.failure.permissionRequestId
      ? {
          permissionRequestId: input.failure.permissionRequestId,
          action: input.failure.action ?? null,
        }
      : {}),
  });
  if (input.failure.kind !== "permission_denied") {
    const friction = input.store.addFriction({
      id: input.idFactory(),
      missionId: input.missionId,
      workerRunId: input.workerRun.id,
      kind: input.failure.kind,
      message: input.failure.reason,
    });
    input.append("friction.recorded", {
      frictionId: friction.id,
      workerRunId: input.workerRun.id,
      kind: friction.kind,
      message: friction.message,
    });
  }
  return failed;
}
