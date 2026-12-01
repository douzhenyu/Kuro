import { randomUUID } from "node:crypto";
import {
  isInflightWorkerRunState,
  isTerminalMissionState,
  type HarnessCapabilities,
  type HarnessId,
  type HarnessInterjection,
  type HumanInterventionRecord,
  type HumanInterventionSource,
  type HumanInterventionStrategy,
  type MissionEventType,
  type MissionRecord,
  type TaskRecord,
  type WorkerMessageResult,
  type WorkerRunControlAction,
  type WorkerRunControlInput,
  type WorkerRunControlResult,
  type WorkerRunRecord,
} from "@kuro/core";
import type { MissionEventBus } from "../eventBus.ts";
import type { LeaderInterjectionChannels } from "../harness/liveChannel.ts";
import type { HarnessAdapterRegistry } from "../harness/registry.ts";
import type { RuntimeStore } from "../store.ts";
import type { WorkerDispatchService, WorkerFollowUp } from "./dispatch.ts";
import { WorkerRunNotFoundError } from "./dispatch.ts";

/** A message can only be injected into a still-running Worker Run attempt. */
export class WorkerRunNotInterruptibleError extends Error {
  readonly workerRunId: string;
  readonly state: string;

  constructor(workerRunId: string, state: string) {
    super(`Worker Run ${workerRunId} is ${state} and cannot receive a message`);
    this.name = "WorkerRunNotInterruptibleError";
    this.workerRunId = workerRunId;
    this.state = state;
  }
}

/** A Harness that cannot honour the requested control action (ADR-0008). */
export class UnsupportedHarnessCapabilityError extends Error {
  readonly harnessId: HarnessId;
  readonly capability: string;

  constructor(harnessId: HarnessId, capability: string) {
    super(
      `Harness ${harnessId} does not declare ${capability}; the Daemon refuses to fake it`,
    );
    this.name = "UnsupportedHarnessCapabilityError";
    this.harnessId = harnessId;
    this.capability = capability;
  }
}

/**
 * The degradation order ADR-0008 promises: steer live, queue for the next turn,
 * stop and resume the session, or cancel and dispatch a fresh attempt.
 */
export function interjectionStrategyFor(
  capabilities: HarnessCapabilities,
): HumanInterventionStrategy {
  if (capabilities.liveInterjection) return "direct";
  if (capabilities.sessionResume) return "queued";
  if (capabilities.gracefulCancel) return "stop_and_resume";
  return "cancel_and_redispatch";
}

export interface WorkerInterventionServiceOptions {
  store: RuntimeStore;
  bus: MissionEventBus;
  dispatch: WorkerDispatchService;
  adapters: HarnessAdapterRegistry;
  leaderChannels: LeaderInterjectionChannels;
  idFactory?: () => string;
}

/** One workerRun's pending queued interventions, coalesced into one follow-up. */
interface QueuedBatch {
  missionId: string;
  previous: WorkerRunRecord;
  interventionIds: string[];
}

/**
 * Live Worker Run interjection (ADR-0007, ADR-0008). Every message is recorded
 * as a `HumanIntervention` and attributed honestly to its author, synchronized
 * into the Mission's Leader Session, and then applied through the strongest
 * strategy the target Harness actually supports.
 */
export class WorkerInterventionService {
  private readonly store: RuntimeStore;
  private readonly bus: MissionEventBus;
  private readonly dispatch: WorkerDispatchService;
  private readonly adapters: HarnessAdapterRegistry;
  private readonly leaderChannels: LeaderInterjectionChannels;
  private readonly idFactory: () => string;
  private readonly queued = new Map<string, QueuedBatch>();
  private shuttingDown = false;

