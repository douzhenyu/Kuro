import { randomUUID } from "node:crypto";
import {
  isTerminalMissionState,
  type ArtifactInspectInput,
  type ArtifactInspectResult,
  type CommanderSquadMember,
  type HarnessAdapter,
  type HarnessRunRequest,
  type MissionRecord,
  type ProjectBinding,
  type SquadListResult,
  type TaskRecord,
  type WorkerCancelResult,
  type WorkerRunRecord,
  type WorkerRunView,
  type WorkerStatusResult,
  type AgentDefinition,
  type WorkerDispatchInput,
} from "@kuro/core";
import type { MissionEventBus } from "../eventBus.ts";
import { EMPTY_HARNESS_OUTPUT, consumeHarnessStream } from "../harness/consume.ts";
import type { HarnessAdapterRegistry } from "../harness/registry.ts";
import { UnknownAgentError, type HomeRepo } from "../homeRepo.ts";
import type { MissionContextService } from "../missionContext.ts";
import { HarnessUnavailableError } from "../missionRunner.ts";
import type { RuntimeStore } from "../store.ts";
import type { WorktreeManager, WorktreeProvision } from "./worktree.ts";
import { WorktreeSetupError } from "./worktree.ts";

/** A Commander call named a record that belongs to another Mission. */
export class CommanderScopeError extends Error {
  readonly missionId: string;
  readonly detail: string;

  constructor(missionId: string, detail: string) {
    super(`Commander scope violation for Mission ${missionId}: ${detail}`);
    this.name = "CommanderScopeError";
    this.missionId = missionId;
    this.detail = detail;
  }
}

export class WorkerRunNotFoundError extends Error {
  readonly workerRunId: string;

  constructor(workerRunId: string) {
    super(`Worker Run not found: ${workerRunId}`);
    this.name = "WorkerRunNotFoundError";
    this.workerRunId = workerRunId;
  }
}

export class ChangeSetNotFoundError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super(`ChangeSet not found: ${detail}`);
    this.name = "ChangeSetNotFoundError";
    this.detail = detail;
  }
}

export interface WorkerDispatchServiceOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  adapters: HarnessAdapterRegistry;
  bus: MissionEventBus;
  context: MissionContextService;
  worktrees: WorktreeManager;
  idFactory?: () => string;
  now?: () => Date;
  /** Wall-clock bound applied when `worker_dispatch` omits `timeoutMs`. */
  defaultTimeoutMs?: number;
}

interface ActiveRun {
  missionId: string;
  controller: AbortController;
  promise: Promise<WorkerRunRecord>;
  cancelReason: string | null;
  timedOut: boolean;
  summary: string | null;
}

const DEFAULT_WORKER_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Executes Mission-scoped Worker Runs under Daemon control (ADR-0007): it owns
 * Task/Worker Run attempts, isolated worktrees, ChangeSets, cancellation, and
 * structured Friction. Harnesses only stream output through their adapter.
 */
export class WorkerDispatchService {
  private readonly store: RuntimeStore;
  private readonly homeRepo: HomeRepo;
  private readonly adapters: HarnessAdapterRegistry;
  private readonly bus: MissionEventBus;
  private readonly context: MissionContextService;
  private readonly worktrees: WorktreeManager;
  private readonly idFactory: () => string;
  private readonly defaultTimeoutMs: number;
  private readonly active = new Map<string, ActiveRun>();
  private shuttingDown = false;

  constructor(options: WorkerDispatchServiceOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.adapters = options.adapters;
    this.bus = options.bus;
    this.context = options.context;
    this.worktrees = options.worktrees;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  }

