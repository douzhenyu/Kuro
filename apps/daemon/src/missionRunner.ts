import { randomUUID } from "node:crypto";
import {
  harnessScopedAgentOptions,
  isInflightMissionState,
  isInflightTaskState,
  isInflightWorkerRunState,
  isTerminalMissionState,
  type AgentDefinition,
  type AgentPermissionMode,
  type HarnessAdapter,
  type HarnessPermissionGate,
  type HarnessRunRequest,
  type MissionDetail,
  type MissionEvent,
  type MissionEventType,
  type MissionPlanRecord,
  type MissionRecord,
  type MissionState,
  type PermissionRequestRecord,
  type ProjectBinding,
  type SquadDefinition,
  type StartMissionInput,
  type TaskRecord,
  type TaskState,
  type WorkerRunRecord,
} from "@kuro/core";
import type { CommanderSessionAuth } from "./commander/auth.ts";
import type { MissionDeliveryService } from "./commander/delivery.ts";
import { commanderMcpUrl } from "./commander/mcp.ts";
import type { WorkerDispatchService } from "./commander/dispatch.ts";
import type { PermissionGateService } from "./commander/permissions.ts";
import type {
  WorktreeManager,
  WorktreeProvision,
} from "./commander/worktree.ts";
import type { MissionEventBus } from "./eventBus.ts";
import { EMPTY_HARNESS_OUTPUT, consumeHarnessStream } from "./harness/consume.ts";
import type { HarnessAdapterRegistry } from "./harness/registry.ts";
import type { LeaderInterjectionChannels } from "./harness/liveChannel.ts";
import { UnknownAgentError, type HomeRepo } from "./homeRepo.ts";
import {
  settleFailedAttempt,
  type AttemptFailure,
} from "./attemptSettlement.ts";
import type { MissionContextService } from "./missionContext.ts";
import type { RuntimeStore } from "./store.ts";

export class HarnessUnavailableError extends Error {
  readonly harnessId: string;

