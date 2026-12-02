import { randomUUID } from "node:crypto";
import {
  harnessScopedAgentOptions,
  isInflightMissionState,
  isSoloSquad,
  type AgentDefinition,
  type HandoffReason,
  type HarnessAdapter,
  type HarnessContinuity,
  type HarnessId,
  type HarnessMcpServer,
  type HarnessRunRequest,
  type MissionFollowUpInput,
  type MissionRecord,
  type MissionResumeMode,
  type MissionTurnRecord,
  type MissionTurnResult,
  type ProjectBinding,
  type SquadDefinition,
} from "@kuro/core";
import type {
  CommanderSession,
  CommanderSessionAuth,
} from "./commander/auth.ts";
import { commanderMcpUrl } from "./commander/mcp.ts";
import type { WorkerDispatchService } from "./commander/dispatch.ts";
import type { WorktreeManager } from "./commander/worktree.ts";
import type { MissionEventBus } from "./eventBus.ts";
import {
  EMPTY_HARNESS_OUTPUT,
  consumeHarnessStream,
  type HarnessStreamOutcome,
} from "./harness/consume.ts";
import type { LeaderInterjectionChannels } from "./harness/liveChannel.ts";
import type { HarnessAdapterRegistry } from "./harness/registry.ts";
import { UnknownAgentError, type HomeRepo } from "./homeRepo.ts";
import type { MissionContextService } from "./missionContext.ts";
import {
  DaemonShuttingDownError,
  HarnessUnavailableError,
} from "./missionRunner.ts";
import type { RuntimeStore } from "./store.ts";

export class MissionNotFoundError extends Error {
  readonly missionId: string;

  constructor(missionId: string) {
    super(`Mission not found: ${missionId}`);
    this.name = "MissionNotFoundError";
    this.missionId = missionId;
  }
}

/** The Mission is still executing its initial Worker Run. */
export class MissionInFlightError extends Error {
  readonly missionId: string;

  constructor(missionId: string) {
    super(`Mission ${missionId} is still in flight; wait for it to settle`);
    this.name = "MissionInFlightError";
    this.missionId = missionId;
  }
}

/** A second follow-up would interleave two turns of one canonical transcript. */
export class MissionTurnInProgressError extends Error {
  readonly missionId: string;

  constructor(missionId: string) {
    super(`A follow-up turn is already running for Mission ${missionId}`);
    this.name = "MissionTurnInProgressError";
    this.missionId = missionId;
  }
}

export interface ContinuityRunnerOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  adapters: HarnessAdapterRegistry;
  bus: MissionEventBus;
  context: MissionContextService;
  /** Mints and revokes a Commander token for a Squad follow-up Leader turn. */
  commanderAuth?: CommanderSessionAuth;
  /** Base URL of the Commander MCP endpoint, once the Daemon is listening. */
  commanderBaseUrl?: () => string | null;
  /** Settles Worker Runs a Squad follow-up turn dispatched. */
  dispatch?: WorkerDispatchService;
  /** Provisions the disposable read-only checkout of an `always` Leader. */
  worktrees?: WorktreeManager;
  /** Live Leader Session pipes so a Worker interjection can sync the team. */
  leaderChannels?: LeaderInterjectionChannels;
  idFactory?: () => string;
}

/**
 * Executes follow-up Leader turns against the canonical transcript (ADR-0008).
 * A same-Harness turn prefers native session resume; a Harness switch, a missing
 * session, or a broken resume deterministically falls back to a Handoff Packet.
 */
export class ContinuityRunner {
  private readonly store: RuntimeStore;
  private readonly homeRepo: HomeRepo;
  private readonly adapters: HarnessAdapterRegistry;
  private readonly bus: MissionEventBus;
  private readonly context: MissionContextService;
  private readonly commanderAuth: CommanderSessionAuth | null;
  private readonly commanderBaseUrl: () => string | null;
  private readonly workerDispatch: WorkerDispatchService | null;
  private readonly worktrees: WorktreeManager | null;
  private readonly leaderChannels: LeaderInterjectionChannels | null;
  private readonly idFactory: () => string;
  private readonly active = new Set<string>();
  /**
   * The abort handle of each in-flight follow-up Leader turn. A follow-up runs a
   * real Harness process, so `stop()` must be able to abort it: otherwise a
   * parent-EOF shutdown would exit the Daemon while a follow-up Harness (and its
   * descendants) kept running with nobody left to reap them.
   */
  private readonly controllers = new Map<string, AbortController>();
  /** Every in-flight follow-up execution, so a shutdown can wait for all. */
  private readonly executions = new Set<Promise<unknown>>();
  private shuttingDown = false;