  /** Closes admission for good; the Daemon calls this before draining. */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  /**
   * Creates (or retries under) a Task and starts exactly one new Worker Run
   * attempt. The call returns as soon as the attempt is registered; the Leader
   * observes progress through `worker_status`.
   */
  async dispatch(
    missionId: string,
    input: WorkerDispatchInput,
  ): Promise<WorkerRunView> {
    if (this.shuttingDown) {
      throw new Error("Daemon is shutting down and no longer accepts Worker Runs");
    }
    const mission = this.requireMission(missionId);
    if (isTerminalMissionState(mission.state)) {
      throw new Error(
        `Mission ${missionId} is ${mission.state} and cannot accept new Worker Runs`,
      );
    }
    const project = await this.homeRepo.requireProject(mission.projectId);

    const task = input.taskId
      ? this.requireTask(missionId, input.taskId)
      : this.createTask(missionId, input);

    const agentId = input.agentId ?? mission.leaderAgentId;
    const agent = await this.homeRepo.findAgent(agentId);
    if (!agent) throw new UnknownAgentError(agentId);
    const harnessId = input.harnessId ?? agent.harness;
    const adapter = this.adapters.find(harnessId);
    if (!adapter) throw new HarnessUnavailableError(harnessId);

    const attempt = this.store.listWorkerRunsForTask(task.id).length + 1;
    this.transitionTask(task, "running");

    const workerRun = this.store.createWorkerRun({
      id: this.idFactory(),
      missionId,
      taskId: task.id,
      agentId: agent.id,
      harnessId,
      attempt,
    });
    this.record(missionId, "worker_run.started", {
      workerRunId: workerRun.id,
      taskId: task.id,
      attempt,
      agentId: agent.id,
      harnessId,
    });

    const controller = new AbortController();
    const handle: ActiveRun = {
      missionId,
      controller,
      cancelReason: null,
      timedOut: false,
      summary: null,
      promise: Promise.resolve(workerRun),
    };
    this.active.set(workerRun.id, handle);
    handle.promise = this.execute({
      mission,
      project,
      task,
      agent,
      harnessId,
      adapter,
      workerRun,
      timeoutMs: input.timeoutMs ?? this.defaultTimeoutMs,
      handle,
    }).finally(() => {
      this.active.delete(workerRun.id);
    });

    return this.view(missionId, workerRun);
  }

  async status(missionId: string, workerRunId: string): Promise<WorkerStatusResult> {
    const workerRun = this.requireWorkerRun(missionId, workerRunId);
    return {
      workerRun: await this.view(missionId, workerRun),
      changeSet: this.store.getChangeSetByWorkerRun(workerRun.id),
      friction: this.store.listFrictionForWorkerRun(workerRun.id),
    };
  }

  /**
   * Cancels one Run and waits for its child process and worktree to be released,
   * so the returned status is the authoritative terminal one.
   */
  async cancel(
    missionId: string,
    workerRunId: string,
    reason = "cancelled by the Leader",
  ): Promise<WorkerCancelResult> {
    const workerRun = this.requireWorkerRun(missionId, workerRunId);
    const handle = this.active.get(workerRun.id);
    if (!handle) {
      return { workerRun: await this.view(missionId, workerRun), cancelled: false };
    }
    handle.cancelReason = reason;
    handle.controller.abort(reason);
    await handle.promise.catch(() => {
      // The Run's terminal row is the authoritative outcome.
    });
    return {
      workerRun: await this.view(
        missionId,
        this.requireWorkerRun(missionId, workerRunId),
      ),
      cancelled: true,
    };
  }

  /** Resolves once every Run the Mission started has settled. */
  async settled(missionId: string): Promise<void> {
    const pending = [...this.active.values()]
      .filter((handle) => handle.missionId === missionId)
      .map((handle) => handle.promise);
    await Promise.allSettled(pending);
  }

  async settledAll(): Promise<void> {
    await Promise.allSettled([...this.active.values()].map((handle) => handle.promise));
  }

  abortAll(reason = "Daemon stopped while the Worker Run was in flight"): void {
    this.shuttingDown = true;
    for (const handle of this.active.values()) {
      handle.cancelReason ??= reason;
      handle.controller.abort(reason);
    }
  }

  /** Aborts every Run one Mission started, without closing overall admission. */
  abortMission(missionId: string, reason: string): void {
    for (const handle of this.active.values()) {
      if (handle.missionId !== missionId) continue;
      handle.cancelReason ??= reason;
      handle.controller.abort(reason);
    }
  }

  inspect(missionId: string, input: ArtifactInspectInput): ArtifactInspectResult {
    const changeSet = input.changeSetId
      ? this.store.getChangeSet(missionId, input.changeSetId)
      : this.store.getChangeSetByWorkerRun(
          this.requireWorkerRun(missionId, input.workerRunId ?? "").id,
        );
    if (!changeSet) {
      throw new ChangeSetNotFoundError(
        input.changeSetId ?? input.workerRunId ?? "unknown",
      );
    }
    return { missionId, changeSet };
  }