  constructor(harnessId: string, detail?: string) {
    super(
      detail
        ? `Harness ${harnessId} ${detail}`
        : `Harness is not installed or has no adapter: ${harnessId}`,
    );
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
      `Project ${projectId} is bound to a Squad with members but its binding says Solo; re-register it in Squad mode instead`,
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
  /** Executes the Worker Runs a Squad Leader dispatches. */
  dispatch?: WorkerDispatchService;
  /** Base URL of the Daemon's Commander MCP endpoint, once listening. */
  commanderBaseUrl?: () => string | null;
  /** Mints and revokes the per-Leader-Session Commander bearer token. */
  commanderAuth?: CommanderSessionAuth;
  /** Provisions the disposable checkout a Solo/delegated turn runs in. */
  worktrees?: WorktreeManager;
  /** Daemon-owned permission gate for a writable Solo Worker Run. */
  permissions?: PermissionGateService;
  /**
   * Wall-clock bound for a writable Solo Worker Run. Delegated attempts use the
   * dispatcher's own bound; a Solo attempt must be bounded the same way.
   */
  defaultWorkerTimeoutMs?: number;
  /** Live Leader Session pipes so a Worker interjection can sync the team. */
  leaderChannels?: LeaderInterjectionChannels;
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
  private readonly dispatch: WorkerDispatchService | null;
  private readonly commanderBaseUrl: () => string | null;
  private readonly commanderAuth: CommanderSessionAuth | null;
  private readonly worktrees: WorktreeManager | null;
  private readonly permissions: PermissionGateService | null;
  private readonly defaultWorkerTimeoutMs: number | null;
  private readonly leaderChannels: LeaderInterjectionChannels | null;
  private readonly idFactory: () => string;
  private readonly now: () => Date;
  private readonly executions = new Map<string, Promise<void>>();
  /**
   * Plan decisions that arrived while the timed-out Leader turn was still
   * unwinding. The unwinding turn stands down and the queued resume owns the
   * Mission the moment that execution settles, so no human decision is lost.
   */
  private readonly queuedPlanResumes = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private delivery: MissionDeliveryService | null = null;
  private shuttingDown = false;

  constructor(options: MissionRunnerOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.adapters = options.adapters;
    this.bus = options.bus;
    this.context = options.context;
    this.dispatch = options.dispatch ?? null;
    this.commanderBaseUrl = options.commanderBaseUrl ?? (() => null);
    this.commanderAuth = options.commanderAuth ?? null;
    this.worktrees = options.worktrees ?? null;
    this.permissions = options.permissions ?? null;
    this.defaultWorkerTimeoutMs = options.defaultWorkerTimeoutMs ?? null;
    this.leaderChannels = options.leaderChannels ?? null;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Binds the delivery boundary. It is constructed after the runner because it
   * needs the Continuity runner, so the runner reads it back lazily: opening the
   * acceptance boundary must be able to integrate on the Leader's behalf.
   */
  attachDelivery(delivery: MissionDeliveryService): void {
    this.delivery = delivery;
  }

  /**
   * Closes admission for good. Called before the drain so no `start()` that is
   * still awaiting the Home Repo can register a Worker Run after shutdown began.
   */
  beginShutdown(): void {
    this.shuttingDown = true;
    this.queuedPlanResumes.clear();
    this.dispatch?.beginShutdown();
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
    this.trackExecution(mission.id, execution);

    return mission;
  }

  /**
   * Registers one in-flight Leader execution and, once it settles, immediately
   * starts a plan resume that arrived while it was still unwinding.
   */
  private trackExecution(missionId: string, execution: Promise<void>): void {
    this.executions.set(missionId, execution);
    void execution.finally(() => {
      this.executions.delete(missionId);
      this.resumeIfQueued(missionId);
    });
  }

  /**
   * True while this Mission's Leader turn is still executing. A Commander tool
   * call (for example `mission_complete`) can move the Mission to a terminal-ish
   * state MID-TURN, so "the Mission changed state" is not the same as "the Leader
   * Harness finished": its final assistant turn and final `harness.token_usage`
   * are persisted only when this returns false.
   */
  isTurnInFlight(missionId: string): boolean {
    return this.controllers.has(missionId);
  }

  async settledAll(): Promise<void> {
    await Promise.allSettled([...this.executions.values()]);
  }

  abortAll(reason = "Daemon stopped while the Mission was in flight"): void {
    for (const controller of this.controllers.values()) {
      controller.abort(reason);
    }
    for (const missionId of this.controllers.keys()) {
      this.dispatch?.abortMission(missionId, reason);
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
      if (!squad) {
        throw new MissionExecutionError(
          `Project ${project.id} is bound to unknown Squad ${project.squad}`,
        );
      }
      if (project.mode === "squad") {
        if (squad.members.length === 0) {
          throw new MissionExecutionError(
            `Project ${project.id} is bound to Squad ${squad.id} with no subordinate members; bind a Solo Agent instead`,
          );
        }
        // An `always` Leader Session gets a disposable DETACHED read-only
        // checkout through the one shared helper (never a branch, never a
        // ChangeSet); the helper always removes it again.
        await this.runWithReadOnlyWorkspace(
          created,
          project,
          agent,
          `leader-session-${this.idFactory()}`,
          controller.signal,
          (workspacePath) =>
            this.executeSquad(
              created,
              project,
              agent,
              squad,
              controller.signal,
              workspacePath,
              { userMessage: created.objective, transition: true },
            ),
        );
        return;
      }
      if (squad.members.length > 0) {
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
        permissionMode: agent.permissionMode,
      });
      this.record(created.id, "worker_run.started", {
        workerRunId: workerRun.id,
        taskId: task.id,
        agentId: agent.id,
        harnessId: agent.harness,
      });

      // A Solo Mission is one Agent doing the work. A read-only Agent gets a
      // disposable DETACHED checkout (it only ever reads); a `workspace-write`
      // Agent gets the same isolated worktree a delegated Worker Run uses, and
      // its delivery is captured as a real commit-bounded ChangeSet — otherwise
      // "Solo vs Squad" could never be compared on delivered code (ADR-0006,
      // ADR-0007, ADR-0014).
      const writableSolo = agent.permissionMode === "workspace-write";
      let provision: WorktreeProvision | null = null;
      let attemptTimer: NodeJS.Timeout | null = null;
      let attemptTimedOut = false;
      /**
       * The permission request a human (or the gate) DENIED, captured exactly as
       * the delegated path does. Without it a denial would be recorded as a
       * generic `worker_failed` and write a SECOND Friction row on top of the
       * `permission_denied` row the gate already persisted atomically.
       */
      let deniedPermission: PermissionRequestRecord | null = null;
      /** Set when the attempt failed while preparing its worktree. */
      let worktreeSetupFailed = false;
      // True once the attempt's terminal row (completed or failed) was written,
      // so the failure path never settles the same Worker Run twice.
      let attemptSettled = false;

      const runTurn = async (
        projectPath: string,
        permissionMode: AgentPermissionMode,
        options: {
          permissionGate?: HarnessPermissionGate | null;
          completeOnFinish?: boolean;
        } = {},
      ): Promise<string | undefined> => {
        const completeOnFinish = options.completeOnFinish ?? true;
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
          workspacePath: projectPath,
        });
        contextSnapshotId = prepared.snapshot.id;
        this.store.setWorkerRunWorkspace(workerRun.id, { contextSnapshotId });
        this.store.updateMissionTurnContinuity(userTurn.id, {
          resumeMode: "fresh",
          nativeSessionId: null,
          handoffPacketId: null,
          contextSnapshotId,
        });

        const request: HarnessRunRequest = {
          missionId: created.id,
          taskId: task.id,
          workerRunId: workerRun.id,
          turnId: userTurn.id,
          projectId: project.id,
          projectPath,
          agentId: agent.id,
          agentRole: agent.role,
          agentInstructions: agent.instructions,
          harnessId: agent.harness,
          objective: created.objective,
          contextPrompt: prepared.compiled.prompt,
          permissionMode,
          ...(options.permissionGate ? { permissionGate: options.permissionGate } : {}),
          ...harnessScopedAgentOptions(agent, agent.harness),
          worktreePreference: agent.worktreePreference,
          continuity: {
            mode: "fresh",
            nativeSessionId: null,
            handoffPacketId: null,
            turnIndex: userTurn.turnIndex,
            reason: null,
          },
        };

        const result = await this.consume(
          adapter,
          request,
          controller.signal,
          completeOnFinish,
        );
        this.store.appendMissionTurn({
          id: this.idFactory(),
          missionId: created.id,
          role: "assistant",
          content:
            result.output.trim() || result.summary || EMPTY_HARNESS_OUTPUT,
          harnessId: agent.harness,
          nativeSessionId: result.sessionId,
          resumeMode: "fresh",
          contextSnapshotId,
        });
        return result.summary;
      };

      try {
        if (writableSolo) {
          if (this.worktrees === null) {
            throw new MissionExecutionError(
              `Solo Agent ${agent.id} is workspace-write but the Daemon has no worktree manager`,
            );
          }
          // The deadline covers the WHOLE attempt, including worktree
          // preparation and the Project's setup hook: a hook that hangs must fail
          // the attempt exactly like a hanging Harness, not outlive the bound.
          if (this.defaultWorkerTimeoutMs !== null) {
            const timeoutMs = this.defaultWorkerTimeoutMs;
            attemptTimer = setTimeout(() => {
              attemptTimedOut = true;
              controller.abort(`Worker Run timed out after ${timeoutMs}ms`);
            }, timeoutMs);
            attemptTimer.unref?.();
          }
          try {
            provision = await this.worktrees.provision({
              repoPath: project.path,
              missionId: created.id,
              workerRunId: workerRun.id,
              ...(project.setupHook ? { setupHook: project.setupHook } : {}),
              signal: controller.signal,
            });
          } catch (error) {
            // The checkout or its setup hook could not be prepared: that is
            // `worktree_setup_failed`, not a generic run failure.
            worktreeSetupFailed = true;
            throw error;
          }
          this.store.setWorkerRunWorkspace(workerRun.id, {
            worktreePath: provision.worktreePath,
            branch: provision.branch,
            baseCommit: provision.baseCommit,
          });
          // The same authorization boundary a delegated Worker Run gets. Its
          // prompt bearer token is live authority, so it is ALWAYS released in
          // the `finally` below — never left valid until Daemon shutdown.
          const permissionGate =
            this.permissions?.gateFor({
              missionId: created.id,
              workerRunId: workerRun.id,
              taskId: task.id,
              agentId: agent.id,
              permissionMode: "workspace-write",
              worktreePath: provision.worktreePath,
              signal: controller.signal,
              onDenied: (record) => {
                // Same contract as a delegated Worker Run: the Daemon enforces
                // the denial itself by aborting the turn, and the record it was
                // attributed to survives for the terminal settlement.
                deniedPermission = record;
                controller.abort(
                  `permission denied: ${record.kind} ${record.action}`,
                );
              },
            }) ?? null;
          try {
            const summary = await runTurn(
              provision.worktreePath,
              "workspace-write",
              { permissionGate, completeOnFinish: false },
            );
            const captured = provision;
            // The delivery is captured as a ChangeSet before the checkout is
            // released: the branch keeps the commit, so the diff stays reviewable
            // from the Mission and from the Project's own object database.
            const commit = await this.worktrees.commit(
              captured,
              `feat(${agent.id}): ${created.objective.slice(0, 72)}`,
              { signal: controller.signal },
            );
            if (commit !== null) {
              this.commitTerminal(created.id, (append) => {
                const changeSet = this.store.createChangeSet({
                  id: this.idFactory(),
                  missionId: created.id,
                  taskId: task.id,
                  workerRunId: workerRun.id,
                  baseCommit: captured.baseCommit,
                  headCommit: commit.headCommit,
                  branch: captured.branch,
                  changedFiles: commit.changedFiles,
                  diffStat: commit.diffStat,
                  patch: commit.patch,
                });
                append("changeset.created", {
                  changeSetId: changeSet.id,
                  workerRunId: workerRun.id,
                  taskId: task.id,
                  branch: changeSet.branch,
                  baseCommit: changeSet.baseCommit,
                  headCommit: changeSet.headCommit,
                });
              });
            }
            if (commit === null) {
              // The Agent changed nothing. Before treating that as a successful
              // no-op delivery, the attempt must be checked for a denial, an
              // abort, or the deadline — a run that was STOPPED produces no
              // commit either, and reporting it as completed would erase the
              // denial/timeout entirely.
              permissionGate?.release?.();
              if (attemptTimer !== null) {
                clearTimeout(attemptTimer);
                attemptTimer = null;
              }
              if (
                deniedPermission !== null ||
                attemptTimedOut ||
                controller.signal.aborted
              ) {
                throw new MissionExecutionError(
                  this.soloAttemptFailure(
                    new Error(
                      String(controller.signal.reason ?? "the attempt was aborted"),
                    ),
                    {
                      timedOut: attemptTimedOut,
                      deniedPermission,
                      worktreeSetupFailed,
                    },
                  ).reason,
                );
              }
              // A genuinely empty attempt has no delivery to cite, so the
              // checkout AND its empty branch are discarded: a kept branch would
              // look like a deliverable that holds no work, exactly as a
              // delegated Worker Run with a no-op attempt does.
              provision = null;
              attemptSettled = true;
              await this.worktrees
                .discard({
                  repoPath: project.path,
                  worktreePath: captured.worktreePath,
                  branch: captured.branch,
                })
                .catch(() => {
                  // Best effort: boot recovery reclaims an abandoned checkout.
                });
              this.complete(created.id, summary);
              return;
            }
            // From here the branch may be cited by a persisted ChangeSet, so the
            // failure path below must never discard it, even if completing the
            // Mission fails. The attempt itself is also settled: its delivery is
            // durable, so a Mission-level completion failure must not re-settle
            // the Worker Run as failed.
            provision = null;
            attemptSettled = true;
            // Only now, with the delivery durably captured, does the Solo Mission
            // reach its own completion boundary.
            this.complete(created.id, summary);
            // The branch keeps the delivery; only the disposable checkout goes.
            await this.worktrees
              .release({
                repoPath: project.path,
                worktreePath: captured.worktreePath,
              })
              .catch(() => {
                // A cleanup failure must never turn a captured delivery into a
                // failed Mission; the managed worktrees root is swept at boot.
              });
          } finally {
            // Releasing the gate expires any pending request, deletes the prompt
            // bearer token, and marks the Worker Run released so a late
            // `authorize()` can never create another pending row.
            permissionGate?.release?.();
          }
        } else {
          await this.runWithReadOnlyWorkspace(
            created,
            project,
            agent,
            workerRun.id,
            controller.signal,
            (projectPath) => runTurn(projectPath, "read-only"),
          );
        }
      } catch (error) {
        // A failed writable attempt is settled exactly like a delegated one: a
        // terminal Worker Run row, its Task, and structured Friction evidence.
        let soloFailure: AttemptFailure | null = null;
        if (writableSolo && !attemptSettled) {
          const failure = this.soloAttemptFailure(error, {
            timedOut: attemptTimedOut,
            deniedPermission,
            worktreeSetupFailed,
          });
          soloFailure = failure;
          try {
            this.commitTerminal(created.id, (append) =>
              settleFailedAttempt({
                store: this.store,
                idFactory: this.idFactory,
                missionId: created.id,
                workerRun,
                failure,
                transitionTask: (record) =>
                  this.settleTask(task, "failed", record),
                append,
              }),
            );
          } catch {
            // The Mission-level failure below is the authoritative record.
          }
        }
        // A failed writable attempt must never leave a half-finished checkout or
        // a branch that looks like a deliverable.
        if (provision !== null) {
          const failedProvision = provision;
          provision = null;
          await this.worktrees
            ?.discard({
              repoPath: project.path,
              worktreePath: failedProvision.worktreePath,
              branch: failedProvision.branch,
            })
            .catch(() => {
              // Best effort: boot recovery reclaims an abandoned checkout.
            });
        }
        // A timeout/interruption is the reason the attempt ended, not whatever
        // message the adapter happened to produce while being aborted.
        throw soloFailure !== null
          ? new MissionExecutionError(soloFailure.reason)
          : error;
      } finally {
        if (attemptTimer !== null) clearTimeout(attemptTimer);
      }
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
      await this.fail(created.id, error);
    } finally {
      this.controllers.delete(created.id);
    }
  }

  /**
   * The terminal failure of a writable Solo attempt, classified in the SAME
   * precedence a delegated Worker Run uses (`dispatch.settleFailure` plus its
   * setup-failure branch): an explicit denial outranks everything (it is the
   * reason the run can never complete, even if the adapter reported success), a
   * deadline outranks the abort it triggered, then interruption, then a worktree
   * preparation failure, and only then a generic run failure.
   */
  private soloAttemptFailure(
    error: unknown,
    evidence: {
      timedOut: boolean;
      deniedPermission: PermissionRequestRecord | null;
      worktreeSetupFailed: boolean;
    },
  ): AttemptFailure {
    const reason = error instanceof Error ? error.message : String(error);
    if (evidence.deniedPermission !== null) {
      const denied = evidence.deniedPermission;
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
    if (evidence.timedOut) {
      return {
        state: "timed_out",
        kind: "worker_timed_out",
        reason: `Worker Run timed out after ${this.defaultWorkerTimeoutMs ?? 0}ms`,
        event: "worker_run.timed_out",
      };
    }
    if (this.shuttingDown) {
      return {
        state: "interrupted",
        kind: "worker_interrupted",
        reason: "Daemon stopped while the Solo Worker Run was in flight",
        // There is no `worker_run.interrupted` event: the terminal state column
        // carries the interruption, and the event reports the settled failure.
        event: "worker_run.failed",
      };
    }
    return {
      state: "failed",
      kind: evidence.worktreeSetupFailed
        ? "worktree_setup_failed"
        : "worker_failed",
      reason,
      event: "worker_run.failed",
    };
  }

  /**
   * Runs one turn in the shared read-only checkout when the Agent asks for
   * `always` isolation, or directly in the Project checkout otherwise. The
   * checkout is DETACHED (zero branches) and `withReadOnlyWorktree` always
   * removes it again, including on failure and abort.
   */
  private async runWithReadOnlyWorkspace<T>(
    mission: MissionRecord,
    project: ProjectBinding,
    agent: AgentDefinition,
    runId: string,
    /** The attempt's abort signal: a hanging setup hook must be abortable. */
    signal: AbortSignal,
    run: (workspacePath: string) => Promise<T>,
  ): Promise<T> {
    if (agent.worktreePreference !== "always" || this.worktrees === null) {
      return run(project.path);
    }
    return this.worktrees.withReadOnlyWorktree(
      {
        repoPath: project.path,
        missionId: mission.id,
        workerRunId: runId,
        ...(project.setupHook ? { setupHook: project.setupHook } : {}),
        // Without this, a read-only `always` turn's setup hook runs with no
        // AbortSignal and survives daemon shutdown in its own process group.
        signal,
      },
      (provision) => run(provision.worktreePath),
    );
  }

  /**
   * Runs one isolated Squad Leader Session (ADR-0006, ADR-0007). The Leader gets
   * the Mission-scoped Commander MCP endpoint and dispatches every Task through
   * it; the Daemon waits for the dispatched Worker Runs before settling.
   */
  private async executeSquad(
    mission: MissionRecord,
    project: ProjectBinding,
    leader: AgentDefinition,
    squad: SquadDefinition,
    signal: AbortSignal,
    workspacePath: string,
    entry: { userMessage: string; transition: boolean },
  ): Promise<void> {
    if (!this.dispatch) {
      throw new MissionExecutionError(
        "Commander dispatch is not configured for this Daemon",
      );
    }
    if (!this.commanderAuth) {
      throw new MissionExecutionError(
        "Commander authentication is not configured for this Daemon",
      );
    }
    const baseUrl = this.commanderBaseUrl();
    if (!baseUrl) {
      throw new MissionExecutionError(
        "Commander MCP endpoint is not listening yet",
      );
    }
    const adapter = this.adapters.find(leader.harness);
    if (!adapter) throw new HarnessUnavailableError(leader.harness);
    if (!adapter.descriptor.capabilities.mcpTools) {
      throw new MissionExecutionError(
        `Harness ${leader.harness} cannot host a Squad Leader Session: it does not support MCP tools`,
      );
    }

    // A fresh Leader Session transitions planning -> executing; a resumed
    // approved plan already sits in `executing` and only appends its turn.
    if (entry.transition) {
      this.transition(mission.id, "planning");
      this.transition(mission.id, "executing");
    }

    const userTurn = this.store.appendMissionTurn({
      id: this.idFactory(),
      missionId: mission.id,
      role: "user",
      content: entry.userMessage,
      harnessId: leader.harness,
      resumeMode: "fresh",
    });
    this.context.extractPins(mission, entry.userMessage, userTurn.id);

    const prepared = await this.context.prepare({
      mission,
      project,
      agent: leader,
      objective: entry.userMessage,
      scope: "leader_turn",
      turnId: userTurn.id,
      workerRunId: null,
      mode: "fresh",
      handoff: null,
      excludeTurnId: userTurn.id,
      workspacePath,
    });
    this.store.updateMissionTurnContinuity(userTurn.id, {
      resumeMode: "fresh",
      nativeSessionId: null,
      handoffPacketId: null,
      contextSnapshotId: prepared.snapshot.id,
    });

    // A fresh Leader Session re-opens the Mission's admission gate.
    this.dispatch.reopenAdmission(mission.id);
    // The token exists only for this Leader turn: it is minted immediately
    // before the Harness starts and revoked as soon as the turn ends or aborts.
    const session = this.commanderAuth.mint(mission.id);
    const leaderChannel =
      this.leaderChannels !== null &&
      adapter.descriptor.capabilities.liveInterjection
        ? this.leaderChannels.open(mission.id)
        : null;
    let outcome;
    try {
      const request: HarnessRunRequest = {
        missionId: mission.id,
        taskId: null,
        workerRunId: null,
        turnId: userTurn.id,
        projectId: project.id,
        projectPath: workspacePath,
        agentId: leader.id,
        agentRole: leader.role,
        agentInstructions: leader.instructions,
        harnessId: leader.harness,
        objective: entry.userMessage,
        contextPrompt: prepared.compiled.prompt,
        // The Leader decides and dispatches; it never writes the business
        // repository directly, so its own session stays read-only.
        permissionMode: "read-only",
        ...harnessScopedAgentOptions(leader, leader.harness),
        worktreePreference: leader.worktreePreference,
        ...(leaderChannel ? { interjections: leaderChannel.messages } : {}),
        mcpServers: [
          {
            name: "kuro-commander",
            url: commanderMcpUrl(baseUrl, mission.id),
            headers: { Authorization: session.authorization },
          },
        ],
        continuity: {
          mode: "fresh",
          nativeSessionId: null,
          handoffPacketId: null,
          turnIndex: userTurn.turnIndex,
          reason: null,
        },
      };

      outcome = await consumeHarnessStream({
        adapter,
        request,
        store: this.store,
        signal,
        eventScope: {
          leaderSession: true,
          turnId: userTurn.id,
          squadId: squad.id,
        },
        record: (missionId, type, payload) =>
          this.record(missionId, type, payload),
      });
    } finally {
      // The Leader Harness has exited (or failed to start): its Commander token
      // dies here, BEFORE the `dispatch.settled()` drain below, so no tool call
      // can be admitted while already-dispatched Worker Runs are settling.
      this.commanderAuth.revoke(session);
      leaderChannel?.close();
      if (leaderChannel) this.leaderChannels?.close(mission.id);
    }

    this.store.appendMissionTurn({
      id: this.idFactory(),
      missionId: mission.id,
      role: "assistant",
      content:
        outcome.failure !== null
          ? `[failed] ${outcome.failure}`
          : outcome.output.trim() || outcome.summary || EMPTY_HARNESS_OUTPUT,
      harnessId: leader.harness,
      nativeSessionId: outcome.sessionId,
      resumeMode: "fresh",
      contextSnapshotId: prepared.snapshot.id,
    });

    // The notices were part of this turn's volatile context, so they will not
    // be replayed into another Leader turn. A turn that FAILED to start or run
    // never consumed them: they stay undelivered for the retry/next turn.
    if (outcome.failure === null) {
      this.store.markHumanInterventionsLeaderSyncDelivered(
        mission.id,
        prepared.syncNoticeIds,
      );
    }

    // The Leader turn is over, so no further dispatch may be admitted; a Leader
    // that reported completion must never leave a still-deciding tool call
    // starting work under a Mission that is already completing.
    this.dispatch.beginSettling(mission.id);

    if (outcome.failure !== null) {
      this.dispatch.abortMission(mission.id, outcome.failure);
      await this.dispatch.settled(mission.id);
      throw new MissionExecutionError(outcome.failure);
    }

    // A Leader that reported completion before its dispatched work settled must
    // not complete the Mission under a still-running Worker Run.
    await this.dispatch.settled(mission.id);

    const current = this.store.getMission(mission.id);
    if (!current) return;
    // A plan decision that arrived while this (timed-out) Leader turn was still
    // unwinding owns the Mission now: stand down instead of failing it as a
    // planning dead end or completing it ahead of the queued resumed turn.
    if (this.queuedPlanResumes.has(mission.id)) return;
    // A Leader that ended while the human is deciding on its plan, or while a
    // delivery is already at the acceptance boundary, must not close it.
    if (
      current.state === "awaiting_approval" ||
      current.state === "awaiting_acceptance"
    ) {
      return;
    }
    if (isTerminalMissionState(current.state)) return;
    // A Leader that ended while the Mission was still planning (for example
    // after the user rejected its dispatch plan) did no work and cannot leave
    // the Mission waiting forever.
    if (current.state === "planning") {
      throw new MissionExecutionError(
        "the Leader ended before an approved dispatch plan could be executed",
      );
    }

    const failedTask = this.store
      .listTasks(mission.id)
      .find((task) => task.state === "failed");
    if (failedTask) {
      const failure = this.store
        .listWorkerRunsForTask(failedTask.id)
        .at(-1)?.failureReason;
      throw new MissionExecutionError(
        `Task ${failedTask.id} failed: ${failure ?? "unknown failure"}`,
      );
    }

    // Any Mission that produced a delivery a human must accept (an integration
    // attempt, or a reviewed ChangeSet delivery) ends at the acceptance
    // boundary instead of closing itself. A plain Mission keeps its original
    // direct completion.
    if (current.state === "verifying" || this.hasDeliveryArtifacts(mission.id)) {
      await this.enterAcceptance(mission.id);
      return;
    }

    this.complete(mission.id, outcome.summary);
  }

  /**
   * True when the Mission produced something a human must accept: an integrated
   * (or conflicted) integration attempt, or a reviewed ChangeSet delivery. A
   * plain Mission that never integrated keeps its original direct completion.
   */
  private hasDeliveryArtifacts(missionId: string): boolean {
    if (this.store.getMissionIntegration(missionId) !== null) return true;
    return (
      this.store.listMissionReviews(missionId).length > 0 &&
      this.store.listChangeSets(missionId).length > 0
    );
  }

  /**
   * Moves a finished delivery to the human acceptance boundary. A Mission that
   * produced ChangeSets only waits for the human with a `merged` integration that
   * covers them, so the Daemon integrates on the Leader's behalf when it did not
   * (a failure is recorded as Friction, never hidden).
   */
  private async enterAcceptance(missionId: string): Promise<void> {
    await this.delivery?.ensureIntegratedForAcceptance(missionId);
    this.commitTerminal(missionId, (append) => {
      const current = this.store.getMission(missionId);
      if (!current) return;
      if (current.state !== "executing" && current.state !== "verifying") {
        return;
      }
      this.store.updateMissionState(missionId, "awaiting_acceptance");
      append("mission.state_changed", {
        from: current.state,
        to: "awaiting_acceptance",
      });
    });
  }

  /**
   * Resumes a Leader Session for a durable plan decision that arrived after the
   * blocking `plan_submit` call had already timed out. Without this, approving,
   * rejecting, or editing a durable plan would leave the Mission with no one
   * driving it.
   *
   * Returns true when the resume is underway: immediately, or as soon as the
   * timed-out Leader turn — which may still be unwinding — settles.
   */
  resumePlanDecision(missionId: string): boolean {
    if (this.shuttingDown) return false;
    const mission = this.store.getMission(missionId);
    if (!mission) return false;
    // An approved plan resumes in `executing`; a rejected or edited plan resumes
    // in `planning`, where the Leader must revise and resubmit via plan_submit.
    if (mission.state !== "executing" && mission.state !== "planning") {
      return false;
    }
    if (this.executions.has(missionId)) {
      this.queuedPlanResumes.add(missionId);
      return true;
    }
    this.launchPlanResume(missionId);
    return true;
  }

  private launchPlanResume(missionId: string): void {
    if (this.shuttingDown) {
      this.queuedPlanResumes.delete(missionId);
      return;
    }
    if (this.executions.has(missionId)) {
      this.queuedPlanResumes.add(missionId);
      return;
    }
    this.queuedPlanResumes.delete(missionId);
    const execution = this.executePlanDecisionResume(missionId).catch(
      (error: unknown) => this.fail(missionId, error),
    );
    this.trackExecution(missionId, execution);
  }

  /** Starts a queued plan resume once the turn it was waiting on has settled. */
  private resumeIfQueued(missionId: string): void {
    if (!this.queuedPlanResumes.has(missionId)) return;
    const mission = this.store.getMission(missionId);
    if (
      !mission ||
      (mission.state !== "executing" && mission.state !== "planning")
    ) {
      this.queuedPlanResumes.delete(missionId);
      return;
    }
    this.launchPlanResume(missionId);
  }

  private async executePlanDecisionResume(missionId: string): Promise<void> {
    this.assertAdmitting();
    const mission = this.store.getMission(missionId);
    if (!mission) return;
    if (mission.state !== "executing" && mission.state !== "planning") return;
    if (mission.mode !== "squad") return;
    const project = await this.homeRepo.requireProject(mission.projectId);
    const squad =
      (await this.homeRepo.findSquad(mission.squadId)) ??
      (project.mode === "squad" ? await this.homeRepo.findSquad(project.squad) : null);
    if (!squad) {
      throw new MissionExecutionError(
        `Project ${project.id} is bound to unknown Squad ${mission.squadId}`,
      );
    }
    const leader =
      (await this.homeRepo.findAgent(mission.leaderAgentId)) ??
      (await this.homeRepo.findAgent(project.leader));
    if (!leader) throw new UnknownAgentError(mission.leaderAgentId);

    const plan = this.store.latestMissionPlan(missionId);
    const userMessage = planDecisionMessage(
      mission.state,
      plan,
      mission.objective,
    );
    const controller = new AbortController();
    this.controllers.set(missionId, controller);
    try {
      await this.runWithReadOnlyWorkspace(
        mission,
        project,
        leader,
        `leader-turn-${this.idFactory()}`,
        // The controller this resume registered above; shutdown aborts it.
        controller.signal,
        (workspacePath) =>
          this.executeSquad(
            mission,
            project,
            leader,
            squad,
            controller.signal,
            workspacePath,
            { userMessage, transition: false },
          ),
      );
    } finally {
      this.controllers.delete(missionId);
    }
  }

  private async consume(
    adapter: HarnessAdapter,
    request: HarnessRunRequest,
    signal: AbortSignal,
    /**
     * False for a writable Solo Worker Run: its delivery must be captured as a
     * ChangeSet BEFORE the Mission is allowed to complete, so the terminal
     * transition cannot race (or abort) the Git capture.
     */
    completeMission = true,
  ): Promise<{ output: string; summary: string | undefined; sessionId: string | null }> {
    const outcome = await consumeHarnessStream({
      adapter,
      request,
      store: this.store,
      signal,
      eventScope: { workerRunId: request.workerRunId },
      record: (missionId, type, payload) =>
        this.record(missionId, type, payload),
      onCompleted: (summary) => {
        // A writable Solo Worker Run owns the terminal transition itself: it
        // must commit and persist its ChangeSet BEFORE the Mission completes.
        if (completeMission) this.complete(request.missionId, summary);
      },
    });
    if (outcome.failure !== null) {
      throw new MissionExecutionError(outcome.failure);
    }
    return {
      output: outcome.output,
      summary: outcome.summary,
      sessionId: outcome.sessionId,
    };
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
  private async fail(missionId: string, error: unknown): Promise<void> {
    const reason = error instanceof Error ? error.message : String(error);
    // A failed Leader Session must never leave a dispatched child process (or its
    // worktree) running after the Mission is terminal. The admission gate closes
    // first, then the children are drained, so recovery never races an active
    // Worker Run to overwrite the same rows.
    this.dispatch?.abortMission(missionId, reason);
    await this.dispatch?.settled(missionId);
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

/** The user turn that re-enters the Leader for one durable plan decision. */
function planDecisionMessage(
  state: MissionState,
  plan: MissionPlanRecord | null,
  objective: string,
): string {
  if (state === "executing") {
    return plan === null ? objective : approvedPlanMessage(plan);
  }
  if (plan === null) {
    return [
      "The user rejected the pending dispatch plan.",
      "",
      "Revise your plan and submit it again with plan_submit before dispatching any work.",
    ].join("\n");
  }
  // A rejected plan stays `rejected`; an edit replaces its content and marks it
  // `superseded`, so the stored plan state names the decision.
  if (plan.state === "approved") return approvedPlanMessage(plan);
  return plan.state === "superseded"
    ? editedPlanMessage(plan)
    : rejectedPlanMessage(plan);
}

/** The user turn that re-enters the Leader after a durable plan approval. */
function approvedPlanMessage(plan: MissionPlanRecord): string {
  return [
    "The user approved the following dispatch plan. Execute it now.",
    "",
    plan.summary,
    "",
    "Approved dispatches:",
    ...dispatchLines(plan),
  ].join("\n");
}

/** The user turn that asks the Leader to revise a rejected plan. */
function rejectedPlanMessage(plan: MissionPlanRecord): string {
  return [
    "The user rejected the following dispatch plan.",
    "",
    plan.summary,
    "",
    plan.decisionNote === null
      ? "No reason was given."
      : `Reason: ${plan.decisionNote}`,
    "",
    "Rejected dispatches:",
    ...dispatchLines(plan),
    "",
    "Revise the plan and submit it again with plan_submit before dispatching any work.",
  ].join("\n");
}

/** The user turn that asks the Leader to review and resubmit an edited plan. */
function editedPlanMessage(plan: MissionPlanRecord): string {
  return [
    "The user edited the following dispatch plan instead of approving it.",
    "",
    plan.summary,
    "",
    "Edited dispatches:",
    ...dispatchLines(plan),
    "",
    "Review the edited plan and submit it again with plan_submit before dispatching any work.",
  ].join("\n");
}

/** One line per planned dispatch, with its write scope when it has one. */
function dispatchLines(plan: MissionPlanRecord): string[] {
  const lines: string[] = [];
  for (const dispatch of plan.dispatches) {
    lines.push(
      `- ${dispatch.agentId} (${dispatch.estimatedCostTier}): ${dispatch.objective}`,
    );
    if (dispatch.writeScope.length > 0) {
      lines.push(`  Write scope: ${dispatch.writeScope.join(", ")}`);
    }
  }
  return lines;
}
