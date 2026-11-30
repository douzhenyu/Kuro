import { randomUUID } from "node:crypto";
import {
  MAX_RECENT_CONTEXT_TURNS,
  compileMissionContext,
  extractPinText,
  type AgentDefinition,
  type CompiledMissionContext,
  type ContextRule,
  type ContextSnapshotRecord,
  type ContextSnapshotScope,
  type HandoffPacketRecord,
  type HandoffReason,
  type HarnessId,
  type MissionBriefRecord,
  type MissionPinRecord,
  type MissionRecord,
  type MissionResumeMode,
  type ProjectBinding,
  type ThreadBrief,
} from "@kuro/core";
import type { HomeRepo } from "./homeRepo.ts";
import type { RuntimeStore } from "./store.ts";

export interface MissionContextServiceOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  idFactory?: () => string;
  capTokens?: number;
}

export interface PrepareMissionContextInput {
  mission: MissionRecord;
  project: ProjectBinding;
  agent: AgentDefinition;
  objective: string;
  scope: ContextSnapshotScope;
  turnId: string | null;
  workerRunId: string | null;
  mode: MissionResumeMode;
  handoff: {
    fromHarness: HarnessId;
    toHarness: HarnessId;
    reason: HandoffReason;
  } | null;
  /** The turn being compiled; it is the request, never recent history. */
  excludeTurnId?: string | null;
}

export interface PreparedMissionContext {
  compiled: CompiledMissionContext;
  snapshot: ContextSnapshotRecord;
  handoffPacket: HandoffPacketRecord | null;
}

/** A Mission's workspace state the first time the Daemon tracks it. */
function defaultWorkspaceState(): ThreadBrief["workspaceState"] {
  return {
    branch: "unknown",
    modifiedFiles: [],
    statusSummary: "Daemon-tracked Mission workspace state",
  };
}

/**
 * Owns the Daemon-side context lifecycle for every turn (ADR-0008, ADR-0009):
 * the Mission Brief, silently anchored Pins, the Context Compiler run, and the
 * immutable Context Snapshot. It never writes to the Home Repo.
 */
export class MissionContextService {
  private readonly store: RuntimeStore;
  private readonly homeRepo: HomeRepo;
  private readonly idFactory: () => string;
  private readonly capTokens: number | undefined;

  constructor(options: MissionContextServiceOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.capTokens = options.capTokens;
  }

  /** Creates the Mission Brief once and leaves a maintained one untouched. */
  ensureBrief(mission: MissionRecord): MissionBriefRecord {
    const existing = this.store.getMissionBrief(mission.id);
    if (existing) return existing;
    return this.store.upsertMissionBrief({
      missionId: mission.id,
      goal: mission.objective,
      settledDecisions: [],
      workspaceState: defaultWorkspaceState(),
    });
  }

  /**
   * Silently anchors an explicit correction as a Mission Pin. No confirmation
   * modal exists: the user sees and curates Pins after the fact over HTTP.
   */
  extractPins(
    mission: MissionRecord,
    message: string,
    sourceTurnId: string | null,
  ): MissionPinRecord[] {
    const text = extractPinText(message);
    if (!text) return [];
    const existing = this.store.listMissionPins(mission.id);
    if (existing.some((pin) => pin.text === text)) return [];

    const brief = this.ensureBrief(mission);
    const pin = this.store.addMissionPin({
      id: this.idFactory(),
      missionId: mission.id,
      text,
      origin: "auto",
      locked: false,
      sourceTurnId,
    });
    if (!brief.settledDecisions.includes(text)) {
      this.store.upsertMissionBrief({
        missionId: brief.missionId,
        goal: brief.goal,
        settledDecisions: [...brief.settledDecisions, text],
        workspaceState: brief.workspaceState,
      });
    }
    return [pin];
  }

  /**
   * Compiles and persists the immutable provenance for one turn. A Handoff
   * Packet is captured before the run so a broken Harness can never lose the
   * Mission Brief or any Pin.
   */
  async prepare(
    input: PrepareMissionContextInput,
  ): Promise<PreparedMissionContext> {
    const [homeCommit, habitDocuments] = await Promise.all([
      this.homeRepo.headCommit(),
      this.homeRepo.listHabits(),
    ]);
    const brief = this.ensureBrief(input.mission);
    const pins = this.store.listMissionPins(input.mission.id);
    const recentTurns = this.store
      .listMissionTurns(input.mission.id)
      .filter((turn) => turn.id !== input.excludeTurnId)
      .slice(-MAX_RECENT_CONTEXT_TURNS)
      .map((turn) => ({
        id: turn.id,
        role: turn.role,
        content: turn.content,
      }));

    const habits: ContextRule[] = habitDocuments
      .map((habit): ContextRule => ({
        id: habit.id,
        title: habit.title,
        scope: habit.scope,
        priority: habit.priority,
        locked: habit.locked,
        body: habit.body,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));

    const skills = [...input.agent.skills]
      .sort()
      .map((id) => ({ id, name: id, version: homeCommit ?? "unversioned" }));

    const compiled = compileMissionContext({
      missionId: input.mission.id,
      agent: {
        id: input.agent.id,
        role: input.agent.role,
        instructions: input.agent.instructions,
      },
      objective: input.objective,
      habits,
      skills,
      pins,
      brief: toThreadBrief(brief),
      recentTurns,
      handoff: input.handoff,
      capTokens: this.capTokens,
    });

    // The Handoff Packet and the Context Snapshot describe the same delivered
    // bytes, so they are persisted together or not at all.
    const persisted = this.store.withTransaction(() => {
      const handoffPacket =
        input.mode === "handoff" && input.handoff
          ? this.store.createHandoffPacket({
              id: this.idFactory(),
              missionId: input.mission.id,
              fromHarness: input.handoff.fromHarness,
              toHarness: input.handoff.toHarness,
              reason: input.handoff.reason,
              brief: toThreadBrief(brief),
              pins,
              // Every active Habit is referenced by the packet; the compiled
              // static prefix still honours the runtime budget.
              includedHabitIds: habits.map((habit) => habit.id),
              includedSkillIds: compiled.includedSkillIds,
              recentTurnIds: recentTurns.map((turn) => turn.id),
              totalTokens: compiled.tokenEstimate,
              prompt: compiled.prompt,
            })
          : null;

      const snapshot = this.store.createContextSnapshot({
        id: this.idFactory(),
        missionId: input.mission.id,
        scope: input.scope,
        turnId: input.turnId,
        workerRunId: input.workerRunId,
        homeCommit,
        includedRuleIds: compiled.includedRuleIds,
        excludedRuleIds: compiled.excludedRuleIds,
        skillVersions: Object.fromEntries(
          skills.map((skill) => [skill.id, skill.version]),
        ),
        tokenEstimate: compiled.tokenEstimate,
        contentHash: compiled.contentHash,
        staticPrefixHash: compiled.staticPrefixHash,
        prompt: compiled.prompt,
      });
      return { snapshot, handoffPacket };
    });

    return { compiled, ...persisted };
  }
}

function toThreadBrief(brief: MissionBriefRecord): ThreadBrief {
  return {
    goal: brief.goal,
    settledDecisions: brief.settledDecisions,
    workspaceState: brief.workspaceState,
  };
}
