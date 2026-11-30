import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  MAX_RECENT_CONTEXT_TURNS,
  compileMissionContext,
  extractPinText,
  stableHash,
  type AgentDefinition,
  type CompiledMissionContext,
  type ContextRule,
  type ContextSkill,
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
import { gitWorkspaceState } from "./git.ts";
import type { HomeRepo } from "./homeRepo.ts";
import { isPathInside } from "./paths.ts";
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
  /**
   * The workspace this turn actually runs in. A writable Worker Run compiles
   * against its provisioned worktree, never the Project's own checkout.
   */
  workspacePath?: string | null;
}

export interface PreparedMissionContext {
  compiled: CompiledMissionContext;
  snapshot: ContextSnapshotRecord;
  handoffPacket: HandoffPacketRecord | null;
}

/** Initial workspace state before the first read-only Git probe runs. */
function initialWorkspaceState(): ThreadBrief["workspaceState"] {
  return {
    branch: "unknown",
    modifiedFiles: [],
    statusSummary: "uninspected",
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
      workspaceState: initialWorkspaceState(),
    });
  }

  /**
   * Silently anchors an explicit correction as a Mission Pin. No confirmation
   * modal exists: the user sees and curates Pins after the fact over HTTP.
   * Pins are kept solely in `mission_pins` (never duplicated into
   * `brief.settledDecisions`) so removing a Pin on demand completely removes
   * the constraint from every subsequent compile and Handoff Packet.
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

    this.ensureBrief(mission);
    const pin = this.store.addMissionPin({
      id: this.idFactory(),
      missionId: mission.id,
      text,
      origin: "auto",
      locked: false,
      sourceTurnId,
    });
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
    const [homeCommit, habitDocuments, workspaceState] = await Promise.all([
      this.homeRepo.headCommit(),
      this.homeRepo.listHabits(),
      gitWorkspaceState(input.workspacePath ?? input.project.path),
    ]);
    const existingBrief = this.ensureBrief(input.mission);
    const brief = this.store.upsertMissionBrief({
      missionId: existingBrief.missionId,
      goal: existingBrief.goal,
      settledDecisions: existingBrief.settledDecisions,
      workspaceState,
    });
    const threadBrief: ThreadBrief = {
      goal: brief.goal,
      settledDecisions: brief.settledDecisions,
      workspaceState: brief.workspaceState,
    };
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

    const skills = await Promise.all(
      [...input.agent.skills]
        .sort()
        .map((id) => resolveSkill(this.homeRepo.path, id, homeCommit)),
    );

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
      brief: threadBrief,
      recentTurns,
      mode: input.mode,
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
              brief: threadBrief,
              pins,
              // Record the exact Habits admitted under the runtime budget so
              // the Handoff Packet and Context Snapshot agree.
              includedHabitIds: compiled.includedRuleIds,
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

/**
 * Loads an attached Skill from the Home Repo when present (`skills/<id>/SKILL.md`
 * or `skills/<id>.md`), deriving a deterministic per-skill version hash from
 * its bytes. Missing skill files fall back to the Home Repo commit without
 * failing the turn.
 */
async function resolveSkill(
  homeRepoPath: string,
  id: string,
  homeCommit: string | null,
): Promise<ContextSkill> {
  const candidates = [
    path.resolve(homeRepoPath, "skills", id, "SKILL.md"),
    path.resolve(homeRepoPath, "skills", `${id}.md`),
  ];
  for (const candidate of candidates) {
    if (!isPathInside(candidate, homeRepoPath)) continue;
    try {
      const content = await readFile(candidate, "utf8");
      const digest = stableHash(content);
      const version = homeCommit
        ? `${homeCommit.slice(0, 12)}:${digest}`
        : digest;
      return { id, name: id, version, content };
    } catch {
      // Try the next convention; missing files fall back to metadata only.
    }
  }
  return {
    id,
    name: id,
    version: homeCommit ?? "unversioned",
  };
}
