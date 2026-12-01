import { randomUUID } from "node:crypto";
import {
  harnessScopedAgentOptions,
  isInflightWorkerRunState,
  isTerminalMissionState,
  type ArtifactInspectInput,
  type ArtifactInspectResult,
  type CommanderSquadMember,
  type HarnessAdapter,
  type HarnessInterjection,
  type HarnessRunRequest,
  type MissionEventType,
  type MissionRecord,
  type PermissionRequestRecord,
  type ProjectBinding,
  type SquadDefinition,
  type SquadListResult,
  type TaskRecord,
  type WorkerCancelResult,
  type WorkerRunRecord,
  type WorkerRunView,
  type WorkerStatusResult,
  type AgentDefinition,
  type WorkerDispatchInput,
  type HumanInterventionRecord,
} from "@kuro/core";
import type { CommanderSessionAuth } from "./auth.ts";
import type { MissionEventBus } from "../eventBus.ts";
import { EMPTY_HARNESS_OUTPUT, consumeHarnessStream } from "../harness/consume.ts";
import { LiveInterjectionChannel } from "../harness/liveChannel.ts";
import type { HarnessAdapterRegistry } from "../harness/registry.ts";
import { UnknownAgentError, type HomeRepo } from "../homeRepo.ts";
import type { MissionContextService } from "../missionContext.ts";
import { HarnessUnavailableError } from "../missionRunner.ts";
import type { RuntimeStore } from "../store.ts";
import type { PermissionGateService } from "./permissions.ts";
import type {
  WorktreeCommit,
  WorktreeManager,
  WorktreeProvision,
} from "./worktree.ts";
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

/** Only a Squad Mission with subordinate members may dispatch Worker Runs. */
export class SquadDispatchError extends Error {
  readonly missionId: string;
  readonly detail: string;

  constructor(missionId: string, detail: string) {
    super(`Mission ${missionId} cannot dispatch a Worker Run: ${detail}`);
    this.name = "SquadDispatchError";
    this.missionId = missionId;
    this.detail = detail;
  }
}

/** A Task is already executing an attempt; a second one must not be admitted. */
export class TaskAlreadyRunningError extends Error {
  readonly taskId: string;

  constructor(taskId: string) {
    super(`Task ${taskId} already has an active Worker Run`);
    this.name = "TaskAlreadyRunningError";
    this.taskId = taskId;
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
  /** The Daemon-owned explicit authorization gate for every Worker Run. */
  permissions?: PermissionGateService;
  /**
   * Proves whether a Leader Session is still active. A follow-up Leader turn may
   * dispatch on an otherwise settled Mission; without an active session, a
   * terminal Mission accepts no new Worker Runs.
   */
  auth?: CommanderSessionAuth;
  idFactory?: () => string;
  /** Wall-clock bound applied when `worker_dispatch` omits `timeoutMs`. */
  defaultTimeoutMs?: number;
}

/** The single reason a Worker Run is being terminated, decided once. */
type TerminalReason = "cancelled" | "timed_out";

/**
 * How a follow-up Worker Run continues its Task. It is constructed by the
 * intervention service from the previous attempt's persisted delivery and
 * session handle, never from adapter claims.
 */
export interface WorkerFollowUp {
  mode: "fresh" | "native_resume" | "handoff";
  nativeSessionId: string | null;
  /** Commit the follow-up branch starts from; `null` means project HEAD. */
  startPoint: string | null;
  /** The original diff base, so the delivery includes BOTH attempts. */
  baseCommit: string | null;
  /** The Harness the previous attempt ran on (for a Handoff Packet). */
  fromHarness: HarnessRunRequest["harnessId"] | null;
  handoffReason: "harness_switch" | "resume_failure" | "resume_unavailable" | null;
  /**
   * The previous attempt's branch, whose checkpoint commit this attempt starts
   * from. It is deleted only after this attempt's checkout has been created, so
   * the preserved work is never unreachable in between.
   */
  supersededBranch?: string | null;
}

interface ActiveRun {
  missionId: string;
  workerRunId: string;
  controller: AbortController;
  promise: Promise<WorkerRunRecord>;
  /** The one terminal reason that will settle this attempt, if any. */
  terminalReason: TerminalReason | null;
  cancelReason: string | null;
  timer: NodeJS.Timeout | null;
  summary: string | null;
  /** Live messages a direct-steering Harness can consume mid-turn. */
  interjections: LiveInterjectionChannel;
  /** Set the moment the user DENIES a permission request for this attempt. */
  deniedPermission: PermissionRequestRecord | null;
  /** True when a stop-and-resume interjection must preserve the working tree. */
  checkpointRequested: boolean;
  /**
   * True when the caller asked for a deliberate pause: the committed checkpoint
   * checkout is KEPT on disk so the human can inspect it and so a Daemon restart
   * still finds it.
   */
  keepCheckpointWorktree: boolean;
  /** The checkpoint commit produced after the Harness process exited. */
  checkpointCommit: string | null;
  /** A real Git failure while checkpointing, surfaced instead of swallowed. */
  checkpointError: unknown;
}

/** The terminal outcome a failed attempt is settled with. */
interface AttemptFailure {
  state: "failed" | "cancelled" | "timed_out";
  kind:
    | "worker_failed"
    | "worker_cancelled"
    | "worker_timed_out"
    | "worktree_setup_failed"
    | "write_scope_violation"
    | "permission_denied";
  reason: string;
  event: "worker_run.failed" | "worker_run.cancelled" | "worker_run.timed_out";
  /** The denied request this settlement is attributed to, when any. */
  permissionRequestId?: string | null;
  action?: string | null;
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
  private readonly auth: CommanderSessionAuth | null;
  private readonly permissions: PermissionGateService | null;
  private readonly idFactory: () => string;
  private readonly defaultTimeoutMs: number;
  private readonly active = new Map<string, ActiveRun>();
  /** In-flight `dispatch()` admissions, so settlement cannot race admission. */
  private readonly admissions = new Map<string, number>();
  private readonly admissionWaiters = new Map<string, (() => void)[]>();
  /** Missions whose admission gate is closed for settlement/abort. */
  private readonly settling = new Set<string>();
  /** Missions that were aborted; no continuation may be admitted for them. */
  private readonly aborted = new Set<string>();
  /** Daemon-owned continuation work that must settle before `settled()`. */
  private readonly continuations = new Map<string, Set<Promise<void>>>();
  private shuttingDown = false;

  constructor(options: WorkerDispatchServiceOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.adapters = options.adapters;
    this.bus = options.bus;
    this.context = options.context;
    this.worktrees = options.worktrees;
    this.auth = options.auth ?? null;
    this.permissions = options.permissions ?? null;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  }