  constructor(options: ContinuityRunnerOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.adapters = options.adapters;
    this.bus = options.bus;
    this.context = options.context;
    this.commanderAuth = options.commanderAuth ?? null;
    this.commanderBaseUrl = options.commanderBaseUrl ?? (() => null);
    this.workerDispatch = options.dispatch ?? null;
    this.worktrees = options.worktrees ?? null;
    this.leaderChannels = options.leaderChannels ?? null;
    this.idFactory = options.idFactory ?? (() => randomUUID());
  }

  /** True while a follow-up Leader turn for this Mission is executing. */
  isTurnInFlight(missionId: string): boolean {
    return this.active.has(missionId);
  }

  /** Closes admission for new follow-up turns (shutdown has begun). */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  /**
   * Aborts every in-flight follow-up turn. The abort reaches the Harness adapter,
   * which terminates its process group, and the Worker Runs that turn dispatched.
   */
  abortAll(reason = "Daemon stopped while a Leader turn was in flight"): void {
    for (const [missionId, controller] of this.controllers) {
      controller.abort(reason);
      this.workerDispatch?.abortMission(missionId, reason);
    }
  }

  /** Waits for every follow-up execution already started. */
  async settledAll(): Promise<void> {
    await Promise.allSettled([...this.executions]);
  }

  async followUp(
    missionId: string,
    input: MissionFollowUpInput,
    options: { allowExecuting?: boolean } = {},
  ): Promise<MissionTurnResult> {
    if (this.shuttingDown) throw new DaemonShuttingDownError();
    const mission = this.store.getMission(missionId);
    if (!mission) throw new MissionNotFoundError(missionId);
    // A polish request re-enters execution inside a Mission already at the
    // acceptance boundary; that internal caller may run the turn while the
    // Mission is `executing` because the Daemon itself made the transition.
    const polishing =
      options.allowExecuting === true && mission.state === "executing";
    if (isInflightMissionState(mission.state) && !polishing) {
      throw new MissionInFlightError(missionId);
    }
    if (this.active.has(missionId)) {
      throw new MissionTurnInProgressError(missionId);
    }
    this.active.add(missionId);
    const controller = new AbortController();
    this.controllers.set(missionId, controller);
    const execution = this.execute(mission, input, controller.signal);
    this.executions.add(execution);
    try {
      return await execution;
    } finally {
      this.executions.delete(execution);
      this.controllers.delete(missionId);
      this.active.delete(missionId);
    }
  }

