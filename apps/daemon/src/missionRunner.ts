import { randomUUID } from "node:crypto";
import {
  isInflightMissionState,
  type AgentDefinition,
  type HarnessAdapter,
  type HarnessRunRequest,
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

export interface MissionRunnerOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  adapters: HarnessAdapterRegistry;
  bus: MissionEventBus;
  idFactory?: () => string;
  now?: () => Date;
}

interface ExecutionState {
  task?: TaskRecord;
  workerRun?: WorkerRunRecord;
}

/**
 * Authoritative Mission execution (ADR-0007): the Daemon owns state transitions,
 * persistence, and event fan-out while the Harness adapter only streams output.
 */
export class MissionRunner {
  private readonly store: RuntimeStore;
  private readonly homeRepo: HomeRepo;
  private readonly adapters: HarnessAdapterRegistry;
  private readonly bus: MissionEventBus;
  private readonly idFactory: () => string;
  private readonly now: () => Date;
  private readonly executions = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(options: MissionRunnerOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.adapters = options.adapters;
    this.bus = options.bus;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date());
  }

  async start(input: StartMissionInput): Promise<MissionRecord> {
    const project = await this.homeRepo.requireProject(input.projectId);
    const agent = await this.homeRepo.findAgent(project.leader);
    if (!agent) throw new UnknownAgentError(project.leader);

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

  private async execute(
    created: MissionRecord,
    project: ProjectBinding,
    agent: AgentDefinition,
  ): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(created.id, controller);
    const state: ExecutionState = {};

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
      state.task = task;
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
      state.workerRun = workerRun;
      this.record(created.id, "worker_run.started", {
        workerRunId: workerRun.id,
        taskId: task.id,
        agentId: agent.id,
        harnessId: agent.harness,
      });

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
      };

      await this.consume(adapter, request, controller.signal, state);
    } catch (error) {
      this.fail(created.id, state, error);
    } finally {
      this.controllers.delete(created.id);
    }
  }

  private async consume(
    adapter: HarnessAdapter,
    request: HarnessRunRequest,
    signal: AbortSignal,
    state: ExecutionState,
  ): Promise<void> {
    let terminal = false;

    for await (const event of adapter.run(request, signal)) {
      switch (event.type) {
        case "output":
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
        case "failed":
          throw new MissionExecutionError(event.reason);
        case "completed": {
          this.complete(request.missionId, state, event.summary);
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
  }

  private complete(
    missionId: string,
    state: ExecutionState,
    summary: string | undefined,
  ): void {
    const { task, workerRun } = state;
    if (workerRun) {
      state.workerRun = this.store.updateWorkerRunState(
        workerRun.id,
        "completed",
      );
      this.record(missionId, "worker_run.completed", {
        workerRunId: workerRun.id,
        summary: summary ?? null,
      });
    }
    this.transitionTask(missionId, state, "completed");
    this.transition(missionId, "completed", {
      completedAt: this.now().toISOString(),
    });
    this.record(missionId, "mission.completed", { summary: summary ?? null });
  }

  private fail(
    missionId: string,
    state: ExecutionState,
    error: unknown,
  ): void {
    const reason = error instanceof Error ? error.message : String(error);
    try {
      const mission = this.store.getMission(missionId);
      if (!mission) return;

      const { workerRun } = state;
      if (workerRun && workerRun.state === "running") {
        state.workerRun = this.store.updateWorkerRunState(
          workerRun.id,
          "failed",
          { failureReason: reason },
        );
        this.record(missionId, "worker_run.failed", {
          workerRunId: workerRun.id,
          reason,
        });
      }
      this.transitionTask(missionId, state, "failed", ["pending", "running"]);
      if (isInflightMissionState(mission.state)) {
        this.store.updateMissionState(missionId, "failed", {
          failureReason: reason,
        });
        this.record(missionId, "mission.failed", { reason });
      }
    } catch {
      // Failure reporting is best-effort; the original error is already lost
      // only if the store itself is gone (simulated crash/corruption).
    }
  }

  private transitionTask(
    missionId: string,
    state: ExecutionState,
    to: TaskState,
    onlyFrom?: readonly TaskState[],
  ): void {
    const task = state.task;
    if (!task) return;
    if (onlyFrom && !onlyFrom.includes(task.state)) return;
    const updated = this.store.updateTaskState(task.id, to);
    this.record(missionId, "task.state_changed", {
      taskId: task.id,
      from: task.state,
      to: updated.state,
    });
    state.task = updated;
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
