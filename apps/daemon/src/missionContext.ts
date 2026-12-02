import { randomUUID } from "node:crypto";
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
  type SkillDocument,
  type ThreadBrief,
} from "@kuro/core";
import { gitWorkspaceState } from "./git.ts";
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
  /** Undelivered synchronization notices injected into this Leader turn. */
  syncNoticeIds: string[];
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
    const [{ homeCommit, habitDocuments }, workspaceState] = await Promise.all([
      // HEAD and Habits are read under the Home Repo write queue; a Dream commit
      // cannot land between them and produce an inconsistent compiled context.
      this.homeRepo.readConsistent(async () => {
        const [commit, habits] = await Promise.all([
          this.homeRepo.headCommit(),
          this.homeRepo.listHabits(),
        ]);
        return { homeCommit: commit, habitDocuments: habits };
      }),
      gitWorkspaceState(input.workspacePath ?? input.project.path),
    ]);
    // An Agent with no attached Skills never needs the merged Home Repo +
    // external Skill pool, so discovery (which reads every external root) is not
    // run at all. A broken external root therefore cannot fail such a Mission.
    const availableSkills =
      input.agent.skills.length === 0
        ? []
        : await this.homeRepo.listSkills();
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
    // Undelivered interjection notices reach the NEXT Leader turn, including a
    // `native_resume` turn whose static prefix must stay byte-identical. They
    // are marked delivered after the turn actually runs.
    const undelivered =
      input.scope === "leader_turn"
        ? this.store.listUndeliveredHumanInterventions(input.mission.id)
        : [];
    const syncNotices = undelivered.map(syncNoticeFor);
    const recentTurns = this.store
      .listMissionTurns(input.mission.id)
      .filter((turn) => turn.id !== input.excludeTurnId)
      .slice(-MAX_RECENT_CONTEXT_TURNS)
      .map((turn) => ({
        id: turn.id,
        role: turn.role,
        content: turn.content,
      }));

    // A Dream-archived Habit stays in the Home Repo for audit/revert but is
    // never compiled into a new Context Snapshot.
    const habits: ContextRule[] = habitDocuments
      .filter((habit) => !habit.archived)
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
      .map((reference) =>
        resolveSkill(availableSkills, reference, homeCommit),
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
      syncNotices,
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
        agentId: input.agent.id,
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

    return { compiled, ...persisted, syncNoticeIds: undelivered.map((i) => i.id) };
  }
}

/** The volatile notice one undelivered interjection contributes to a Leader turn. */
function syncNoticeFor(intervention: {
  source: string;
  workerRunId: string;
  taskId: string;
  message: string;
}): string {
  const label =
    intervention.source === "leader"
      ? "Leader follow-up instruction"
      : "Human intervention";
  return `${label} in Worker Run ${intervention.workerRunId} (Task ${intervention.taskId}): ${intervention.message}`;
}

/**
 * The folder (`review/SKILL.md` → `review`) or file (`review.md` → `review`)
 * stem a legacy Agent binding may name instead of the declared Skill name.
 */
function skillStem(skill: SkillDocument): string {
  const parts = skill.relativePath.split("/");
  const last = parts[parts.length - 1] ?? "";
  if (last === "SKILL.md") return parts[parts.length - 2] ?? skill.id;
  return last.replace(/\.md$/, "");
}

/**
 * Resolves one attached Skill reference against the merged Skill pool.
 *
 * An Agent may name a Skill by its document `id` or its declared `name`, and
 * the pool already applies Home Repo precedence over read-only external Skills.
 * The resolved body is injected into the compiled context and its version is
 * derived deterministically from the bytes: `<homeCommitPrefix>:<hash>` for a
 * Home Repo Skill (it is committed knowledge) and `external:<hash>` for a
 * read-only external one (there is no Home Repo commit to anchor it to).
 */
function resolveSkill(
  availableSkills: readonly SkillDocument[],
  reference: string,
  homeCommit: string | null,
): ContextSkill {
  // Strict precedence: the declared name first (the merged pool already lets a
  // Home Repo Skill shadow an external one of the same name), then the document
  // id, then the legacy directory/file stem a hand-written binding may use.
  const skill =
    availableSkills.find((candidate) => candidate.name === reference) ??
    availableSkills.find((candidate) => candidate.id === reference) ??
    availableSkills.find((candidate) => skillStem(candidate) === reference);
  if (!skill) {
    return {
      id: reference,
      name: reference,
      version: homeCommit ?? "unversioned",
    };
  }
  const digest = stableHash(skill.rawMarkdown);
  const version =
    skill.origin === "home-repo"
      ? homeCommit
        ? `${homeCommit.slice(0, 12)}:${digest}`
        : digest
      : `external:${digest}`;
  return {
    id: skill.id,
    name: skill.name,
    version,
    content: skill.body,
  };
}