  private async execute(
    mission: MissionRecord,
    input: MissionFollowUpInput,
    signal: AbortSignal,
  ): Promise<MissionTurnResult> {
    const project = await this.homeRepo.requireProject(mission.projectId);
    // Resolve the Squad and the Leader as ONE coherent pair. The Mission keeps
    // the Squad it started with; only when that Squad was deleted does the
    // Project's CURRENT binding become authoritative for BOTH. Taking the old
    // Leader and the new Squad separately could pair a Leader with a Squad it
    // is not even the leader of (or dispatch itself as a subordinate).
    const missionSquad =
      mission.mode === "squad"
        ? await this.homeRepo.findSquad(mission.squadId)
        : null;
    let squad: SquadDefinition | null = null;
    let leaderAgentId = mission.leaderAgentId;
    if (mission.mode === "squad") {
      if (missionSquad !== null) {
        squad = missionSquad;
        leaderAgentId = missionSquad.leader;
      } else if (project.mode === "squad") {
        const boundSquad = await this.homeRepo.findSquad(project.squad);
        squad = boundSquad;
        leaderAgentId = boundSquad?.leader ?? project.leader;
      } else {
        // A Project rebound to Solo has no Commander surface: the follow-up is
        // a plain Solo turn through the Project's current Leader.
        leaderAgentId = project.leader;
      }
    }
    // A same-Squad Leader that was deleted falls back to the Project's current
    // Leader, which is always a real Agent for a valid binding.
    const agent =
      (await this.homeRepo.findAgent(leaderAgentId)) ??
      (await this.homeRepo.findAgent(project.leader));
    if (!agent) throw new UnknownAgentError(leaderAgentId);

    // Resolve continuity before appending the user turn: that turn is part of
    // the current request, not evidence about the previous Harness.
    const previous = [...this.store.listMissionTurns(mission.id)]
      .reverse()
      .find((turn) => turn.harnessId !== null);
    const targetHarness = input.harnessId ?? previous?.harnessId ?? agent.harness;
    const adapter = this.adapters.find(targetHarness);
    if (!adapter) throw new HarnessUnavailableError(targetHarness);
    // A Squad follow-up turn is another Leader Session: a Harness that cannot
    // host the Commander MCP tools would run with no way to delegate, so the
    // switch is refused instead of silently starting a dead-end turn. A Squad
    // whose last member was removed is SOLO again (ADR-0006): it needs no
    // Commander surface at all, so a Harness without MCP tools may run it.
    if (
      squad !== null &&
      !isSoloSquad(squad) &&
      !adapter.descriptor.capabilities.mcpTools
    ) {
      throw new HarnessUnavailableError(
        targetHarness,
        "cannot host a Squad Leader Session: it does not support MCP tools",
      );
    }

    const sameHarness = previous?.harnessId === targetHarness;
    const sessionId = sameHarness
      ? this.store.getHarnessSession(mission.id, targetHarness)
      : null;
    const resumeSupported = adapter.descriptor.capabilities.sessionResume;

    const resolved = resolveMode({
      hasPreviousTurn: previous !== null,
      sameHarness,
      resumeSupported,
      sessionId,
      previousHarness: previous?.harnessId ?? null,
      targetHarness,
    });

    // A Squad follow-up turn is another Leader Session: it needs its own
    // authenticated Commander handle, and the Daemon must wait for whatever it
    // dispatches before the turn is considered complete.
    // An `always` Leader runs the turn in the ONE shared disposable DETACHED
    // read-only checkout helper; it is never committed, so it can never become
    // a ChangeSet, and it is always removed again.
    return this.runWithReadOnlyWorkspace(
      mission,
      project,
      agent,
      `leader-turn-${this.idFactory()}`,
      signal,
      async (workspacePath) => {
        const commander = this.openCommanderSession(mission, squad);
        try {
          return await this.runTurn(
            mission,
            project,
            agent,
            input,
            targetHarness,
            adapter,
            resolved,
            commander,
            workspacePath,
            signal,
          );
        } finally {
          if (commander) this.commanderAuth?.revoke(commander);
        }
      },
    );
  }