  async squadList(missionId: string): Promise<SquadListResult> {
    const mission = this.requireMission(missionId);
    const project = await this.homeRepo.requireProject(mission.projectId);
    const squad = await this.homeRepo.findSquad(mission.squadId);
    if (!squad) throw new Error(`Unknown Squad in Home Repo: ${mission.squadId}`);

    const agentIds = [...new Set([squad.leader, ...squad.members])];
    const members: CommanderSquadMember[] = [];
    for (const agentId of agentIds) {
      const agent = await this.homeRepo.findAgent(agentId);
      if (!agent) throw new UnknownAgentError(agentId);
      members.push({
        agentId: agent.id,
        name: agent.name,
        role: agent.role,
        harnessId: agent.harness,
        permissionMode: agent.permissionMode,
        isLeader: agent.id === squad.leader,
      });
    }
    return {
      missionId: mission.id,
      missionObjective: mission.objective,
      missionState: mission.state,
      projectId: project.id,
      squadId: squad.id,
      squadName: squad.name,
      leaderAgentId: squad.leader,
      members,
    };
  }

  private async execute(input: {
    mission: MissionRecord;
    project: ProjectBinding;
    task: TaskRecord;
    agent: AgentDefinition;
    harnessId: HarnessRunRequest["harnessId"];
    adapter: HarnessAdapter;
    workerRun: WorkerRunRecord;
    timeoutMs: number;
    handle: ActiveRun;
  }): Promise<WorkerRunRecord> {
    const { mission, project, task, agent, harnessId, adapter, workerRun } =
      input;
    const writable = agent.permissionMode === "workspace-write";
    let provision: WorktreeProvision | null = null;
    const timer = setTimeout(() => {
      input.handle.timedOut = true;
      input.handle.controller.abort("Worker Run timed out");
    }, input.timeoutMs);
    timer.unref?.();

    try {
      if (writable) {
        provision = await this.worktrees.provision({
          repoPath: project.path,
          missionId: mission.id,
          workerRunId: workerRun.id,
          agentId: agent.id,
          attempt: workerRun.attempt,
          ...(project.setupHook ? { setupHook: project.setupHook } : {}),
          signal: input.handle.controller.signal,
        });
      }

      const prepared = await this.context.prepare({
        mission,
        project,
        agent,
        objective: buildWorkerObjective(task),
        scope: "worker_run",
        turnId: null,
        workerRunId: workerRun.id,
        mode: "fresh",
        handoff: null,
      });
      this.store.setWorkerRunWorkspace(workerRun.id, {
        contextSnapshotId: prepared.snapshot.id,
        worktreePath: provision?.worktreePath ?? null,
        branch: provision?.branch ?? null,
      });

      const request: HarnessRunRequest = {
        missionId: mission.id,
        taskId: task.id,
        workerRunId: workerRun.id,
        turnId: null,
        projectId: project.id,
        projectPath: provision?.worktreePath ?? project.path,
        agentId: agent.id,
        agentRole: agent.role,
        agentInstructions: agent.instructions,
        harnessId,
        objective: task.objective,
        contextPrompt: prepared.compiled.prompt,
        permissionMode: agent.permissionMode,
        continuity: {
          mode: "fresh",
          nativeSessionId: null,
          handoffPacketId: null,
          turnIndex: 0,
          reason: null,
        },
      };

      const outcome = await consumeHarnessStream({
        adapter,
        request,
        store: this.store,
        signal: input.handle.controller.signal,
        eventScope: {
          workerRunId: workerRun.id,
          taskId: task.id,
          attempt: workerRun.attempt,
          agentId: agent.id,
        },
        record: (missionId, type, payload) =>
          this.record(missionId, type, payload),
      }).finally(() => clearTimeout(timer));

      if (input.handle.timedOut) {
        return this.failAttempt({
          missionId: mission.id,
          task,
          workerRun,
          provision,
          repoPath: project.path,
          state: "timed_out",
          kind: "worker_timed_out",
          reason: `Worker Run timed out after ${input.timeoutMs}ms`,
          event: "worker_run.timed_out",
        });
      }
      if (input.handle.controller.signal.aborted) {
        const reason = input.handle.cancelReason ?? "cancelled";
        return this.failAttempt({
          missionId: mission.id,
          task,
          workerRun,
          provision,
          repoPath: project.path,
          state: "cancelled",
          kind: "worker_cancelled",
          reason,
          event: "worker_run.cancelled",
        });
      }
      if (outcome.failure !== null) {
        return this.failAttempt({
          missionId: mission.id,
          task,
          workerRun,
          provision,
          repoPath: project.path,
          state: "failed",
          kind: "worker_failed",
          reason: outcome.failure,
          event: "worker_run.failed",
        });
      }

      input.handle.summary = outcome.summary ?? null;
      const summary =
        outcome.summary ??
        (outcome.output.trim().slice(0, 400) || EMPTY_HARNESS_OUTPUT);

      let changeSetId: string | null = null;
      if (provision !== null) {
        const commit = await this.worktrees.commit(
          provision,
          `feat(${agent.id}): ${task.objective.slice(0, 72)}`,
        );
        if (commit !== null) {
          const changeSet = this.store.createChangeSet({
            id: this.idFactory(),
            missionId: mission.id,
            taskId: task.id,
            workerRunId: workerRun.id,
            baseCommit: provision.baseCommit,
            headCommit: commit.headCommit,
            branch: provision.branch,
            changedFiles: commit.changedFiles,
            diffStat: commit.diffStat,
            patch: commit.patch,
          });
          changeSetId = changeSet.id;
          this.record(mission.id, "changeset.created", {
            changeSetId: changeSet.id,
            workerRunId: workerRun.id,
            taskId: task.id,
            branch: changeSet.branch,
            baseCommit: changeSet.baseCommit,
            headCommit: changeSet.headCommit,
          });
        }
        // The branch keeps the delivery; the checkout itself is disposable.
        await this.worktrees.release({
          repoPath: project.path,
          worktreePath: provision.worktreePath,
        });
      }

      const completed = this.store.updateWorkerRunState(workerRun.id, "completed");
      this.transitionTask(task, "completed");
      this.record(mission.id, "worker_run.completed", {
        workerRunId: workerRun.id,
        taskId: task.id,
        attempt: workerRun.attempt,
        changeSetId,
        summary,
      });
      return completed;
    } catch (error) {
      clearTimeout(timer);
      if (input.handle.timedOut) {
        return this.failAttempt({
          missionId: mission.id,
          task,
          workerRun,
          provision,
          repoPath: project.path,
          state: "timed_out",
          kind: "worker_timed_out",
          reason: `Worker Run timed out after ${input.timeoutMs}ms`,
          event: "worker_run.timed_out",
        });
      }
      if (input.handle.controller.signal.aborted) {
        return this.failAttempt({
          missionId: mission.id,
          task,
          workerRun,
          provision,
          repoPath: project.path,
          state: "cancelled",
          kind: "worker_cancelled",
          reason: input.handle.cancelReason ?? "cancelled",
          event: "worker_run.cancelled",
        });
      }
      const setupFailed = error instanceof WorktreeSetupError;
      return this.failAttempt({
        missionId: mission.id,
        task,
        workerRun,
        provision,
        repoPath: project.path,
        state: "failed",
        kind: setupFailed ? "worktree_setup_failed" : "worker_failed",
        reason: error instanceof Error ? error.message : String(error),
        event: "worker_run.failed",
      });
    }
  }