  constructor(options: WorkerInterventionServiceOptions) {
    this.store = options.store;
    this.bus = options.bus;
    this.dispatch = options.dispatch;
    this.adapters = options.adapters;
    this.leaderChannels = options.leaderChannels;
    this.idFactory = options.idFactory ?? (() => randomUUID());
  }

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  async interject(
    missionId: string,
    workerRunId: string,
    message: string,
    source: HumanInterventionSource = "user",
  ): Promise<WorkerMessageResult> {
    const mission = this.requireMission(missionId);
    const workerRun = this.store.getWorkerRun(workerRunId);
    if (!workerRun) throw new WorkerRunNotFoundError(workerRunId);
    if (workerRun.missionId !== missionId) {
      throw new WorkerRunNotFoundError(workerRunId);
    }
    if (!isInflightWorkerRunState(workerRun.state)) {
      throw new WorkerRunNotInterruptibleError(workerRunId, workerRun.state);
    }
    const adapter = this.adapters.find(workerRun.harnessId);
    const strategy =
      adapter === null
        ? "cancel_and_redispatch"
        : interjectionStrategyFor(adapter.descriptor.capabilities);

    const { intervention, notice } = this.commit(mission.id, (append) => {
      const notice = leaderSyncNotice(mission, workerRun, message, source);
      const brief = this.store.getMissionBrief(mission.id);
      this.store.upsertMissionBrief({
        missionId: mission.id,
        goal: brief?.goal ?? mission.objective,
        settledDecisions: [
          ...(brief?.settledDecisions ?? []),
          notice,
        ].slice(-20),
        workspaceState: brief?.workspaceState ?? {
          branch: "unknown",
          modifiedFiles: [],
          statusSummary: "uninspected",
        },
      });
      // The canonical turn makes the notice part of the transcript every later
      // compile and Handoff Packet replays. A user interjection is a real user
      // turn; a Commander `worker_message` is recorded as Leader-originated so
      // it never masquerades as a human override.
      this.store.appendMissionTurn({
        id: this.idFactory(),
        missionId: mission.id,
        role: source === "leader" ? "assistant" : "user",
        content: notice,
        harnessId: null,
      });
      const intervention = this.store.createHumanIntervention({
        id: this.idFactory(),
        missionId: mission.id,
        workerRunId: workerRun.id,
        taskId: workerRun.taskId,
        message,
        strategy,
        leaderNotified: false,
        source,
      });
      append("human.intervention", {
        interventionId: intervention.id,
        workerRunId: workerRun.id,
        taskId: workerRun.taskId,
        message,
        strategy,
        source,
      });
      if (source === "user") {
        const friction = this.store.addFriction({
          id: this.idFactory(),
          missionId: mission.id,
          workerRunId: workerRun.id,
          kind: "human_intervention",
          message: `User interjected into Worker Run ${workerRun.id}: ${message}`,
        });
        append("friction.recorded", {
          frictionId: friction.id,
          workerRunId: workerRun.id,
          kind: friction.kind,
          message: friction.message,
        });
      }
      return { intervention, notice };
    });

    // The Leader notice is delivered live when a Leader Session of this Mission
    // is running AND its Harness can accept a mid-turn message. Otherwise the
    // durable Brief + turn the commit above wrote is the synchronization path.
    const leaderInterjection: HarnessInterjection = {
      id: intervention.id,
      missionId: mission.id,
      workerRunId: null,
      message: notice,
      createdAt: intervention.createdAt,
    };
    const leaderNotified = this.leaderChannels.deliver(
      mission.id,
      leaderInterjection,
    );
    const synced = this.commit(mission.id, (append) => {
      const updated = this.store.updateHumanIntervention(
        mission.id,
        intervention.id,
        {
          outcome: "pending",
          leaderNotified,
          // A notice that reached an active Leader Session live was consumed by
          // that turn already, so a later turn must not replay it.
          leaderSyncDelivered: leaderNotified,
        },
      );
      append("leader.synchronized", {
        interventionId: intervention.id,
        workerRunId: workerRun.id,
        taskId: workerRun.taskId,
        deliveredLive: leaderNotified,
        notice: leaderInterjection.message,
        source,
      });
      return updated;
    });

    if (strategy === "direct") {
      const delivered = await this.dispatch.deliverLiveInterjection(workerRun.id, {
        id: synced.id,
        missionId: mission.id,
        workerRunId: workerRun.id,
        message,
        createdAt: synced.createdAt,
      });
      if (delivered) {
        const updated = this.finish(mission.id, synced.id, {
          outcome: "delivered",
          leaderNotified,
        });
        return this.result(mission.id, workerRun.id, updated, {
          deliveredLive: true,
          leaderNotified,
        });
      }
      // The live channel closed between the capability check and delivery. The
      // persisted row (and the returned result) must report the degraded
      // strategy honestly instead of claiming `direct` with `deliveredLive: false`.
      const requeued = this.finish(mission.id, synced.id, {
        outcome: "pending",
        strategy: "queued",
        leaderNotified,
      });
      this.enqueue(mission.id, workerRun, requeued.id);
      return this.result(mission.id, workerRun.id, requeued, {
        deliveredLive: false,
        leaderNotified,
      });
    }

    if (strategy === "queued") {
      this.enqueue(mission.id, workerRun, synced.id);
      return this.result(mission.id, workerRun.id, synced, {
        deliveredLive: false,
        leaderNotified,
      });
    }

    const outcome =
      strategy === "stop_and_resume" ? "resumed" : "redispatched";
    const continuation = this.continueWithFollowUp(
      mission.id,
      workerRun,
      synced.id,
      outcome,
      strategy === "stop_and_resume",
      synced.source,
    );
    // A Leader turn may be settling while this interjection stops and restarts
    // the attempt; settlement must wait for the continuation's own admission.
    this.dispatch.trackContinuation(mission.id, continuation);
    const followUpWorkerRunId = await continuation;
    const latest = this.store.getHumanIntervention(mission.id, synced.id) ??
      synced;
    return this.result(mission.id, workerRun.id, latest, {
      deliveredLive: false,
      leaderNotified,
      followUpWorkerRunId,
    });
  }