  /**
   * Runs the turn in the shared read-only checkout when the Agent asks for
   * `always` isolation, or in the Project checkout otherwise.
   */
  private async runWithReadOnlyWorkspace<T>(
    mission: MissionRecord,
    project: ProjectBinding,
    agent: AgentDefinition,
    runId: string,
    /** The follow-up turn's abort signal: its setup hook must be abortable. */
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
        signal,
      },
      (provision) => run(provision.worktreePath),
    );
  }

  /**
   * Mints the Commander token for a Squad follow-up Leader turn. A Solo Mission
   * — including a Squad whose last member was removed — has no Commander
   * surface, so it never gets one.
   */
  private openCommanderSession(
    mission: MissionRecord,
    squad: { members: readonly string[] } | null,
  ): CommanderSession | null {
    if (mission.mode !== "squad" || squad === null) return null;
    if (squad.members.length === 0) return null;
    if (!this.commanderAuth) return null;
    if (!this.commanderBaseUrl()) return null;
    return this.commanderAuth.mint(mission.id);
  }

  private async runTurn(
    mission: MissionRecord,
    project: ProjectBinding,
    agent: AgentDefinition,
    input: MissionFollowUpInput,
    targetHarness: HarnessRunRequest["harnessId"],
    adapter: HarnessAdapter,
    resolved: ReturnType<typeof resolveMode>,
    commander: CommanderSession | null,
    workspacePath: string | null,
    signal: AbortSignal,
  ): Promise<MissionTurnResult> {
    if (signal.aborted) throw new DaemonShuttingDownError();
    if (commander !== null) this.workerDispatch?.reopenAdmission(mission.id);
    const baseUrl = this.commanderBaseUrl();
    const mcpServers =
      commander !== null && baseUrl !== null
        ? [
            {
              name: "kuro-commander",
              url: commanderMcpUrl(baseUrl, mission.id),
              headers: { Authorization: commander.authorization },
            },
          ]
        : undefined;
    this.context.ensureBrief(mission);
    const userTurn = this.store.appendMissionTurn({
      id: this.idFactory(),
      missionId: mission.id,
      role: "user",
      content: input.message,
      harnessId: targetHarness,
      nativeSessionId:
        resolved.mode === "native_resume" ? resolved.nativeSessionId : null,
      resumeMode: resolved.mode,
    });
    this.context.extractPins(mission, input.message, userTurn.id);

    let prepared = await this.context.prepare({
      mission,
      project,
      agent,
      objective: input.message,
      scope: "leader_turn",
      turnId: userTurn.id,
      workerRunId: null,
      mode: resolved.mode,
      handoff: resolved.handoff,
      excludeTurnId: userTurn.id,
      workspacePath: workspacePath ?? project.path,
    });

    let request = this.buildRequest(
      mission,
      project,
      agent,
      userTurn,
      targetHarness,
      input.message,
      prepared.compiled.prompt,
      {
        mode: resolved.mode,
        nativeSessionId:
          resolved.mode === "native_resume" ? resolved.nativeSessionId : null,
        handoffPacketId: prepared.handoffPacket?.id ?? null,
        turnIndex: userTurn.turnIndex,
        reason: resolved.handoff?.reason ?? null,
      },
      mcpServers,
      workspacePath,
    );

    const leaderChannel =
      this.leaderChannels !== null &&
      adapter.descriptor.capabilities.liveInterjection
        ? this.leaderChannels.open(mission.id)
        : null;
    if (leaderChannel) request.interjections = leaderChannel.messages;

    let attempt: HarnessStreamOutcome;
    let finalMode = resolved.mode;
    let fallback = false;
    let finalPrepared = prepared;

    try {
      attempt = await this.dispatch(adapter, request, userTurn, signal);
      if (
        resolved.mode === "native_resume" &&
        attempt.failure !== null &&
        attempt.resumeFailed
      ) {
        // The Harness adapter reported that native resume failed. Its handle is
        // discarded and the same turn is retried from the Daemon's own transcript.
        fallback = true;
        this.store.deleteHarnessSession(mission.id, targetHarness);
        finalMode = "handoff";
        const handoff = {
          fromHarness: targetHarness,
          toHarness: targetHarness,
          reason: "resume_failure" as const,
        };
        finalPrepared = await this.context.prepare({
          mission,
          project,
          agent,
          objective: input.message,
          scope: "leader_turn",
          turnId: userTurn.id,
          workerRunId: null,
          mode: finalMode,
          handoff,
          excludeTurnId: userTurn.id,
          workspacePath: workspacePath ?? project.path,
        });
        request = this.buildRequest(
          mission,
          project,
          agent,
          userTurn,
          targetHarness,
          input.message,
          finalPrepared.compiled.prompt,
          {
            mode: finalMode,
            nativeSessionId: null,
            handoffPacketId: finalPrepared.handoffPacket?.id ?? null,
            turnIndex: userTurn.turnIndex,
            reason: handoff.reason,
          },
          mcpServers,
          workspacePath,
        );
        if (leaderChannel) request.interjections = leaderChannel.messages;
        attempt = await this.dispatch(adapter, request, userTurn, signal);
      }
    } finally {
      leaderChannel?.close();
      if (leaderChannel) this.leaderChannels?.close(mission.id);
    }

    const updatedUserTurn = this.store.updateMissionTurnContinuity(userTurn.id, {
      resumeMode: finalMode,
      nativeSessionId:
        finalMode === "native_resume" ? resolved.nativeSessionId : null,
      handoffPacketId: finalPrepared.handoffPacket?.id ?? null,
      contextSnapshotId: finalPrepared.snapshot.id,
    });

    // The notices were part of this turn's volatile context; a later Leader turn
    // must not receive them again. A FAILED turn never consumed them, so they
    // stay undelivered for the retry/next turn instead of being lost.
    if (attempt.failure === null) {
      this.store.markHumanInterventionsLeaderSyncDelivered(
        mission.id,
        finalPrepared.syncNoticeIds,
      );
    }

    const assistantTurn = this.store.appendMissionTurn({
      id: this.idFactory(),
      missionId: mission.id,
      role: "assistant",
      content:
        attempt.failure !== null
          ? `[failed] ${attempt.failure}`
          : attempt.output.trim() || attempt.summary || EMPTY_HARNESS_OUTPUT,
      harnessId: targetHarness,
      nativeSessionId: attempt.sessionId,
      resumeMode: finalMode,
      handoffPacketId: finalPrepared.handoffPacket?.id ?? null,
      contextSnapshotId: finalPrepared.snapshot.id,
    });

    if (commander !== null && this.workerDispatch) {
      // The Leader Harness has exited, so its Commander token is revoked BEFORE
      // the drain: no tool call may be admitted while already-dispatched Worker
      // Runs are still settling. The outer `finally` revokes idempotently on
      // any earlier failure path too.
      this.commanderAuth?.revoke(commander);
      // No further dispatch may be admitted for this turn, and every Worker Run
      // it started must settle before the follow-up turn completes. A failed
      // Leader turn also signals those Worker Runs instead of leaving them.
      this.workerDispatch.beginSettling(mission.id);
      if (attempt.failure !== null) {
        this.workerDispatch.abortMission(mission.id, attempt.failure);
      }
      await this.workerDispatch.settled(mission.id);
    }

    return {
      turn: updatedUserTurn,
      assistantTurn,
      resumeMode: finalMode,
      fallback,
      failure: attempt.failure,
      handoffPacket: finalPrepared.handoffPacket,
      contextSnapshot: finalPrepared.snapshot,
    };
  }

  private buildRequest(
    mission: MissionRecord,
    project: ProjectBinding,
    agent: AgentDefinition,
    turn: MissionTurnRecord,
    harnessId: HarnessRunRequest["harnessId"],
    objective: string,
    contextPrompt: string,
    continuity: HarnessContinuity,
    mcpServers?: readonly HarnessMcpServer[],
    workspacePath?: string | null,
  ): HarnessRunRequest {
    return {
      missionId: mission.id,
      taskId: null,
      workerRunId: null,
      turnId: turn.id,
      projectId: project.id,
      projectPath: workspacePath ?? project.path,
      agentId: agent.id,
      agentRole: agent.role,
      agentInstructions: agent.instructions,
      harnessId,
      objective,
      contextPrompt,
      // A Leader turn decides and delegates; it never writes the repository.
      permissionMode: "read-only",
      // Model and args are Harness-specific: a switched target Harness must
      // never inherit the bound Harness's flags.
      ...harnessScopedAgentOptions(agent, harnessId),
      worktreePreference: agent.worktreePreference,
      continuity,
      ...(mcpServers ? { mcpServers } : {}),
    };
  }

  /**
   * Streams one attempt and records its events. It never throws on Harness
   * failure: the caller decides whether the failure is a resume fallback or a
   * genuine turn failure.
   */
  private async dispatch(
    adapter: HarnessAdapter,
    request: HarnessRunRequest,
    turn: MissionTurnRecord,
    signal: AbortSignal,
  ): Promise<HarnessStreamOutcome> {
    return consumeHarnessStream({
      adapter,
      request,
      store: this.store,
      signal,
      eventScope: {
        turnId: turn.id,
        harnessId: request.harnessId,
      },
      record: (missionId, type, payload) =>
        this.record(missionId, type, payload),
    });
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

function resolveMode(params: {
  hasPreviousTurn: boolean;
  sameHarness: boolean;
  resumeSupported: boolean;
  sessionId: string | null;
  previousHarness: HarnessId | null;
  targetHarness: HarnessId;
}): {
  mode: MissionResumeMode;
  nativeSessionId: string | null;
  handoff: {
    fromHarness: HarnessId;
    toHarness: HarnessId;
    reason: HandoffReason;
  } | null;
} {
  if (!params.hasPreviousTurn) {
    return { mode: "fresh", nativeSessionId: null, handoff: null };
  }
  if (params.sameHarness && params.resumeSupported && params.sessionId) {
    return {
      mode: "native_resume",
      nativeSessionId: params.sessionId,
      handoff: null,
    };
  }
  const fromHarness = params.previousHarness ?? params.targetHarness;
  return {
    mode: "handoff",
    nativeSessionId: null,
    handoff: {
      fromHarness,
      toHarness: params.targetHarness,
      reason: params.sameHarness ? "resume_unavailable" : "harness_switch",
    },
  };
}