  /**
   * Settles a failed attempt: terminal Run state, Task failure, released
   * checkout, and one structured Friction record with its Mission event.
   */
  private async failAttempt(input: {
    missionId: string;
    task: TaskRecord;
    workerRun: WorkerRunRecord;
    provision: WorktreeProvision | null;
    repoPath: string;
    state: "failed" | "cancelled" | "timed_out";
    kind: "worker_failed" | "worker_cancelled" | "worker_timed_out" | "worktree_setup_failed";
    reason: string;
    event: "worker_run.failed" | "worker_run.cancelled" | "worker_run.timed_out";
  }): Promise<WorkerRunRecord> {
    if (input.provision !== null) {
      await this.worktrees.discard({
        repoPath: input.repoPath,
        worktreePath: input.provision.worktreePath,
        branch: input.provision.branch,
      });
    }
    const failed = this.store.updateWorkerRunState(
      input.workerRun.id,
      input.state,
      { failureReason: input.reason },
    );
    this.transitionTask(input.task, "failed");
    this.record(input.missionId, input.event, {
      workerRunId: input.workerRun.id,
      taskId: input.task.id,
      attempt: input.workerRun.attempt,
      reason: input.reason,
    });
    const friction = this.store.addFriction({
      id: this.idFactory(),
      missionId: input.missionId,
      workerRunId: input.workerRun.id,
      kind: input.kind,
      message: input.reason,
    });
    this.record(input.missionId, "friction.recorded", {
      frictionId: friction.id,
      workerRunId: input.workerRun.id,
      kind: friction.kind,
      message: friction.message,
    });
    return failed;
  }

