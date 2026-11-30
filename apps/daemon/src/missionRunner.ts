import { randomUUID } from "node:crypto";
import {
  isInflightMissionState,
  isInflightTaskState,
  isInflightWorkerRunState,
  type AgentDefinition,
  type HarnessAdapter,
  type HarnessRunRequest,
  type MissionDetail,
  type MissionEvent,
  type MissionEventType,
  type MissionRecord,
  type ProjectBinding,
  type StartMissionInput,
  type TaskRecord,
  type TaskState,
  type WorkerRunRecord,
} from "@kuro/core";
import type { MissionEventBus } from "./eventBus.ts";
import type { HarnessAdapterRegistry } from "./harness/registry.ts";
import { UnknownAgentError, type HomeRepo } from "./homeRepo.ts";
import type { MissionContextService } from "./missionContext.ts";
import type { RuntimeStore } from "./store.ts";

export class HarnessUnavailableError extends Error {
  readonly harnessId: string;

  constructor(harnessId: string) {
    super(`Harness is not installed or has no adapter: ${harnessId}`);
    this.name = "HarnessUnavailableError";
    this.harnessId = harnessId;
  }
}

export class MissionExecutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissionExecutionError";
  }
}

export class UnsupportedSquadError extends Error {
  readonly projectId: string;

  constructor(projectId: string) {
    super(
      `Project ${projectId} is not bound to a Solo Squad; Ticket #2 executes single-turn Solo Missions only`,
    );
    this.name = "UnsupportedSquadError";
    this.projectId = projectId;
  }
}

/** The Daemon is draining, so no new Mission may be admitted. */
export class DaemonShuttingDownError extends Error {
  constructor() {
    super("Daemon is shutting down and no longer accepts Missions");
    this.name = "DaemonShuttingDownError";
  }
}

export interface MissionRunnerOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  adapters: HarnessAdapterRegistry;
  bus: MissionEventBus;
  context: MissionContextService;
  idFactory?: () => string;
  now?: () => Date;
}

/** Worker Runs that a terminated Mission must still settle. */
function inFlightWorkerRuns(
  detail: MissionDetail,
): WorkerRunRecord[] {
  return detail.workerRuns.filter((workerRun) =>
    isInflightWorkerRunState(workerRun.state),
  );
}

/** Tasks that a terminated Mission must still settle. */
function inFlightTasks(detail: MissionDetail): TaskRecord[] {
  return detail.tasks.filter((task) => isInflightTaskState(task.state));
}

/** The terminal state a Mission is being settled into, with its reason. */
type MissionTermination =
  | { state: "completed"; summary: string | undefined }
  | { state: "failed"; reason: string };

/**
 * Authoritative Mission execution (ADR-0007): the Daemon owns state transitions,
 * persistence, and event fan-out while the Harness adapter only streams output.
 */
export class MissionRunner {
  private readonly store: RuntimeStore;
  private readonly homeRepo: HomeRepo;
  private readonly adapters: HarnessAdapterRegistry;
  private readonly bus: MissionEventBus;
  private readonly context: MissionContextService;
  private readonly idFactory: () => string;
  private readonly now: () => Date;
  private readonly executions = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  private shuttingDown = false;

