import { randomUUID } from "node:crypto";
import {
  classifyHarnessAction,
  type AgentPermissionMode,
  type HarnessPermissionOutcome,
  type HarnessPermissionRequest,
  type PermissionRequestRecord,
} from "@kuro/core";
import type { MissionEventBus } from "../eventBus.ts";
import type { RuntimeStore } from "../store.ts";

export class PermissionRequestNotFoundError extends Error {
  readonly requestId: string;

  constructor(requestId: string) {
    super(`Permission request not found: ${requestId}`);
    this.name = "PermissionRequestNotFoundError";
    this.requestId = requestId;
  }
}

export class PermissionRequestAlreadyDecidedError extends Error {
  readonly requestId: string;
  readonly state: PermissionRequestRecord["state"];

  constructor(requestId: string, state: PermissionRequestRecord["state"]) {
    super(`Permission request ${requestId} is already ${state}`);
    this.name = "PermissionRequestAlreadyDecidedError";
    this.requestId = requestId;
    this.state = state;
  }
}

export interface PermissionScope {
  missionId: string;
  workerRunId: string;
  taskId: string;
  agentId: string;
  permissionMode: AgentPermissionMode;
  /** The isolated checkout the Worker Run is executing in. */
  worktreePath: string;
  /** Settles as `expired` when the run is cancelled or the Daemon stops. */
  signal?: AbortSignal;
}

export interface PermissionGateServiceOptions {
  store: RuntimeStore;
  bus: MissionEventBus;
  idFactory?: () => string;
}

interface PendingRequest {
  record: PermissionRequestRecord;
  resolve: (outcome: HarnessPermissionOutcome) => void;
  scope: PermissionScope;
  onAbort: () => void;
}

/**
 * The authoritative authorization gate (ADR-0007). Routine actions inside the
 * isolated worktree are approved without bothering the user; everything else is
 * persisted, emitted over SSE as `permission.requested`, and left pending until
 * an HTTP decision resolves it — completely independent of plan approval.
 */
export class PermissionGateService {
  private readonly store: RuntimeStore;
  private readonly bus: MissionEventBus;
  private readonly idFactory: () => string;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(options: PermissionGateServiceOptions) {
    this.store = options.store;
    this.bus = options.bus;
    this.idFactory = options.idFactory ?? (() => randomUUID());
  }

  /** The gate handed to one Harness adapter for one Worker Run. */
  gateFor(scope: PermissionScope): {
    authorize: (
      request: HarnessPermissionRequest,
    ) => Promise<HarnessPermissionOutcome>;
  } {
    return {
      authorize: (request) => this.request(scope, request),
    };
  }

  async request(
    scope: PermissionScope,
    request: HarnessPermissionRequest,
  ): Promise<HarnessPermissionOutcome> {
    const classification = classifyHarnessAction({
      permissionMode: scope.permissionMode,
      worktreePath: scope.worktreePath,
      kind: request.kind,
      action: request.action,
    });
    if (classification.risk === "routine") {
      return {
        decision: "allow",
        requestId: null,
        note: classification.reason,
        autoApproved: true,
      };
    }
    if (scope.signal?.aborted) {
      return {
        decision: "deny",
        requestId: null,
        note: "The Worker Run was cancelled before authorization",
        autoApproved: false,
      };
    }

    const { record, event } = this.store.withTransaction(() => {
      const record = this.store.createPermissionRequest({
        id: this.idFactory(),
        missionId: scope.missionId,
        workerRunId: scope.workerRunId,
        taskId: scope.taskId,
        agentId: scope.agentId,
        permissionMode: scope.permissionMode,
        kind: request.kind,
        action: request.action,
        reason: request.reason,
      });
      return {
        record,
        event: this.store.appendEvent({
          missionId: record.missionId,
          type: "permission.requested",
          payload: {
            requestId: record.id,
            workerRunId: record.workerRunId,
            taskId: record.taskId,
            agentId: record.agentId,
            kind: record.kind,
            action: record.action,
            reason: record.reason,
            classification: classification.reason,
          },
        }),
      };
    });
    this.bus.publish(event);

    return new Promise<HarnessPermissionOutcome>((resolve) => {
      const onAbort = (): void => {
        const settled = this.settle(
          record,
          "expired",
          "The Worker Run was cancelled before the user answered",
          scope.signal?.reason instanceof Error
            ? scope.signal.reason.message
            : "cancelled",
        );
        resolve({
          decision: "deny",
          requestId: settled.id,
          note: settled.decisionNote,
          autoApproved: false,
        });
      };
      const entry: PendingRequest = { record, resolve, scope, onAbort };
      this.pending.set(record.id, entry);
      scope.signal?.addEventListener("abort", onAbort, { once: true });
      // The signal may have aborted between the guard above and registration.
      if (scope.signal?.aborted) onAbort();
    });
  }