  /** Closes admission for good; the Daemon calls this before draining. */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  /**
   * Closes one Mission's admission gate. Called the moment its Leader turn ends
   * or is aborted, so no later tool call can register new work under a Mission
   * that is already settling.
   */
  beginSettling(missionId: string): void {
    this.settling.add(missionId);
  }

  /**
   * Re-opens the admission gate for a new Leader Session (a follow-up turn on a
   * Mission that already settled). Nothing is admitted until the caller has
   * authenticated that session.
   */
  reopenAdmission(missionId: string): void {
    this.settling.delete(missionId);
    this.aborted.delete(missionId);
  }

  /**
   * Creates (or retries under) a Task and starts exactly one new Worker Run
   * attempt. Every rejection happens before a Task or Worker Run row exists, so
   * an invalid dispatch never leaves an orphaned `pending` Task behind. The call
   * returns as soon as the attempt is registered; the Leader observes progress
   * through `worker_status`.
   *
   * `sessionId` is the Leader turn that authorized the call. It is re-verified
   * inside the registration transaction, so a request authenticated during one
   * turn can never register work after that turn exited.
   */
  async dispatch(
    missionId: string,
    input: WorkerDispatchInput,
    sessionId: string | null = null,
    followUp: WorkerFollowUp | null = null,
  ): Promise<WorkerRunView> {
    // A Daemon-owned continuation (a queued interjection) may still be admitted
    // after the Leader turn closed external dispatch: the Leader's notice is the
    // whole point of the follow-up. Shutdown always wins.
    if (followUp === null) {
      this.assertAdmitting(missionId);
    } else if (this.shuttingDown || this.aborted.has(missionId)) {
      throw new Error("Daemon is shutting down and no longer accepts Worker Runs");
    }
    this.beginAdmission(missionId);
    try {
      const admission = await this.admit(missionId, input);
      // admit() awaits Home Repo I/O, so a shutdown or an abort may have happened
      // while a continuation was inside it. Re-check for BOTH cases: a
      // continuation must never launch a zombie Worker Run after abortMission().
      if (this.shuttingDown) {
        throw new Error("Daemon is shutting down and no longer accepts Worker Runs");
      }
      if (this.aborted.has(missionId)) {
        throw new SquadDispatchError(missionId, "the Mission was aborted");
      }
      if (followUp === null) this.assertAdmitting(missionId);
      return this.register(admission, sessionId, followUp);
    } finally {
      this.endAdmission(missionId);
    }
  }

  /**
   * Registers Daemon-owned continuation work for one Mission so `settled()`
   * cannot report a Mission settled in the gap between a Worker Run ending and
   * its queued follow-up being admitted.
   */
  trackContinuation(missionId: string, work: Promise<unknown>): void {
    const tracked: Promise<void> = (async () => {
      try {
        await work;
      } catch {
        // The continuation records its own outcome; settlement only waits.
      }
    })();
    const set = this.continuations.get(missionId) ?? new Set<Promise<void>>();
    set.add(tracked);
    this.continuations.set(missionId, set);
    void tracked.finally(() => {
      set.delete(tracked);
      if (set.size === 0) this.continuations.delete(missionId);
      this.notifyAdmission(missionId);
    });
  }

  /**
   * Stops one Worker Run for a `stop_and_resume` interjection and only THEN
   * commits its working tree. The Harness process (and its whole process
   * group) must have exited before the checkpoint commits: a concurrent write
   * racing the Git commit would corrupt the preserved work. Returns the
   * checkpoint commit, or `null` when the attempt produced nothing new.
   */
  async stopAndCheckpoint(
    missionId: string,
    workerRunId: string,
    reason = "stopped before resuming its session",
    options: { keepWorktree?: boolean } = {},
  ): Promise<string | null> {
    const workerRun = this.requireWorkerRun(missionId, workerRunId);
    const handle = this.active.get(workerRun.id);
    if (!handle) return null;
    handle.checkpointRequested = true;
    handle.keepCheckpointWorktree = options.keepWorktree === true;
    this.terminate(handle, "cancelled", reason);
    await handle.promise.catch(() => {
      // The terminal row is authoritative; the checkpoint below still decides
      // whether the follow-up can resume this attempt's work.
    });
    if (handle.checkpointError !== null) {
      throw handle.checkpointError;
    }
    return handle.checkpointCommit;
  }

  async status(missionId: string, workerRunId: string): Promise<WorkerStatusResult> {
    const workerRun = this.requireWorkerRun(missionId, workerRunId);
    return {
      workerRun: this.buildWorkerRunStatus(missionId, workerRun),
      changeSet: this.store.getChangeSetByWorkerRun(workerRun.id),
      friction: this.store.listFrictionForWorkerRun(workerRun.id),
    };
  }

  /**
   * Cancels one Worker Run and waits for its child process and worktree to be
   * released, so the returned status is the authoritative terminal one. The
   * cancellation is only reported as `cancelled: true` when this call — rather
   * than a timeout or an earlier abort — decided the outcome.
   */
  async cancel(
    missionId: string,
    workerRunId: string,
    reason = "cancelled by the Leader",
  ): Promise<WorkerCancelResult> {
    const workerRun = this.requireWorkerRun(missionId, workerRunId);
    const handle = this.active.get(workerRun.id);
    if (!handle) {
      return {
        workerRun: this.buildWorkerRunStatus(missionId, workerRun),
        cancelled: false,
      };
    }
    let requested = false;
    if (handle.terminalReason === null) {
      handle.terminalReason = "cancelled";
      handle.cancelReason = reason;
      this.clearTimer(handle);
      requested = true;
      handle.controller.abort(reason);
    }
    await handle.promise.catch(() => {
      // The Worker Run's terminal row is the authoritative outcome.
    });
    const settled = this.requireWorkerRun(missionId, workerRunId);
    return {
      workerRun: this.buildWorkerRunStatus(missionId, settled),
      cancelled: requested && settled.state === "cancelled",
    };
  }

  /** The public projection of one Worker Run the Commander tools return. */
  view(missionId: string, workerRunId: string): WorkerRunView {
    return this.buildWorkerRunStatus(
      missionId,
      this.requireWorkerRun(missionId, workerRunId),
    );
  }

  /**
   * Pushes a user message into a running attempt's live pipe. False means the
   * attempt already settled (or no consumer ever attached), so the caller must
   * degrade the delivery.
   */
  async deliverLiveInterjection(
    workerRunId: string,
    interjection: HarnessInterjection,
  ): Promise<boolean> {
    const handle = this.active.get(workerRunId);
    if (!handle) return false;
    // Only a consumer actually awaiting `.next()` can take the message; the
    // channel is a rendezvous, so nothing is buffered when nobody is reading.
    await handle.interjections.waitForAttachment(250);
    return handle.interjections.push(interjection);
  }