  private result(
    missionId: string,
    workerRunId: string,
    intervention: HumanInterventionRecord,
    extra: {
      deliveredLive: boolean;
      leaderNotified: boolean;
      followUpWorkerRunId?: string | null;
    },
  ): WorkerMessageResult {
    return {
      missionId,
      workerRun: this.dispatch.view(missionId, workerRunId),
      strategy: intervention.strategy,
      deliveredLive: extra.deliveredLive,
      leaderNotified: extra.leaderNotified,
      intervention,
      followUpWorkerRunId:
        extra.followUpWorkerRunId ??
        intervention.resultingWorkerRunId ??
        null,
    };
  }

  /**
   * Registers one queued message. Multiple messages for the same running Worker
   * Run coalesce into ONE continuation watcher and ONE follow-up attempt, so a
   * burst of interjections can never start a race of parallel retries.
   */
  private enqueue(
    missionId: string,
    previous: WorkerRunRecord,
    interventionId: string,
  ): void {
    const existing = this.queued.get(previous.id);
    if (existing) {
      existing.interventionIds.push(interventionId);
      return;
    }
    const batch: QueuedBatch = {
      missionId,
      previous,
      interventionIds: [interventionId],
    };
    this.queued.set(previous.id, batch);
    this.dispatch.trackContinuation(
      missionId,
      this.runQueuedBatch(batch),
    );
  }

  /**
   * Waits for the current attempt to settle, then starts exactly one follow-up
   * attempt carrying every queued message. A Mission that can no longer run a
   * follow-up expires the batch instead of leaving it `pending` forever.
   */
  private async runQueuedBatch(batch: QueuedBatch): Promise<void> {
    try {
      await this.dispatch.waitFor(batch.missionId, batch.previous.id);
      if (this.shuttingDown) {
        this.expireBatch(batch, "daemon_shutdown");
        return;
      }
      const previous =
        this.store.getWorkerRun(batch.previous.id) ?? batch.previous;
      const followUp = await this.startFollowUpAttempt(
        batch.missionId,
        previous,
        "queued",
        null,
      );
      for (const interventionId of batch.interventionIds) {
        this.finish(batch.missionId, interventionId, {
          outcome: "queued",
          resultingWorkerRunId: followUp,
        });
      }
    } catch {
      // A follow-up refused because the Mission is terminal, aborted, no longer
      // executing, or shutting down can never be applied.
      this.expireBatch(batch, "no_runnable_follow_up");
    } finally {
      this.queued.delete(batch.previous.id);
    }
  }

  private expireBatch(batch: QueuedBatch, _reason: string): void {
    for (const interventionId of batch.interventionIds) {
      const current = this.store.getHumanIntervention(
        batch.missionId,
        interventionId,
      );
      if (!current || current.outcome !== "pending") continue;
      this.finish(batch.missionId, interventionId, { outcome: "expired" });
    }
  }

