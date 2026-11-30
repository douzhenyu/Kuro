import { randomUUID } from "node:crypto";
import {
  isInflightMissionState,
  type AgentDefinition,
  type HarnessAdapter,
  type HarnessContinuity,
  type HarnessId,
  type HarnessRunRequest,
  type MissionFollowUpInput,
  type MissionPinRecord,
  type MissionRecord,
  type MissionResumeMode,
  type MissionTurnRecord,
  type MissionTurnResult,
  type HandoffReason,
  type ProjectBinding,
} from "@kuro/core";
import type { MissionEventBus } from "./eventBus.ts";
import type { HarnessAdapterRegistry } from "./harness/registry.ts";
import { UnknownAgentError, type HomeRepo } from "./homeRepo.ts";
import type { MissionContextService } from "./missionContext.ts";
import { HarnessUnavailableError } from "./missionRunner.ts";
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
  idFactory?: () => string;
}

interface AttemptResult {
  output: string;
  summary: string | undefined;
  sessionId: string | null;
  failure: string | null;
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
  private readonly idFactory: () => string;
  private readonly active = new Set<string>();

  constructor(options: ContinuityRunnerOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.adapters = options.adapters;
    this.bus = options.bus;
    this.context = options.context;
    this.idFactory = options.idFactory ?? (() => randomUUID());
  }

  async followUp(
    missionId: string,
    input: MissionFollowUpInput,
  ): Promise<MissionTurnResult> {
    const mission = this.store.getMission(missionId);
    if (!mission) throw new MissionNotFoundError(missionId);
    if (isInflightMissionState(mission.state)) {
      throw new MissionInFlightError(missionId);
    }
    if (this.active.has(missionId)) {
      throw new MissionTurnInProgressError(missionId);
    }
    this.active.add(missionId);
    try {
      return await this.execute(mission, input);
    } finally {
      this.active.delete(missionId);
    }
  }

  private async execute(
    mission: MissionRecord,
    input: MissionFollowUpInput,
  ): Promise<MissionTurnResult> {
    const project = await this.homeRepo.requireProject(mission.projectId);
    const agent = await this.homeRepo.findAgent(mission.leaderAgentId);
    if (!agent) throw new UnknownAgentError(mission.leaderAgentId);

    // Resolve continuity before appending the user turn: that turn is part of
    // the current request, not evidence about the previous Harness.
    const previous = [...this.store.listMissionTurns(mission.id)]
      .reverse()
      .find((turn) => turn.harnessId !== null);
    const targetHarness = input.harnessId ?? previous?.harnessId ?? agent.harness;
    const adapter = this.adapters.find(targetHarness);
    if (!adapter) throw new HarnessUnavailableError(targetHarness);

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
    );

    let attempt = await this.dispatch(adapter, request, userTurn);
    let finalMode = resolved.mode;
    let fallback = false;
    let finalPrepared = prepared;

    if (
      resolved.mode === "native_resume" &&
      attempt.failure !== null &&
      isResumeFailure(attempt.failure)
    ) {
      // The Harness cannot honour its native session any more. Its handle is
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
      );
      attempt = await this.dispatch(adapter, request, userTurn);
    }

    const assistantTurn = this.store.appendMissionTurn({
      id: this.idFactory(),
      missionId: mission.id,
      role: "assistant",
      content:
        attempt.failure !== null
          ? `[failed] ${attempt.failure}`
          : attempt.output.trim() ||
            attempt.summary ||
            "(the Harness produced no output)",
      harnessId: targetHarness,
      nativeSessionId: attempt.sessionId,
      resumeMode: finalMode,
      handoffPacketId: finalPrepared.handoffPacket?.id ?? null,
      contextSnapshotId: finalPrepared.snapshot.id,
    });

    return {
      turn: userTurn,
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
  ): HarnessRunRequest {
    const taskId =
      this.store.listTasks(mission.id).at(-1)?.id ?? `leader-session-${mission.id}`;
    return {
      missionId: mission.id,
      taskId,
      workerRunId: turn.id,
      projectId: project.id,
      projectPath: project.path,
      agentId: agent.id,
      agentRole: agent.role,
      agentInstructions: agent.instructions,
      harnessId,
      objective,
      contextPrompt,
      continuity,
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
  ): Promise<AttemptResult> {
    let output = "";
    let summary: string | undefined;
    let sessionId: string | null = null;
    let failure: string | null = null;
    let terminal = false;

    try {
      for await (const event of adapter.run(request)) {
        switch (event.type) {
          case "output":
            output += event.text;
            this.record(request.missionId, "harness.output", {
              turnId: turn.id,
              harnessId: request.harnessId,
              text: event.text,
            });
            break;
          case "tool":
            this.record(request.missionId, "harness.tool", {
              turnId: turn.id,
              harnessId: request.harnessId,
              tool: event.tool,
              label: event.label,
              status: event.status,
            });
            break;
          case "token_usage":
            this.record(request.missionId, "harness.token_usage", {
              turnId: turn.id,
              harnessId: request.harnessId,
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
            });
            break;
          case "session_started":
            sessionId = event.sessionId;
            this.store.upsertHarnessSession({
              missionId: request.missionId,
              harnessId: request.harnessId,
              sessionId: event.sessionId,
            });
            break;
          case "failed":
            failure = event.reason;
            terminal = true;
            break;
          case "completed":
            summary = event.summary;
            terminal = true;
            break;
        }
        if (terminal) break;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      terminal = true;
    }

    if (!terminal) {
      failure = `Harness ${request.harnessId} ended without a terminal event`;
    }
    return { output, summary, sessionId, failure };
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

function isResumeFailure(reason: string): boolean {
  return /resume|session/i.test(reason);
}