  constructor(options: MissionRunnerOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.adapters = options.adapters;
    this.bus = options.bus;
    this.context = options.context;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Closes admission for good. Called before the drain so no `start()` that is
   * still awaiting the Home Repo can register a Worker Run after shutdown began.
   */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  async start(input: StartMissionInput): Promise<MissionRecord> {
    this.assertAdmitting();
    const project = await this.homeRepo.requireProject(input.projectId);
    const agent = await this.homeRepo.findAgent(project.leader);
    if (!agent) throw new UnknownAgentError(project.leader);
    // Re-checked after the awaits above: shutdown may have begun while the Home
    // Repo was being read, and a late admission would outlive the drain.
    this.assertAdmitting();

    const mission = this.store.createMission({
      id: this.idFactory(),
      projectId: project.id,
      objective: input.objective,
      mode: project.mode,
      squadId: project.squad,
      leaderAgentId: project.leader,
    });
    this.record(mission.id, "mission.created", {
      projectId: project.id,
      objective: mission.objective,
      mode: mission.mode,
    });
    this.context.ensureBrief(mission);

    const execution = this.execute(mission, project, agent).catch(() => {
      // execute() records every failure; this guard prevents unhandled rejections.
    });
    this.executions.set(mission.id, execution);
    void execution.finally(() => this.executions.delete(mission.id));

    return mission;
  }

  async settledAll(): Promise<void> {
    await Promise.allSettled([...this.executions.values()]);
  }

  abortAll(reason = "Daemon stopped while the Mission was in flight"): void {
    for (const controller of this.controllers.values()) {
      controller.abort(reason);
    }
  }

  private assertAdmitting(): void {
    if (this.shuttingDown) throw new DaemonShuttingDownError();
  }

  private async execute(
    created: MissionRecord,
    project: ProjectBinding,
    agent: AgentDefinition,
  ): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(created.id, controller);
    let userTurnId: string | null = null;
    let contextSnapshotId: string | null = null;

    try {
      const squad = await this.homeRepo.findSquad(project.squad);
      if (project.mode !== "solo" || !squad || squad.members.length > 0) {
        throw new UnsupportedSquadError(project.id);
      }

      this.transition(created.id, "planning");
      const task = this.store.createTask({
        id: this.idFactory(),
        missionId: created.id,
        objective: created.objective,
      });
      this.record(created.id, "task.created", {
        taskId: task.id,
        objective: task.objective,
        state: task.state,
      });

      this.transition(created.id, "executing");

      const adapter = this.adapters.find(agent.harness);
      if (!adapter) throw new HarnessUnavailableError(agent.harness);

      const workerRun = this.store.createWorkerRun({
        id: this.idFactory(),
        missionId: created.id,
        taskId: task.id,
        agentId: agent.id,
        harnessId: agent.harness,
      });
      this.record(created.id, "worker_run.started", {
        workerRunId: workerRun.id,
        taskId: task.id,
        agentId: agent.id,
        harnessId: agent.harness,
      });

      // The canonical transcript exists before the Harness is invoked, so even
      // a broken run leaves an inspectable user turn behind.
      const userTurn = this.store.appendMissionTurn({
        id: this.idFactory(),
        missionId: created.id,
        role: "user",
        content: created.objective,
        harnessId: agent.harness,
        resumeMode: "fresh",
      });
      userTurnId = userTurn.id;
      this.context.extractPins(created, created.objective, userTurn.id);

      const prepared = await this.context.prepare({
        mission: created,
        project,
        agent,
        objective: created.objective,
        scope: "worker_run",
        turnId: userTurn.id,
        workerRunId: workerRun.id,
        mode: "fresh",
        handoff: null,
        excludeTurnId: userTurn.id,
      });
      contextSnapshotId = prepared.snapshot.id;

      const request: HarnessRunRequest = {
        missionId: created.id,
        taskId: task.id,
        workerRunId: workerRun.id,
        projectId: project.id,
        projectPath: project.path,
        agentId: agent.id,
        agentRole: agent.role,
        agentInstructions: agent.instructions,
        harnessId: agent.harness,
        objective: created.objective,
        contextPrompt: prepared.compiled.prompt,
        continuity: {
          mode: "fresh",
          nativeSessionId: null,
          handoffPacketId: null,
          turnIndex: userTurn.turnIndex,
          reason: null,
        },
      };

      const result = await this.consume(adapter, request, controller.signal);
      this.store.appendMissionTurn({
        id: this.idFactory(),
        missionId: created.id,
        role: "assistant",
        content:
          result.output.trim() ||
          result.summary ||
          "(the Harness produced no output)",
        harnessId: agent.harness,
        nativeSessionId: result.sessionId,
        resumeMode: "fresh",
        contextSnapshotId,
      });
    } catch (error) {
      if (userTurnId !== null) {
        const message = error instanceof Error ? error.message : String(error);
        try {
          this.store.appendMissionTurn({
            id: this.idFactory(),
            missionId: created.id,
            role: "assistant",
            content: `[failed] ${message}`,
            harnessId: agent.harness,
            resumeMode: "fresh",
            contextSnapshotId,
          });
        } catch {
          // The terminal failure below is the authoritative record.
        }
      }
      this.fail(created.id, error);
    } finally {
      this.controllers.delete(created.id);
    }
  }

  private async consume(
    adapter: HarnessAdapter,
    request: HarnessRunRequest,
    signal: AbortSignal,
  ): Promise<{ output: string; summary: string | undefined; sessionId: string | null }> {
    let terminal = false;
    let output = "";
    let summary: string | undefined;
    let sessionId: string | null = null;

    for await (const event of adapter.run(request, signal)) {
      switch (event.type) {
        case "output":
          output += event.text;
          this.record(request.missionId, "harness.output", {
            workerRunId: request.workerRunId,
            text: event.text,
          });
          break;
        case "tool":
          this.record(request.missionId, "harness.tool", {
            workerRunId: request.workerRunId,
            tool: event.tool,
            label: event.label,
            status: event.status,
          });
          break;
        case "token_usage":
          this.record(request.missionId, "harness.token_usage", {
            workerRunId: request.workerRunId,
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
          });
          break;
        case "session_started":
          // A native session handle is a cache, never the canonical history.
          sessionId = event.sessionId;
          this.store.upsertHarnessSession({
            missionId: request.missionId,
            harnessId: request.harnessId,
            sessionId: event.sessionId,
          });
          break;
        case "failed":
          throw new MissionExecutionError(event.reason);
        case "completed": {
          summary = event.summary;
          this.complete(request.missionId, event.summary);
          terminal = true;
          break;
        }
      }
      if (terminal) break;
    }

    if (!terminal) {
      throw new MissionExecutionError(
        `Harness ${request.harnessId} ended without a terminal event`,
      );
    }
    return { output, summary, sessionId };
  }