  /** Waits for one attempt to reach a terminal row. */
  async waitFor(
    missionId: string,
    workerRunId: string,
  ): Promise<WorkerRunRecord> {
    const handle = this.active.get(workerRunId);
    if (handle) {
      await handle.promise.catch(() => {
        // The terminal row is authoritative; callers read it below.
      });
    }
    return this.requireWorkerRun(missionId, workerRunId);
  }

  /**
   * Resolves once the Mission has no in-flight admission and no active Worker
   * Worker Run. The loop is required: an admission can register a new attempt while the
   * previous drain is still running.
   */
  async settled(missionId: string): Promise<void> {
    while (true) {
      const runs = [...this.active.values()]
        .filter((handle) => handle.missionId === missionId)
        .map((handle) => handle.promise);
      if ((this.admissions.get(missionId) ?? 0) > 0) {
        await this.nextAdmissionChange(missionId);
        continue;
      }
      const continuations = [...(this.continuations.get(missionId) ?? [])];
      const waitables = [...runs, ...continuations];
      if (waitables.length === 0) return;
      await Promise.allSettled(waitables);
    }
  }

  async settledAll(): Promise<void> {
    await Promise.allSettled([
      ...[...this.active.values()].map((handle) => handle.promise),
      ...[...this.continuations.values()].flatMap((set) => [...set]),
    ]);
  }

  abortAll(reason = "Daemon stopped while the Worker Run was in flight"): void {
    this.shuttingDown = true;
    for (const handle of this.active.values()) {
      this.terminate(handle, "cancelled", reason);
    }
  }

  /**
   * Closes one Mission's admission gate and signals every Worker Run it started.
   * The caller awaits `settled()` so a failed Leader never races its children to
   * overwrite the same rows.
   */
  abortMission(missionId: string, reason: string): void {
    this.beginSettling(missionId);
    this.aborted.add(missionId);
    for (const handle of this.active.values()) {
      if (handle.missionId !== missionId) continue;
      this.terminate(handle, "cancelled", reason);
    }
  }

  inspect(missionId: string, input: ArtifactInspectInput): ArtifactInspectResult {
    let changeSet;
    if (input.changeSetId) {
      changeSet = this.store.getChangeSet(missionId, input.changeSetId);
    } else if (input.workerRunId) {
      changeSet = this.store.getChangeSetByWorkerRun(
        this.requireWorkerRun(missionId, input.workerRunId).id,
      );
    } else if (input.taskId) {
      const task = this.requireTask(missionId, input.taskId);
      const latest = this.store.listWorkerRunsForTask(task.id).at(-1);
      changeSet = latest
        ? this.store.getChangeSetByWorkerRun(latest.id)
        : null;
    }
    if (!changeSet) {
      throw new ChangeSetNotFoundError(
        input.changeSetId ??
          input.workerRunId ??
          input.taskId ??
          "unknown",
      );
    }
    return { missionId, changeSet };
  }

  async squadList(missionId: string): Promise<SquadListResult> {
    const mission = this.requireMission(missionId);
    const project = await this.homeRepo.requireProject(mission.projectId);
    const squad = await this.resolveMissionSquad(mission, project);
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

  /**
   * The Squad a Mission actually delegates through. A Mission keeps the
   * `squadId` it started with; if that Squad was deleted after the Project was
   * rebound, the Project's current Squad is the live Commander surface. A
   * Project rebound to Solo has none, so dispatch is refused honestly.
   */
  private async resolveMissionSquad(
    mission: MissionRecord,
    project: ProjectBinding,
  ): Promise<SquadDefinition | null> {
    const original = await this.homeRepo.findSquad(mission.squadId);
    if (original) return original;
    return project.mode === "squad"
      ? await this.homeRepo.findSquad(project.squad)
      : null;
  }

  /**
   * Validates every precondition of a dispatch before any row is written: the
   * Mission is active and in Squad mode, the named Agent is a subordinate member
   * of its bound Squad, the Harness can honor the permission mode, every
   * dependency Task is complete, and an existing Task has no active attempt.
   */
  private async admit(
    missionId: string,
    input: WorkerDispatchInput,
  ): Promise<{
    mission: MissionRecord;
    project: ProjectBinding;
    agent: AgentDefinition;
    adapter: HarnessAdapter;
    task: TaskRecord | null;
    dependsOn: string[];
    input: WorkerDispatchInput;
  }> {
    const mission = this.requireMission(missionId);
    // A terminal Mission may only receive work from a follow-up Leader Session
    // that is still active; otherwise its Commander surface is closed.
    if (
      isTerminalMissionState(mission.state) &&
      !(this.auth?.hasActiveSession(missionId) ?? false)
    ) {
      throw new SquadDispatchError(
        missionId,
        `it is ${mission.state} and cannot accept new Worker Runs`,
      );
    }
    // Work is only admitted while the Mission is executing. A plan awaiting
    // approval, a Reviewer audit, and the human acceptance boundary are all
    // explicit gates: no Worker Run may slip past them.
    if (!isTerminalMissionState(mission.state) && mission.state !== "executing") {
      throw new SquadDispatchError(
        missionId,
        `it is ${mission.state}; Worker Runs are admitted only while executing`,
      );
    }
    if (mission.mode !== "squad") {
      throw new SquadDispatchError(missionId, "only Squad Missions delegate");
    }
    const project = await this.homeRepo.requireProject(mission.projectId);
    const squad = await this.resolveMissionSquad(mission, project);
    if (!squad) {
      throw new SquadDispatchError(
        missionId,
        `its bound Squad ${mission.squadId} no longer exists`,
      );
    }
    // The Leader plans and dispatches; it never takes a Worker Run of its own.
    if (input.agentId === squad.leader) {
      throw new SquadDispatchError(
        missionId,
        `Agent ${input.agentId} is the Leader and cannot execute a Worker Run`,
      );
    }
    if (!squad.members.includes(input.agentId)) {
      throw new SquadDispatchError(
        missionId,
        `Agent ${input.agentId} is not a subordinate member of Squad ${squad.id}`,
      );
    }

    const agent = await this.homeRepo.findAgent(input.agentId);
    if (!agent) throw new UnknownAgentError(input.agentId);
    const harnessId = input.harnessId ?? agent.harness;
    const adapter = this.adapters.find(harnessId);
    if (!adapter) throw new HarnessUnavailableError(harnessId);
    if (
      agent.permissionMode === "workspace-write" &&
      !adapter.descriptor.capabilities.permissionControl
    ) {
      throw new HarnessUnavailableError(harnessId);
    }

    const task = input.taskId ? this.requireTask(missionId, input.taskId) : null;
    if (task !== null) {
      const activeRun = this.store
        .listWorkerRunsForTask(task.id)
        .find((workerRun) => isInflightWorkerRunState(workerRun.state));
      if (activeRun) throw new TaskAlreadyRunningError(task.id);
    }

    const dependsOn = task ? task.dependsOn : input.dependsOn;
    for (const dependencyId of dependsOn) {
      const dependency = this.store.getTask(dependencyId);
      if (!dependency) {
        throw new SquadDispatchError(
          missionId,
          `dependency Task ${dependencyId} does not exist`,
        );
      }
      if (dependency.missionId !== missionId) {
        throw new CommanderScopeError(
          missionId,
          `dependency Task ${dependencyId} belongs to another Mission`,
        );
      }
      if (dependency.state !== "completed") {
        throw new SquadDispatchError(
          missionId,
          `dependency Task ${dependencyId} is ${dependency.state}, not completed`,
        );
      }
    }

    return { mission, project, agent, adapter, task, dependsOn, input };
  }

  /**
   * Re-verifies every admission invariant against SQLite inside the
   * registration transaction. `admit()` awaits the Home Repo, so its checks can
   * go stale; these are the authoritative ones.
   */
  private assertRegistrationInvariants(
    missionId: string,
    existingTask: TaskRecord | null,
    dependsOn: readonly string[],
    sessionId: string | null,
  ): void {
    const mission = this.store.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);

    // The Leader turn that authorized this call must still be the active one.
    // The MCP surface always supplies its session id; internal callers without
    // one fall back to "some session is active", exactly like `admit()`.
    const authorized = this.auth?.hasActiveSession(missionId) ?? false;
    if (
      this.auth !== null &&
      sessionId !== null &&
      !this.auth.isSessionActive(missionId, sessionId)
    ) {
      throw new SquadDispatchError(
        missionId,
        "its Leader Session is no longer active",
      );
    }
    if (isTerminalMissionState(mission.state) && !authorized) {
      throw new SquadDispatchError(
        missionId,
        `it is ${mission.state} and cannot accept new Worker Runs`,
      );
    }
    if (!isTerminalMissionState(mission.state) && mission.state !== "executing") {
      throw new SquadDispatchError(
        missionId,
        `it is ${mission.state}; Worker Runs are admitted only while executing`,
      );
    }

    if (existingTask !== null) {
      const task = this.store.getTask(existingTask.id);
      if (!task) {
        throw new SquadDispatchError(
          missionId,
          `Task ${existingTask.id} no longer exists`,
        );
      }
      if (task.missionId !== missionId) {
        throw new CommanderScopeError(
          missionId,
          `Task ${task.id} belongs to another Mission`,
        );
      }
      const activeRun = this.store
        .listWorkerRunsForTask(task.id)
        .find((workerRun) => isInflightWorkerRunState(workerRun.state));
      if (activeRun) throw new TaskAlreadyRunningError(task.id);
    }

    for (const dependencyId of dependsOn) {
      const dependency = this.store.getTask(dependencyId);
      if (!dependency) {
        throw new SquadDispatchError(
          missionId,
          `dependency Task ${dependencyId} does not exist`,
        );
      }
      if (dependency.missionId !== missionId) {
        throw new CommanderScopeError(
          missionId,
          `dependency Task ${dependencyId} belongs to another Mission`,
        );
      }
      if (dependency.state !== "completed") {
        throw new SquadDispatchError(
          missionId,
          `dependency Task ${dependencyId} is ${dependency.state}, not completed`,
        );
      }
    }
  }