  private async continueWithFollowUp(
    missionId: string,
    workerRun: WorkerRunRecord,
    interventionId: string,
    outcome: "resumed" | "redispatched",
    checkpointFirst: boolean,
    source: HumanInterventionSource,
  ): Promise<string | null> {
    const reason =
      source === "leader"
        ? `stopped for a Leader message (${outcome})`
        : `stopped for a live user interjection (${outcome})`;
    // A stop-and-resume interjection stops the Harness FIRST and only then
    // commits the quiescent working tree: no concurrent write can race the
    // checkpoint commit, and work written right up to the abort survives. A Git
    // failure here is NEVER folded into a success: the intervention expires, the
    // checkout is preserved, and the caller receives an explicit error.
    let checkpoint: string | null = null;
    try {
      if (checkpointFirst) {
        checkpoint = await this.dispatch.stopAndCheckpoint(
          missionId,
          workerRun.id,
          reason,
        );
      }
    } catch (error) {
      this.finish(missionId, interventionId, { outcome: "expired" });
      const current = this.store.getWorkerRun(workerRun.id) ?? workerRun;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Could not checkpoint Worker Run ${workerRun.id} for stop_and_resume. ` +
          `Its worktree was preserved at ${current.worktreePath ?? "(unknown)"} so no work was discarded: ${detail}`,
      );
    }
    try {
      if (!checkpointFirst) {
        await this.dispatch.cancel(missionId, workerRun.id, reason);
      }
      if (this.shuttingDown) {
        this.finish(missionId, interventionId, { outcome: "expired" });
        return null;
      }
      const previous = this.store.getWorkerRun(workerRun.id) ?? workerRun;
      const followUp = await this.startFollowUpAttempt(
        missionId,
        previous,
        checkpointFirst ? "stop_and_resume" : "cancel_and_redispatch",
        checkpoint,
      );
      this.finish(missionId, interventionId, {
        outcome,
        resultingWorkerRunId: followUp,
      });
      return followUp;
    } catch {
      this.finish(missionId, interventionId, { outcome: "expired" });
      return null;
    }
  }

  /** Starts the Worker Run that carries a queued or resumed interjection. */
  private async startFollowUpAttempt(
    missionId: string,
    previous: WorkerRunRecord,
    strategy: "queued" | "stop_and_resume" | "cancel_and_redispatch",
    checkpoint: string | null,
  ): Promise<string> {
    const mission = this.requireMission(missionId);
    if (mission.state !== "executing" || isTerminalMissionState(mission.state)) {
      throw new Error(`Mission ${missionId} is ${mission.state}, not executing`);
    }
    const task = this.requireTask(previous.taskId);
    const changeSet = this.store.getChangeSetByWorkerRun(previous.id);
    const baseCommit = previous.baseCommit ?? changeSet?.baseCommit ?? null;

    let followUp: WorkerFollowUp;
    if (strategy === "cancel_and_redispatch") {
      // A fresh attempt from project HEAD: attempt 1's partial work is discarded
      // with its worktree and the Task objective carries the interjection.
      followUp = {
        mode: "fresh",
        nativeSessionId: null,
        startPoint: null,
        baseCommit: null,
        fromHarness: previous.harnessId,
        handoffReason: null,
      };
    } else {
      const adapter = this.adapters.find(previous.harnessId);
      const canResume =
        (adapter?.descriptor.capabilities.sessionResume ?? false) &&
        previous.nativeSessionId !== null;
      const startPoint =
        strategy === "stop_and_resume"
          ? checkpoint ?? changeSet?.headCommit ?? baseCommit
          : changeSet?.headCommit ?? baseCommit;
      followUp = {
        mode: canResume ? "native_resume" : "handoff",
        nativeSessionId: canResume ? previous.nativeSessionId : null,
        startPoint,
        // Keep the ORIGINAL base so the follow-up ChangeSet includes attempt 1.
        baseCommit,
        fromHarness: previous.harnessId,
        handoffReason: canResume ? null : "resume_unavailable",
        // A checkpointed attempt's branch is superseded by this follow-up and is
        // reclaimed only once the new checkout exists.
        ...(checkpoint !== null ? { supersededBranch: previous.branch } : {}),
      };
    }

    const view = await this.dispatch.dispatch(
      missionId,
      {
        taskId: task.id,
        objective: task.objective,
        acceptanceCriteria: task.acceptanceCriteria,
        writeScope: task.writeScope,
        dependsOn: task.dependsOn,
        agentId: previous.agentId,
        harnessId: previous.harnessId,
      },
      null,
      followUp,
    );
    return view.workerRunId;
  }

  /**
   * Human control of one in-flight Worker Run (ADR-0012). A `pause` is only
   * offered when the target Harness declares `gracefulCancel`: the Daemon stops
   * the attempt at a checkpoint that preserves its worktree, and refuses to
   * pretend a Harness supports pausing when it does not. A `cancel` stops the
   * attempt outright.
   */
  async control(
    missionId: string,
    workerRunId: string,
    input: WorkerRunControlInput,
  ): Promise<WorkerRunControlResult> {
    this.requireMission(missionId);
    const workerRun = this.store.getWorkerRun(workerRunId);
    if (!workerRun || workerRun.missionId !== missionId) {
      throw new WorkerRunNotFoundError(workerRunId);
    }
    const adapter = this.adapters.find(workerRun.harnessId);
    const graceful = adapter?.descriptor.capabilities.gracefulCancel ?? false;
    const action: WorkerRunControlAction = input.action;
    if (action === "pause") {
      if (!graceful) {
        throw new UnsupportedHarnessCapabilityError(
          workerRun.harnessId,
          "gracefulCancel",
        );
      }
      if (!isInflightWorkerRunState(workerRun.state)) {
        return {
          action,
          workerRun: this.dispatch.view(missionId, workerRunId),
          applied: false,
          checkpointCommit: null,
          graceful,
        };
      }
      const checkpointCommit = await this.dispatch.stopAndCheckpoint(
        missionId,
        workerRunId,
        input.reason ?? "paused by the user",
        // A pause exists so the human can inspect the work: keep the committed
        // checkpoint checkout (and its branch) instead of releasing it.
        { keepWorktree: true },
      );
      const settled = this.dispatch.view(missionId, workerRunId);
      return {
        action,
        workerRun: settled,
        // A `pending` attempt that never got an active handle was not stopped by
        // this call: reporting `applied: true` would claim a pause that never
        // happened.
        applied: !isInflightWorkerRunState(settled.state),
        checkpointCommit,
        graceful,
      };
    }
    const cancelled = await this.dispatch.cancel(
      missionId,
      workerRunId,
      input.reason ?? "cancelled by the user",
    );
    return {
      action,
      workerRun: cancelled.workerRun,
      applied: cancelled.cancelled,
      checkpointCommit: null,
      graceful,
    };
  }

  private finish(
    missionId: string,
    interventionId: string,
    update: {
      outcome: HumanInterventionRecord["outcome"];
      resultingWorkerRunId?: string | null;
      leaderNotified?: boolean;
      strategy?: HumanInterventionStrategy;
      leaderSyncDelivered?: boolean;
    },
  ): HumanInterventionRecord {
    return this.commit(missionId, (append) => {
      const intervention = this.store.updateHumanIntervention(
        missionId,
        interventionId,
        {
          outcome: update.outcome,
          ...(update.resultingWorkerRunId !== undefined
            ? { resultingWorkerRunId: update.resultingWorkerRunId }
            : {}),
          ...(update.leaderNotified !== undefined
            ? { leaderNotified: update.leaderNotified }
            : {}),
          ...(update.strategy !== undefined
            ? { strategy: update.strategy }
            : {}),
          ...(update.leaderSyncDelivered !== undefined
            ? { leaderSyncDelivered: update.leaderSyncDelivered }
            : {}),
        },
      );
      append("human.intervention.applied", {
        interventionId,
        outcome: intervention.outcome,
        resultingWorkerRunId: intervention.resultingWorkerRunId,
        strategy: intervention.strategy,
      });
      return intervention;
    });
  }

  private requireMission(missionId: string): MissionRecord {
    const mission = this.store.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);
    return mission;
  }

  private requireTask(taskId: string): TaskRecord {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return task;
  }

  private commit<T>(
    missionId: string,
    apply: (
      append: (type: MissionEventType, payload: Record<string, unknown>) => void,
    ) => T,
  ): T {
    const { result, events } = this.store.withTransaction(() => {
      const appended: ReturnType<RuntimeStore["appendEvent"]>[] = [];
      const value = apply((type, payload) => {
        appended.push(this.store.appendEvent({ missionId, type, payload }));
      });
      return { result: value, events: appended };
    });
    for (const event of events) this.bus.publish(event);
    return result;
  }
}

/** The durable synchronization notice handed to the Mission's Leader Session. */
export function leaderSyncNotice(
  mission: MissionRecord,
  workerRun: WorkerRunRecord,
  message: string,
  source: HumanInterventionSource = "user",
): string {
  if (source === "leader") {
    return [
      `[Leader follow-up] Leader instruction for Worker Run ${workerRun.id} (Task ${workerRun.taskId}) on Mission ${mission.id}.`,
      `Leader message: ${message}`,
      "Reassess sibling Tasks and the dispatch plan in light of this instruction; do not restart Tasks that already completed.",
    ].join("\n");
  }
  return [
    `[Leader synchronization] Human intervention in Worker Run ${workerRun.id} (Task ${workerRun.taskId}) on Mission ${mission.id}.`,
    `User message: ${message}`,
    "Reassess sibling Tasks and the dispatch plan in light of this instruction; do not restart Tasks that already completed.",
  ].join("\n");
}
