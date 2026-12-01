import { randomUUID } from "node:crypto";
import {
  isInflightWorkerRunState,
  type HarnessCapabilities,
  type HarnessInterjection,
  type HumanInterventionRecord,
  type HumanInterventionStrategy,
  type MissionEventType,
  type MissionRecord,
  type TaskRecord,
  type WorkerMessageResult,
  type WorkerRunRecord,
} from "@kuro/core";
import type { MissionEventBus } from "../eventBus.ts";
import type { LeaderInterjectionChannels } from "../harness/liveChannel.ts";
import type { HarnessAdapterRegistry } from "../harness/registry.ts";
import type { RuntimeStore } from "../store.ts";
import type { WorkerDispatchService } from "./dispatch.ts";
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

/**
 * Live Worker Run interjection (ADR-0007, ADR-0008). Every message is recorded
 * as a `HumanIntervention` and a `Friction` signal, synchronized into the
 * Mission's Leader Session, and then applied through the strongest strategy the
 * target Harness actually supports.
 */
export class WorkerInterventionService {
  private readonly store: RuntimeStore;
  private readonly bus: MissionEventBus;
  private readonly dispatch: WorkerDispatchService;
  private readonly adapters: HarnessAdapterRegistry;
  private readonly leaderChannels: LeaderInterjectionChannels;
  private readonly idFactory: () => string;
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

    const { intervention } = this.commit(mission.id, (append) => {
      const notice = leaderSyncNotice(mission, workerRun, message);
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
      // A canonical turn makes the notice part of the transcript every later
      // compile and Handoff Packet replays; the Leader is not the only reader.
      this.store.appendMissionTurn({
        id: this.idFactory(),
        missionId: mission.id,
        role: "user",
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
      });
      append("human.intervention", {
        interventionId: intervention.id,
        workerRunId: workerRun.id,
        taskId: workerRun.taskId,
        message,
        strategy,
      });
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
      return { intervention, notice };
    });

    // The Leader notice is delivered live when a Leader Session of this Mission
    // is running AND its Harness can accept a mid-turn message. Otherwise the
    // durable Brief + turn the commit above wrote is the synchronization path.
    const leaderInterjection: HarnessInterjection = {
      id: intervention.id,
      missionId: mission.id,
      workerRunId: null,
      message: leaderSyncNotice(mission, workerRun, message),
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
        { outcome: "pending", leaderNotified },
      );
      append("leader.synchronized", {
        interventionId: intervention.id,
        workerRunId: workerRun.id,
        taskId: workerRun.taskId,
        deliveredLive: leaderNotified,
        notice: leaderInterjection.message,
      });
      return updated;
    });

    if (strategy === "direct") {
      const delivered = this.dispatch.deliverLiveInterjection(
        workerRun.id,
        {
          id: synced.id,
          missionId: mission.id,
          workerRunId: workerRun.id,
          message,
          createdAt: synced.createdAt,
        },
      );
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
    }

    if (strategy === "queued" || strategy === "direct") {
      this.scheduleContinuation(mission, workerRun, synced.id, "queued");
      return this.result(mission.id, workerRun.id, synced, {
        deliveredLive: false,
        leaderNotified,
      });
    }

    const outcome =
      strategy === "stop_and_resume" ? "resumed" : "redispatched";
    const followUpWorkerRunId = await this.continueWithFollowUp(
      mission.id,
      workerRun,
      synced.id,
      outcome,
    );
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
   * Queued delivery waits for the current attempt to settle, then starts the
   * next attempt. Its objective is rebuilt from the Task plus every recorded
   * intervention, so the message survives the attempt boundary.
   */
  private scheduleContinuation(
    mission: MissionRecord,
    workerRun: WorkerRunRecord,
    interventionId: string,
    outcome: "queued",
  ): void {
    void (async () => {
      try {
        await this.dispatch.waitFor(mission.id, workerRun.id);
        if (this.shuttingDown) return;
        const followUp = await this.startFollowUpAttempt(
          mission.id,
          workerRun,
        );
        this.finish(mission.id, interventionId, {
          outcome,
          resultingWorkerRunId: followUp,
        });
      } catch {
        // The current attempt's own terminal row already records why no
        // follow-up could start; the intervention stays visibly pending.
      }
    })();
  }

  private async continueWithFollowUp(
    missionId: string,
    workerRun: WorkerRunRecord,
    interventionId: string,
    outcome: "resumed" | "redispatched",
  ): Promise<string | null> {
    try {
      await this.dispatch.cancel(
        missionId,
        workerRun.id,
        `stopped for a live user interjection (${outcome})`,
      );
      if (this.shuttingDown) return null;
      const followUp = await this.startFollowUpAttempt(missionId, workerRun);
      this.finish(missionId, interventionId, {
        outcome,
        resultingWorkerRunId: followUp,
      });
      return followUp;
    } catch {
      return null;
    }
  }

  /** Starts the Worker Run that carries a queued or resumed interjection. */
  private async startFollowUpAttempt(
    missionId: string,
    previous: WorkerRunRecord,
  ): Promise<string> {
    const mission = this.requireMission(missionId);
    if (mission.state !== "executing") {
      throw new Error(`Mission ${missionId} is ${mission.state}, not executing`);
    }
    const task = this.requireTask(previous.taskId);
    const view = await this.dispatch.dispatch(missionId, {
      taskId: task.id,
      objective: task.objective,
      acceptanceCriteria: task.acceptanceCriteria,
      writeScope: task.writeScope,
      dependsOn: task.dependsOn,
      agentId: previous.agentId,
      harnessId: previous.harnessId,
    });
    return view.workerRunId;
  }

  private finish(
    missionId: string,
    interventionId: string,
    update: {
      outcome: HumanInterventionRecord["outcome"];
      resultingWorkerRunId?: string | null;
      leaderNotified?: boolean;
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
        },
      );
      append("human.intervention.applied", {
        interventionId,
        outcome: intervention.outcome,
        resultingWorkerRunId: intervention.resultingWorkerRunId,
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
): string {
  return [
    `[Leader synchronization] Human intervention in Worker Run ${workerRun.id} (Task ${workerRun.taskId}) on Mission ${mission.id}.`,
    `User message: ${message}`,
    "Reassess sibling Tasks and the dispatch plan in light of this instruction; do not restart Tasks that already completed.",
  ].join("\n");
}