  /** Registers the Task attempt and its Worker Run in one durable step. */
  private register(
    admission: {
      mission: MissionRecord;
      project: ProjectBinding;
      agent: AgentDefinition;
      adapter: HarnessAdapter;
      task: TaskRecord | null;
      dependsOn: string[];
      input: WorkerDispatchInput;
    },
    sessionId: string | null,
    followUp: WorkerFollowUp | null,
  ): WorkerRunView {
    const { mission, agent, adapter, dependsOn, input } = admission;
    const harnessId = adapter.descriptor.id;
    const writable = agent.permissionMode === "workspace-write";
    // A read-only Agent may still ask for guaranteed isolation (`always`): the
    // Daemon then provisions a disposable worktree for it too, so its reads and
    // any accidental writes are confined away from the Project checkout.
    const isolated = writable || agent.worktreePreference === "always";

    const { task, workerRun } = this.commit(mission.id, (append) => {
      // admit() awaited Home Repo I/O, so every invariant it checked is
      // re-verified against SQLite inside this `BEGIN IMMEDIATE` transaction.
      // Two concurrent retries of one Task can no longer both be admitted, and a
      // continuation cannot slip past an abort/shutdown that happened meanwhile.
      if (this.shuttingDown) {
        throw new Error("Daemon is shutting down and no longer accepts Worker Runs");
      }
      if (this.aborted.has(mission.id)) {
        throw new SquadDispatchError(mission.id, "the Mission was aborted");
      }
      this.assertRegistrationInvariants(
        mission.id,
        admission.task,
        dependsOn,
        sessionId,
      );

      const task =
        admission.task ??
        this.store.createTask({
          id: this.idFactory(),
          missionId: mission.id,
          objective: input.objective,
          acceptanceCriteria: input.acceptanceCriteria,
          writeScope: input.writeScope,
          dependsOn,
        });
      if (admission.task === null) {
        append("task.created", {
          taskId: task.id,
          objective: task.objective,
          acceptanceCriteria: task.acceptanceCriteria,
          writeScope: task.writeScope,
          state: task.state,
        });
      }
      this.transitionTask(task, "running", append);

      const attempt = this.store.listWorkerRunsForTask(task.id).length + 1;
      const workerRun = this.store.createWorkerRun({
        id: this.idFactory(),
        missionId: mission.id,
        taskId: task.id,
        agentId: agent.id,
        harnessId,
        attempt,
        permissionMode: agent.permissionMode,
      });
      if (isolated) {
        // Persist the deterministic checkout and branch BEFORE Git creates
        // either of them: a crash during the setup hook must still leave enough
        // evidence for the next boot to reclaim the registration and branch.
        this.store.setWorkerRunWorkspace(workerRun.id, {
          worktreePath: this.worktrees.worktreePathFor(mission.id, workerRun.id),
          branch: this.worktrees.branchFor(mission.id, workerRun.id),
        });
      }
      append("worker_run.started", {
        workerRunId: workerRun.id,
        taskId: task.id,
        attempt,
        agentId: agent.id,
        harnessId,
      });
      return { task, workerRun };
    });

    const handle: ActiveRun = {
      missionId: mission.id,
      workerRunId: workerRun.id,
      controller: new AbortController(),
      promise: Promise.resolve(workerRun),
      terminalReason: null,
      cancelReason: null,
      timer: null,
      summary: null,
      interjections: new LiveInterjectionChannel(),
      deniedPermission: null,
      checkpointRequested: false,
      keepCheckpointWorktree: false,
      checkpointCommit: null,
      checkpointError: null,
    };
    this.active.set(workerRun.id, handle);
    handle.promise = this.execute({
      mission,
      project: admission.project,
      task,
      agent,
      harnessId,
      adapter,
      workerRun,
      timeoutMs: input.timeoutMs ?? this.defaultTimeoutMs,
      handle,
      followUp,
    }).finally(() => {
      handle.interjections.close();
      this.active.delete(workerRun.id);
      this.notifyAdmission(mission.id);
    });

    return this.buildWorkerRunStatus(mission.id, workerRun);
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
    followUp: WorkerFollowUp | null;
  }): Promise<WorkerRunRecord> {
    const { mission, project, task, agent, harnessId, adapter, workerRun } =
      input;
    const handle = input.handle;
    const followUp = input.followUp;
    const writable = agent.permissionMode === "workspace-write";
    const isolated = writable || agent.worktreePreference === "always";
    const objective = buildWorkerObjective(
      task,
      this.store.listHumanInterventionsForTask(task.id),
    );

    handle.timer = setTimeout(() => {
      this.terminate(handle, "timed_out", `Worker Run timed out after ${input.timeoutMs}ms`);
    }, input.timeoutMs);
    handle.timer.unref?.();

    let provision: WorktreeProvision | null = null;
    let provisionError: unknown = null;
    if (isolated) {
      try {
        provision = await this.worktrees.provision({
          repoPath: project.path,
          missionId: mission.id,
          workerRunId: workerRun.id,
          ...(project.setupHook ? { setupHook: project.setupHook } : {}),
          ...(followUp?.startPoint ? { startPoint: followUp.startPoint } : {}),
          ...(followUp?.baseCommit ? { baseCommit: followUp.baseCommit } : {}),
          signal: handle.controller.signal,
        });
        // The follow-up's checkout now holds the checkpoint commit, so the
        // superseded attempt's branch can be reclaimed without losing work.
        if (followUp?.supersededBranch) {
          try {
            await this.worktrees.deleteBranch({
              repoPath: project.path,
              branch: followUp.supersededBranch,
            });
          } catch (error) {
            this.reportCleanupFailure(
              "branch",
              followUp.supersededBranch,
              error,
            );
          }
        }
      } catch (error) {
        provisionError = error;
      }
    }

    const resumeMode = followUp?.mode ?? "fresh";
    const handoff =
      resumeMode === "handoff"
        ? {
            fromHarness: followUp?.fromHarness ?? harnessId,
            toHarness: harnessId,
            reason: followUp?.handoffReason ?? ("resume_unavailable" as const),
          }
        : null;
    // The gate is scoped to this attempt; its prompt token is released when the
    // attempt settles, never before.
    const permissionGate = this.permissions
      ? this.permissions.gateFor({
          missionId: mission.id,
          workerRunId: workerRun.id,
          taskId: task.id,
          agentId: agent.id,
          permissionMode: agent.permissionMode,
          worktreePath: provision?.worktreePath ?? project.path,
          signal: handle.controller.signal,
          onDenied: (record) => {
            // The Daemon enforces the denial itself: record it on the handle and
            // abort the child even if the adapter ignores the decision.
            handle.deniedPermission = record;
            handle.controller.abort(
              `permission denied: ${record.kind} ${record.action}`,
            );
          },
        })
      : null;

    // Provenance: the Context Snapshot this attempt actually ran against. It is
    // set once the workspace has been compiled and only linked in the `finally`
    // below, so it can never be superseded by a resume fallback afterwards.
    let executedSnapshotId: string | null = null;

    try {
      // Every attempt — including one whose setup hook failed — is linked to an
      // immutable Context Snapshot compiled from the workspace it actually ran in.
      const prepared = await this.context.prepare({
        mission,
        project,
        agent,
        objective,
        scope: "worker_run",
        turnId: null,
        workerRunId: workerRun.id,
        workspacePath: provision?.worktreePath ?? project.path,
        mode: resumeMode,
        handoff,
      });
      this.store.setWorkerRunWorkspace(workerRun.id, {
        worktreePath: provision?.worktreePath ?? null,
        branch: provision?.branch ?? null,
        baseCommit: provision?.baseCommit ?? null,
      });
      // The snapshot this attempt actually executed with. A native-resume
      // fallback replaces it with the Handoff Context Snapshot, so provenance is
      // linked (exactly once) after the stream instead of before it.
      executedSnapshotId = prepared.snapshot.id;

      if (provisionError !== null) throw provisionError;

      const failure = this.settleFailure(handle, input.timeoutMs);
      if (failure !== null) {
        return this.failAttempt({ mission, task, workerRun, provision, project, failure });
      }

      const continuity = {
        mode: resumeMode,
        nativeSessionId:
          resumeMode === "native_resume" ? followUp?.nativeSessionId ?? null : null,
        handoffPacketId:
          resumeMode === "handoff" ? prepared.handoffPacket?.id ?? null : null,
        turnIndex: workerRun.attempt - 1,
        reason: handoff?.reason ?? null,
      } as const;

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
        objective,
        contextPrompt: prepared.compiled.prompt,
        permissionMode: agent.permissionMode,
        // A Worker Run may override the Agent's Harness. Model overrides and
        // tuning flags belong to the BOUND Harness only, so a Codex run never
        // receives Claude's `model` or `--effort high`.
        ...harnessScopedAgentOptions(agent, harnessId),
        worktreePreference: agent.worktreePreference,
        continuity,
        ...(permissionGate ? { permissionGate } : {}),
        interjections: handle.interjections.messages,
      };

      // The deadline is deliberately NOT cleared here: Git commit and capture
      // are part of the attempt, so a run that blows its deadline while
      // delivering must still settle as `timed_out`.
      let outcome: Awaited<ReturnType<typeof consumeHarnessStream>>;
      const runAdapter = async (): Promise<
        Awaited<ReturnType<typeof consumeHarnessStream>>
      > =>
        consumeHarnessStream({
          adapter,
          request,
          store: this.store,
          signal: handle.controller.signal,
          eventScope: {
            workerRunId: workerRun.id,
            taskId: task.id,
            attempt: workerRun.attempt,
            agentId: agent.id,
          },
          record: (missionId, type, payload) =>
            this.record(missionId, type, payload),
          // A Worker Run must never overwrite the Leader's native resume handle.
          // Its own handle is recorded on the attempt instead, so a follow-up can
          // resume THIS session without touching the Leader's.
          persistSession: false,
        });
      try {
        outcome = await runAdapter();
        if (
          outcome.failure !== null &&
          outcome.resumeFailed &&
          resumeMode === "native_resume"
        ) {
          // The Harness could not revive its native session. Instead of failing
          // the attempt, the Daemon compiles a Handoff Packet from its own
          // canonical transcript and re-runs the SAME worktree inside THIS
          // attempt, so no work is discarded and no follow-up is needed.
          const handoffPrepared = await this.context.prepare({
            mission,
            project,
            agent,
            objective,
            scope: "worker_run",
            turnId: null,
            workerRunId: workerRun.id,
            workspacePath: request.projectPath,
            mode: "handoff",
            handoff: {
              fromHarness: followUp?.fromHarness ?? harnessId,
              toHarness: harnessId,
              reason: "resume_failure",
            },
          });
          request.contextPrompt = handoffPrepared.compiled.prompt;
          request.continuity = {
            mode: "handoff",
            nativeSessionId: null,
            handoffPacketId: handoffPrepared.handoffPacket?.id ?? null,
            turnIndex: workerRun.attempt - 1,
            reason: "resume_failure",
          };
          executedSnapshotId = handoffPrepared.snapshot.id;
          outcome = await runAdapter();
        }
      } finally {
        // Stop accepting live messages BEFORE Git commit and cleanup: an
        // interjection that arrives during delivery must degrade honestly to a
        // queued continuation instead of reporting `deliveredLive: true`.
        handle.interjections.close();
      }

      if (outcome.sessionId !== null) {
        this.store.setWorkerRunNativeSession(workerRun.id, outcome.sessionId);
      }

      const afterRun = this.settleFailure(handle, input.timeoutMs);
      if (afterRun !== null) {
        return this.failAttempt({ mission, task, workerRun, provision, project, failure: afterRun });
      }
      if (outcome.failure !== null) {
        return this.failAttempt({
          mission,
          task,
          workerRun,
          provision,
          project,
          failure: {
            state: "failed",
            kind: "worker_failed",
            reason: outcome.failure,
            event: "worker_run.failed",
          },
        });
      }

      const summary =
        outcome.summary ??
        (outcome.output.trim().slice(0, 400) || EMPTY_HARNESS_OUTPUT);
      handle.summary = summary;

      let pendingChangeSet: {
        id: string;
        baseCommit: string;
        headCommit: string;
        branch: string;
        changedFiles: string[];
        diffStat: WorktreeCommit["diffStat"];
        patch: string;
      } | null = null;
      if (provision !== null && writable) {
        // Cancellation and timeout stay live through commit and capture, and
        // abort any blocked Git subprocess immediately via `signal`.
        const commit = await this.worktrees.commit(
          provision,
          `feat(${agent.id}): ${task.objective.slice(0, 72)}`,
          { signal: handle.controller.signal },
        );
        const afterCommit = this.settleFailure(handle, input.timeoutMs);
        if (afterCommit !== null) {
          return this.failAttempt({
            mission,
            task,
            workerRun,
            provision,
            project,
            failure: afterCommit,
          });
        }
        if (commit !== null) {
          const outOfScope = writeScopeViolations(
            task.writeScope,
            commit.changedFiles,
          );
          if (outOfScope.length > 0) {
            return this.failAttempt({
              mission,
              task,
              workerRun,
              provision,
              project,
              failure: {
                state: "failed",
                kind: "write_scope_violation",
                reason: `Worker Run changed files outside its write scope: ${outOfScope.join(", ")}`,
                event: "worker_run.failed",
              },
            });
          }
          pendingChangeSet = {
            id: this.idFactory(),
            baseCommit: provision.baseCommit,
            headCommit: commit.headCommit,
            branch: provision.branch,
            changedFiles: commit.changedFiles,
            diffStat: commit.diffStat,
            patch: commit.patch,
          };
        }
        // The branch keeps the delivery; the checkout itself is disposable.
        // A cleanup failure must never turn a fully captured delivery into a
        // failed attempt, so it is logged instead of thrown.
        try {
          await this.worktrees.release({
            repoPath: project.path,
            worktreePath: provision.worktreePath,
          });
        } catch (error) {
          this.reportCleanupFailure("release", provision.worktreePath, error);
        }
      } else if (provision !== null) {
        // A read-only `always` run delivers nothing: its disposable checkout and
        // branch are removed so no ChangeSet and no leftover ref survive.
        try {
          await this.worktrees.discard({
            repoPath: project.path,
            worktreePath: provision.worktreePath,
            branch: provision.branch,
          });
        } catch (error) {
          this.reportCleanupFailure("discard", provision.worktreePath, error);
        }
      }

      // Re-check the terminal reason inside the same turn as the final
      // transaction: `worker_cancel` must never report a Worker Run cancelled that then
      // commits as completed.
      const beforeSettlement = this.settleFailure(handle, input.timeoutMs);
      if (beforeSettlement !== null) {
        return this.failAttempt({
          mission,
          task,
          workerRun,
          provision,
          project,
          failure: beforeSettlement,
        });
      }

      const completed = this.commit(mission.id, (append) => {
        // The delivery, the terminal Worker Run, the Task, and every event that
        // describes them commit together, or not at all.
        let changeSetId: string | null = null;
        if (pendingChangeSet !== null) {
          const changeSet = this.store.createChangeSet({
            id: pendingChangeSet.id,
            missionId: mission.id,
            taskId: task.id,
            workerRunId: workerRun.id,
            baseCommit: pendingChangeSet.baseCommit,
            headCommit: pendingChangeSet.headCommit,
            branch: pendingChangeSet.branch,
            changedFiles: pendingChangeSet.changedFiles,
            diffStat: pendingChangeSet.diffStat,
            patch: pendingChangeSet.patch,
          });
          changeSetId = changeSet.id;
          append("changeset.created", {
            changeSetId: changeSet.id,
            workerRunId: workerRun.id,
            taskId: task.id,
            branch: changeSet.branch,
            baseCommit: changeSet.baseCommit,
            headCommit: changeSet.headCommit,
          });
        }
        const completed = this.store.updateWorkerRunState(workerRun.id, "completed", {
          summary,
        });
        this.transitionTaskIfLatest(task.id, workerRun, "completed", append);
        append("worker_run.completed", {
          workerRunId: workerRun.id,
          taskId: task.id,
          attempt: workerRun.attempt,
          changeSetId,
          summary,
        });
        return completed;
      });
      // Only now, after the terminal transaction committed, does the deadline
      // stop applying to this attempt.
      this.clearTimer(handle);
      return completed;
    } catch (error) {
      this.clearTimer(handle);
      const failure = this.settleFailure(handle, input.timeoutMs);
      if (failure !== null) {
        return this.failAttempt({ mission, task, workerRun, provision, project, failure });
      }
      const setupFailed = error instanceof WorktreeSetupError;
      return this.failAttempt({
        mission,
        task,
        workerRun,
        provision,
        project,
        failure: {
          state: "failed",
          kind: setupFailed ? "worktree_setup_failed" : "worker_failed",
          reason: error instanceof Error ? error.message : String(error),
          event: "worker_run.failed",
        },
      });
    } finally {
      // Linked exactly once, with the snapshot that actually executed: a failed
      // native resume re-runs with a Handoff Context Snapshot, and that is the
      // one this attempt cites. A link failure must never replace the attempt's
      // own outcome, so it is reported instead of thrown.
      if (executedSnapshotId !== null) {
        const snapshotId = executedSnapshotId;
        try {
          this.store.setWorkerRunWorkspace(workerRun.id, {
            contextSnapshotId: snapshotId,
          });
        } catch (linkError) {
          console.error(
            `Worker Run ${workerRun.id} could not cite Context Snapshot ${snapshotId}: ${
              linkError instanceof Error ? linkError.message : String(linkError)
            }`,
          );
        }
      }
      permissionGate?.release?.();
    }
  }

  /**
   * Settles a failed attempt in ONE transaction: terminal Worker Run state, the
   * Task's state (only while this is still its latest attempt), and its Friction
   * record with the Mission events that describe them. The checkout and branch
   * are discarded first: nothing unfinished may survive as a deliverable, and a
   * rollback of the terminal rows must not leave a branch behind.
   */
  private async failAttempt(input: {
    mission: MissionRecord;
    task: TaskRecord;
    workerRun: WorkerRunRecord;
    provision: WorktreeProvision | null;
    project: ProjectBinding;
    failure: AttemptFailure;
  }): Promise<WorkerRunRecord> {
    this.clearTimer(this.active.get(input.workerRun.id) ?? null);
    const handle = this.active.get(input.workerRun.id) ?? null;
    if (input.provision !== null) {
      if (handle?.checkpointRequested) {
        // The Harness already exited, so this commits a QUIESCENT working tree:
        // nothing can race the checkpoint. The branch is kept until the follow-up
        // checkout has been created from its commit.
        try {
          const checkpoint = await this.worktrees.commit(
            input.provision,
            `chore(${input.workerRun.agentId}): checkpoint of a stopped attempt`,
          );
          handle.checkpointCommit = checkpoint?.headCommit ?? null;
        } catch (error) {
          // A real Git failure must never look like "nothing to preserve": the
          // requestor surfaces it instead of silently resuming from the base.
          handle.checkpointError = error;
          this.reportCleanupFailure(
            "checkpoint",
            input.provision.worktreePath,
            error,
          );
        }
        if (handle.checkpointError === null && !handle.keepCheckpointWorktree) {
          try {
            await this.worktrees.release({
              repoPath: input.project.path,
              worktreePath: input.provision.worktreePath,
            });
          } catch (error) {
            this.reportCleanupFailure(
              "release",
              input.provision.worktreePath,
              error,
            );
          }
        }
        // A FAILED checkpoint deliberately keeps the checkout on disk: the
        // uncommitted edits it failed to preserve are still there for a human,
        // and destroying them would be the silent data loss the checkpoint exists
        // to prevent. `stopAndCheckpoint` surfaces the Git error to the caller.
      } else {
        // Cleanup is best-effort: a repository removed out from under the Daemon
        // must never skip the terminal SQLite transaction or its Friction record.
        try {
          await this.worktrees.discard({
            repoPath: input.project.path,
            worktreePath: input.provision.worktreePath,
            branch: input.provision.branch,
          });
        } catch (error) {
          this.reportCleanupFailure(
            "discard",
            input.provision.worktreePath,
            error,
          );
        }
      }
    }
    // A failed checkpoint — or a deliberate pause — left the checkout (and
    // branch) on disk on purpose. The flag commits with the terminal row, so boot
    // recovery can never sweep preserved work away after a restart.
    const preservedWorktree =
      handle?.checkpointRequested === true &&
      (handle.checkpointError !== null || handle.keepCheckpointWorktree);

    return this.commit(input.mission.id, (append) => {
      const failed = this.store.updateWorkerRunState(
        input.workerRun.id,
        input.failure.state,
        { failureReason: input.failure.reason, preservedWorktree },
      );
      this.transitionTaskIfLatest(
        input.task.id,
        input.workerRun,
        "failed",
        append,
      );
      append(input.failure.event, {
        workerRunId: input.workerRun.id,
        taskId: input.task.id,
        attempt: input.workerRun.attempt,
        reason: input.failure.reason,
        ...(input.failure.permissionRequestId
          ? {
              permissionRequestId: input.failure.permissionRequestId,
              action: input.failure.action ?? null,
            }
          : {}),
      });
      // A `permission_denied` Friction record is persisted atomically with the
      // decision itself (PermissionGateService.settle), so it already exists in
      // SQLite even if the Daemon crashed before reaching this terminal row. It
      // is deliberately NOT duplicated here.
      if (input.failure.kind !== "permission_denied") {
        const friction = this.store.addFriction({
          id: this.idFactory(),
          missionId: input.mission.id,
          workerRunId: input.workerRun.id,
          kind: input.failure.kind,
          message: input.failure.reason,
        });
        append("friction.recorded", {
          frictionId: friction.id,
          workerRunId: input.workerRun.id,
          kind: friction.kind,
          message: friction.message,
        });
      }
      return failed;
    });
  }

  /**
   * The authoritative failure for an attempt. An explicit permission denial
   * outranks cancellation/timeout: it is the reason the run can never complete,
   * even when an adapter ignored the decision and reported success.
   */
  private settleFailure(
    handle: ActiveRun,
    timeoutMs: number,
  ): AttemptFailure | null {
    const denied = handle.deniedPermission;
    if (denied !== null) {
      return {
        state: "failed",
        kind: "permission_denied",
        reason: `Permission denied for ${denied.kind} ${denied.action}${
          denied.decisionNote ? `: ${denied.decisionNote}` : ""
        }`,
        event: "worker_run.failed",
        permissionRequestId: denied.id,
        action: denied.action,
      };
    }
    return this.terminalFailure(handle, timeoutMs);
  }

  /**
   * The single classification of a Worker Run's terminal reason, used on every
   * path so cancellation and timeout can never be decided twice.
   */
  private terminalFailure(
    handle: ActiveRun,
    timeoutMs: number,
  ): AttemptFailure | null {
    if (handle.terminalReason === "timed_out") {
      return {
        state: "timed_out",
        kind: "worker_timed_out",
        reason: `Worker Run timed out after ${timeoutMs}ms`,
        event: "worker_run.timed_out",
      };
    }
    if (handle.terminalReason === "cancelled") {
      return {
        state: "cancelled",
        kind: "worker_cancelled",
        reason: handle.cancelReason ?? "cancelled",
        event: "worker_run.cancelled",
      };
    }
    return null;
  }

  /** Decides a Worker Run's terminal reason once and signals its child. */
  private terminate(
    handle: ActiveRun,
    reason: TerminalReason,
    message: string,
  ): void {
    if (handle.terminalReason !== null) return;
    handle.terminalReason = reason;
    handle.cancelReason ??= message;
    this.clearTimer(handle);
    handle.controller.abort(message);
  }

  private clearTimer(handle: ActiveRun | null): void {
    if (handle === null || handle.timer === null) return;
    clearTimeout(handle.timer);
    handle.timer = null;
  }

  /**
   * Records a cleanup failure without letting it replace the authoritative
   * terminal state a Worker Run is about to commit.
   */
  private reportCleanupFailure(
    action: "discard" | "release" | "checkpoint" | "branch",
    worktreePath: string,
    error: unknown,
  ): void {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      `Worker Run worktree ${action} failed for ${worktreePath}: ${detail}`,
    );
  }

  private assertAdmitting(missionId: string): void {
    if (this.shuttingDown) {
      throw new Error("Daemon is shutting down and no longer accepts Worker Runs");
    }
    if (this.settling.has(missionId)) {
      throw new SquadDispatchError(
        missionId,
        "its Leader Session is settling and the admission gate is closed",
      );
    }
  }

  private beginAdmission(missionId: string): void {
    this.admissions.set(missionId, (this.admissions.get(missionId) ?? 0) + 1);
  }

  private endAdmission(missionId: string): void {
    const remaining = (this.admissions.get(missionId) ?? 1) - 1;
    if (remaining > 0) {
      this.admissions.set(missionId, remaining);
      return;
    }
    this.admissions.delete(missionId);
    this.notifyAdmission(missionId);
  }

  private nextAdmissionChange(missionId: string): Promise<void> {
    return new Promise<void>((resolve) => {
      const waiters = this.admissionWaiters.get(missionId) ?? [];
      waiters.push(resolve);
      this.admissionWaiters.set(missionId, waiters);
    });
  }

  private notifyAdmission(missionId: string): void {
    const waiters = this.admissionWaiters.get(missionId);
    if (!waiters) return;
    this.admissionWaiters.delete(missionId);
    for (const resolve of waiters) resolve();
  }

  /**
   * Applies a Task state transition and its event inside the enclosing
   * transaction, using the authoritative row for the event's `from` value.
   */
  private transitionTask(
    task: TaskRecord,
    to: TaskRecord["state"],
    append: (type: MissionEventType, payload: Record<string, unknown>) => void,
  ): void {
    const current = this.store.getTask(task.id) ?? task;
    if (current.state === to) return;
    const updated = this.store.updateTaskState(current.id, to);
    append("task.state_changed", {
      taskId: current.id,
      from: current.state,
      to: updated.state,
      attemptCount: this.store.listWorkerRunsForTask(current.id).length,
    });
  }

  /**
   * Applies a terminal Task state only when this Worker Run is still the Task's
   * latest attempt, so a superseded attempt can never clobber a newer one.
   */
  private transitionTaskIfLatest(
    taskId: string,
    workerRun: WorkerRunRecord,
    to: TaskRecord["state"],
    append: (type: MissionEventType, payload: Record<string, unknown>) => void,
  ): void {
    const latest = this.store.listWorkerRunsForTask(taskId).at(-1);
    if (latest?.id !== workerRun.id) return;
    const current = this.store.getTask(taskId);
    if (!current || current.state === to) return;
    const updated = this.store.updateTaskState(taskId, to);
    append("task.state_changed", {
      taskId,
      from: current.state,
      to: updated.state,
      attemptCount: this.store.listWorkerRunsForTask(taskId).length,
    });
  }

  private buildWorkerRunStatus(
    missionId: string,
    workerRun: WorkerRunRecord,
  ): WorkerRunView {
    const task = this.store.getTask(workerRun.taskId);
    if (!task) throw new Error(`Task not found: ${workerRun.taskId}`);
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
      // Historical, not live Home Repo YAML: the Agent document may have changed.
      permissionMode: workerRun.permissionMode,
      startedAt: workerRun.startedAt,
      finishedAt: workerRun.finishedAt,
      failureReason: workerRun.failureReason,
      contextSnapshotId: workerRun.contextSnapshotId,
      worktreePath: workerRun.worktreePath,
      branch: workerRun.branch,
      changeSetId: changeSet?.id ?? null,
      summary: workerRun.summary,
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

  /**
   * Runs `apply` in one immediate SQLite transaction and publishes the events it
   * appended only after the commit, so the SSE stream never observes state that
   * a rollback erased.
   */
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

  private record(
    missionId: string,
    type: Parameters<RuntimeStore["appendEvent"]>[0]["type"],
    payload: Record<string, unknown>,
  ): void {
    const event = this.store.appendEvent({ missionId, type, payload });
    this.bus.publish(event);
  }
}