  /**
   * Completes every still-inflight Task, Worker Run, and the Mission itself.
   * Row state is read inside the transaction instead of from execution-local
   * memory, so a rolled-back completion can never leave the runner believing a
   * Task or Worker Run is already terminal.
   */
  private complete(missionId: string, summary: string | undefined): void {
    this.settleMission(missionId, { state: "completed", summary });
  }

  /**
   * Fails the Mission together with every Task and Worker Run SQLite still
   * reports as in flight. The failure therefore survives a rolled-back
   * completion: the authoritative rows, not stale execution memory, decide what
   * still needs a terminal state.
   */
  private fail(missionId: string, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    try {
      this.settleMission(missionId, { state: "failed", reason });
    } catch {
      // Failure reporting is best-effort; the original error is already lost
      // only if the store itself is gone (simulated crash/corruption).
    }
  }

  /**
   * Settles a Mission, its Tasks, and its Worker Runs into one terminal state.
   * Completion and failure differ only in the state and reason they record, so
   * the iteration order over the authoritative rows cannot drift between them.
   */
  private settleMission(
    missionId: string,
    termination: MissionTermination,
  ): void {
    this.commitTerminal(missionId, (append) => {
      const detail = this.store.getMissionDetail(missionId);
      if (!detail) return;
      for (const workerRun of inFlightWorkerRuns(detail)) {
        if (termination.state === "completed") {
          this.store.updateWorkerRunState(workerRun.id, "completed");
          append("worker_run.completed", {
            workerRunId: workerRun.id,
            summary: termination.summary ?? null,
          });
        } else {
          this.store.updateWorkerRunState(workerRun.id, "failed", {
            failureReason: termination.reason,
          });
          append("worker_run.failed", {
            workerRunId: workerRun.id,
            reason: termination.reason,
          });
        }
      }
      for (const task of inFlightTasks(detail)) {
        this.settleTask(task, termination.state, append);
      }
      if (!isInflightMissionState(detail.mission.state)) return;
      if (termination.state === "completed") {
        const after = this.store.updateMissionState(missionId, "completed", {
          completedAt: this.now().toISOString(),
        });
        append("mission.state_changed", {
          from: detail.mission.state,
          to: after.state,
        });
        append("mission.completed", { summary: termination.summary ?? null });
        return;
      }
      this.store.updateMissionState(missionId, "failed", {
        failureReason: termination.reason,
      });
      append("mission.failed", { reason: termination.reason });
    });
  }

  /**
   * Applies a terminal Task state and records the event that describes it, so
   * `complete()` and `fail()` cannot drift apart in what they persist.
   */
  private settleTask(
    task: TaskRecord,
    to: TaskState,
    append: (type: MissionEventType, payload: Record<string, unknown>) => void,
  ): void {
    const updated = this.store.updateTaskState(task.id, to);
    append("task.state_changed", {
      taskId: task.id,
      from: task.state,
      to: updated.state,
    });
  }

  /**
   * Applies a terminal Mission/Task/Worker Run transition and every event that
   * describes it inside one SQLite transaction (ADR-0009), then publishes the
   * committed events. A crash therefore cannot leave a terminal Mission without
   * its terminal event, and the bus never fans out an uncommitted event.
   */
  private commitTerminal(
    missionId: string,
    apply: (
      append: (
        type: MissionEventType,
        payload: Record<string, unknown>,
      ) => void,
    ) => void,
  ): void {
    const committed = this.store.withTransaction(() => {
      const appended: MissionEvent[] = [];
      apply((type, payload) => {
        appended.push(this.store.appendEvent({ missionId, type, payload }));
      });
      return appended;
    });
    for (const event of committed) this.bus.publish(event);
  }

  private transition(
    missionId: string,
    to: MissionRecord["state"],
    options: { failureReason?: string | null; completedAt?: string | null } = {},
  ): MissionRecord {
    const before = this.store.getMission(missionId);
    if (!before) throw new Error(`Mission not found: ${missionId}`);
    const after = this.store.updateMissionState(missionId, to, options);
    this.record(missionId, "mission.state_changed", {
      from: before.state,
      to: after.state,
    });
    return after;
  }

  private record(
    missionId: string,
    type: Parameters<RuntimeStore["appendEvent"]>[0]["type"],
    payload: Record<string, unknown>,
  ): void {
    const event = this.store.appendEvent({ missionId, type, payload });
    this.bus.publish(event);
  }
}