  list(missionId: string, workerRunId?: string): PermissionRequestRecord[] {
    return this.store.listPermissionRequests(missionId, workerRunId);
  }

  pendingFor(missionId: string): PermissionRequestRecord[] {
    return this.store.listPendingPermissionRequests(missionId);
  }

  /**
   * Records the user's decision and wakes exactly the run waiting on it. A
   * request that survived a restart has no waiter and is refused as expired
   * instead of pretending the answer reached a Harness.
   */
  decide(
    missionId: string,
    requestId: string,
    decision: "allow" | "deny",
    note: string | null = null,
  ): PermissionRequestRecord {
    const current = this.store.getPermissionRequest(missionId, requestId);
    if (!current) throw new PermissionRequestNotFoundError(requestId);
    if (current.state !== "pending") {
      throw new PermissionRequestAlreadyDecidedError(requestId, current.state);
    }
    const entry = this.pending.get(requestId);
    if (!entry) {
      const expired = this.settle(
        current,
        "expired",
        "The Worker Run is no longer waiting for an answer",
        "no_waiter",
      );
      throw new PermissionRequestAlreadyDecidedError(requestId, expired.state);
    }
    const settled = this.settle(
      current,
      decision === "allow" ? "allowed" : "denied",
      note,
    );
    entry.scope.signal?.removeEventListener("abort", entry.onAbort);
    entry.resolve({
      decision,
      requestId: settled.id,
      note: settled.decisionNote,
      autoApproved: false,
    });
    return settled;
  }

  /** Settles every still-pending request and releases every waiting run. */
  abortAll(reason = "Daemon stopped before the user answered"): void {
    for (const entry of [...this.pending.values()]) {
      const settled = this.settle(entry.record, "expired", reason);
      entry.scope.signal?.removeEventListener("abort", entry.onAbort);
      entry.resolve({
        decision: "deny",
        requestId: settled.id,
        note: settled.decisionNote,
        autoApproved: false,
      });
    }
  }

  private settle(
    record: PermissionRequestRecord,
    state: "allowed" | "denied" | "expired",
    note: string | null,
    reason = "settled",
  ): PermissionRequestRecord {
    const entry = this.pending.get(record.id);
    if (entry) this.pending.delete(record.id);
    // The request row and the event that describes its decision commit
    // together; a concurrent settle must never rewrite an already terminal row.
    const { settled, event } = this.store.withTransaction(() => {
      const latest = this.store.getPermissionRequest(record.missionId, record.id);
      const settled =
        latest && latest.state !== "pending"
          ? latest
          : this.store.decidePermissionRequest(
              record.missionId,
              record.id,
              state,
              note,
            );
      const event =
        latest?.state === "pending" || latest === null
          ? this.store.appendEvent({
              missionId: record.missionId,
              type: "permission.decided",
              payload: {
                requestId: settled.id,
                workerRunId: settled.workerRunId,
                taskId: settled.taskId,
                decision:
                  settled.state === "allowed"
                    ? "allow"
                    : settled.state === "denied"
                      ? "deny"
                      : "expired",
                note: settled.decisionNote,
                reason,
              },
            })
          : null;
      return { settled, event };
    });
    if (event) this.bus.publish(event);
    return settled;
  }
}