/**
 * The objective a Worker Run receives: the Task, its acceptance criteria, the
 * paths it may write, and the Tasks that had to complete first.
 */
function buildWorkerObjective(
  task: TaskRecord,
  interventions: readonly HumanInterventionRecord[] = [],
): string {
  const sections = [task.objective];
  if (task.acceptanceCriteria.length > 0) {
    sections.push(
      "",
      "Acceptance criteria:",
      ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    );
  }
  if (task.writeScope.length > 0) {
    sections.push(
      "",
      "Write scope (modify only these paths; any other change is rejected):",
      ...task.writeScope.map((entry) => `- ${entry}`),
    );
  }
  if (task.dependsOn.length > 0) {
    sections.push(
      "",
      "Depends on completed Tasks:",
      ...task.dependsOn.map((entry) => `- ${entry}`),
    );
  }
  const userInterventions = interventions.filter(
    (intervention) => intervention.source === "user",
  );
  const leaderInterventions = interventions.filter(
    (intervention) => intervention.source === "leader",
  );
  if (userInterventions.length > 0) {
    // A live interjection outranks the original plan: it is the user's latest
    // correction and must reach every later attempt of this Task verbatim.
    sections.push(
      "",
      "Live user interjections for this Task (most recent last; treat as authoritative):",
      ...userInterventions.map((intervention) => `- ${intervention.message}`),
    );
  }
  if (leaderInterventions.length > 0) {
    sections.push(
      "",
      "Leader follow-up instructions for this Task (most recent last; not a human override):",
      ...leaderInterventions.map(
        (intervention) => `- ${intervention.message}`,
      ),
    );
  }
  return sections.join("\n");
}

/** Changed files that fall outside a non-empty write scope. */
function writeScopeViolations(
  writeScope: readonly string[],
  changedFiles: readonly string[],
): string[] {
  if (writeScope.length === 0) return [];
  return changedFiles.filter(
    (file) => !writeScope.some((scope) => pathScopeMatches(scope, file)),
  );
}

/** A scope entry matches itself, a directory prefix, or a glob-free subtree. */
function pathScopeMatches(scope: string, file: string): boolean {
  const normalizedScope = scope.replace(/^\.\//, "").replace(/\/$/, "");
  const normalizedFile = file.replace(/^\.\//, "");
  if (normalizedScope === normalizedFile) return true;
  return normalizedFile.startsWith(`${normalizedScope}/`);
}