  private createTask(
    missionId: string,
    input: WorkerDispatchInput,
  ): TaskRecord {
    const task = this.store.createTask({
      id: this.idFactory(),
      missionId,
      objective: input.objective,
      acceptanceCriteria: input.acceptanceCriteria,
      writeScope: input.writeScope,
    });
    this.record(missionId, "task.created", {
      taskId: task.id,
      objective: task.objective,
      acceptanceCriteria: task.acceptanceCriteria,
      writeScope: task.writeScope,
      state: task.state,
    });
    return task;
  }

  private transitionTask(task: TaskRecord, to: TaskRecord["state"]): void {
    if (task.state === to) return;
    const updated = this.store.updateTaskState(task.id, to);
    this.record(task.missionId, "task.state_changed", {
      taskId: task.id,
      from: task.state,
      to: updated.state,
      attemptCount: this.store.listWorkerRunsForTask(task.id).length,
    });
  }

  private async view(
    missionId: string,
    workerRun: WorkerRunRecord,
  ): Promise<WorkerRunView> {
    const task = this.store.getTask(workerRun.taskId);
    if (!task) throw new Error(`Task not found: ${workerRun.taskId}`);
    const agent = await this.homeRepo.findAgent(workerRun.agentId);
    const changeSet = this.store.getChangeSetByWorkerRun(workerRun.id);
    return {
      workerRunId: workerRun.id,
      missionId,
      taskId: workerRun.taskId,
      attempt: workerRun.attempt,
      agentId: workerRun.agentId,
      harnessId: workerRun.harnessId,
      state: workerRun.state,
      taskState: task.state,
      permissionMode: agent?.permissionMode ?? "workspace-write",
      startedAt: workerRun.startedAt,
      finishedAt: workerRun.finishedAt,
      failureReason: workerRun.failureReason,
      contextSnapshotId: workerRun.contextSnapshotId,
      worktreePath: workerRun.worktreePath,
      branch: workerRun.branch,
      changeSetId: changeSet?.id ?? null,
      summary: this.active.get(workerRun.id)?.summary ?? null,
    };
  }

  private requireMission(missionId: string): MissionRecord {
    const mission = this.store.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);
    return mission;
  }

  private requireTask(missionId: string, taskId: string): TaskRecord {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.missionId !== missionId) {
      throw new CommanderScopeError(missionId, `Task ${taskId} belongs to another Mission`);
    }
    return task;
  }

  private requireWorkerRun(
    missionId: string,
    workerRunId: string,
  ): WorkerRunRecord {
    const workerRun = this.store.getWorkerRun(workerRunId);
    if (!workerRun) throw new WorkerRunNotFoundError(workerRunId);
    if (workerRun.missionId !== missionId) {
      throw new CommanderScopeError(
        missionId,
        `Worker Run ${workerRunId} belongs to another Mission`,
      );
    }
    return workerRun;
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

/** The objective a Worker Run receives: the Task plus its acceptance criteria. */
function buildWorkerObjective(task: TaskRecord): string {
  if (task.acceptanceCriteria.length === 0) return task.objective;
  return [
    task.objective,
    "",
    "Acceptance criteria:",
    ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
  ].join("\n");
}
