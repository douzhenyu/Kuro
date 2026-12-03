import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildExternalContextV2, patchLaunchProposal, type ControlToolName, type IntakeMessageV2,
  type IntakeSessionV2Record, type LaunchProposal, type PatchLaunchProposalInput,
  type ProposeLaunchInput,
} from "@kuro/core";
import type { BriefStoreV2 } from "../brainV2/briefStore.ts";
import type { ControlSessionAuthV2, ControlSessionV2 } from "../brainV2/controlApi.ts";
import type { HomeStoreV2 } from "../home/store.ts";
import type { MissionControllerV2 } from "./missionController.ts";
import { runAgent, type RunAgentDeps } from "./runAgent.ts";

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS intake_sessions_v2 (id TEXT PRIMARY KEY, status TEXT NOT NULL,
  native_session_id TEXT, messages_json TEXT NOT NULL, proposal_json TEXT, launched_mission_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`;

/** The Main Agent may only read, search, and propose — never launch. */
export const INTAKE_TOOLS: readonly ControlToolName[] = [
  "read_context",
  "search_missions",
  "propose_launch",
];

/** An intake the Daemon has never seen. */
export class IntakeNotFoundError extends Error {
  constructor(intakeId: string) {
    super(`Intake session not found: ${intakeId}`);
    this.name = "IntakeNotFoundError";
  }
}

export interface IntakeServiceV2Deps {
  db: DatabaseSync;
  homeStore: HomeStoreV2;
  briefStore: BriefStoreV2;
  auth: ControlSessionAuthV2;
  runtime: RunAgentDeps;
  missions: MissionControllerV2;
  now?: () => string;
  idFactory?: () => string;
}

interface IntakeRow {
  id: string; status: string; native_session_id: string | null; messages_json: string;
  proposal_json: string | null; launched_mission_id: string | null; created_at: string; updated_at: string;
}

function toIntake(row: IntakeRow): IntakeSessionV2Record {
  return {
    id: row.id, status: row.status as IntakeSessionV2Record["status"],
    nativeSessionId: row.native_session_id,
    messages: JSON.parse(row.messages_json) as IntakeMessageV2[],
    proposal: row.proposal_json === null ? null : (JSON.parse(row.proposal_json) as LaunchProposal),
    launchedMissionId: row.launched_mission_id, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** The `project.md`-independent Project id an intake binds once it launches. */
function projectIdForWorkspace(workspace: string): string {
  const basename = workspace.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? workspace;
  return basename.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "workspace";
}

/**
 * The Main Agent incubator (`brain-v2.md` §4.2 stage A).
 *
 * A human talks to ONE read-only platform Agent until an editable launch
 * proposal exists. Nothing is created before the human confirms: the Daemon
 * freezes the Brief, opens the worktree, and hands the Mission to the
 * star orchestrator only on `confirmLaunch`.
 */
export class IntakeServiceV2 {
  private readonly deps: IntakeServiceV2Deps;

  constructor(deps: IntakeServiceV2Deps) {
    this.deps = deps;
    deps.db.exec(SCHEMA_V2);
  }

  private get now(): string { return (this.deps.now ?? (() => new Date().toISOString()))(); }
  private id(): string { return (this.deps.idFactory ?? randomUUID)(); }

  /** Starts the conversation: the Main Agent's first turn explains the idea. */
  async startIntake(input: { idea: string }): Promise<IntakeSessionV2Record> {
    await this.deps.homeStore.ensureInitialized();
    const id = this.id();
    this.deps.db
      .prepare(`INSERT INTO intake_sessions_v2 (id, status, messages_json, created_at, updated_at)
        VALUES (?, 'clarifying', '[]', ?, ?)`)
      .run(id, this.now, this.now);
    await this.turn(id, input.idea);
    return this.requireIntake(id);
  }

  /** Continues the conversation, or asks the Main Agent to revise its proposal. */
  async sendMessage(intakeId: string, message: string): Promise<IntakeSessionV2Record> {
    const intake = this.requireIntake(intakeId);
    if (intake.status === "launched") return intake;
    await this.turn(intakeId, message);
    return this.requireIntake(intakeId);
  }

  /** `propose_launch`: store or replace the editable startup card. */
  async proposeLaunch(session: ControlSessionV2, proposal: ProposeLaunchInput): Promise<{ status: "proposed"; proposal: LaunchProposal }> {
    const intakeId = session.intakeId ?? session.missionId;
    const intake = this.requireIntake(intakeId);
    this.persist(intake.id, { status: "proposed", proposal });
    return { status: "proposed", proposal };
  }

  /** A hand edit from the proposal form: validated against the full schema. */
  patchProposal(intakeId: string, patch: PatchLaunchProposalInput): IntakeSessionV2Record {
    const intake = this.requireIntake(intakeId);
    if (intake.proposal === null) throw new IntakeNotFoundError(`${intakeId} has no proposal yet`);
    this.persist(intakeId, { proposal: patchLaunchProposal(intake.proposal, patch) });
    return this.requireIntake(intakeId);
  }

  /** The human's approval: freeze the Brief and start the Mission. */
  async confirmLaunch(intakeId: string): Promise<{ intake: IntakeSessionV2Record; mission: Awaited<ReturnType<MissionControllerV2["startMission"]>> }> {
    const intake = this.requireIntake(intakeId);
    if (intake.proposal === null) throw new IntakeNotFoundError(`${intakeId} has no proposal to launch`);
    if (intake.launchedMissionId !== null) {
      const mission = this.deps.missions.getMission(intake.launchedMissionId);
      if (mission !== null) return { intake, mission };
    }
    const proposal = intake.proposal;
    const mission = await this.deps.missions.startMission({
      projectId: projectIdForWorkspace(proposal.workspace),
      projectPath: proposal.workspace,
      mode: proposal.mode,
      leader: proposal.teamDraft.leader,
      members: proposal.teamDraft.members,
      goal: proposal.brief.goal,
      acceptanceCriteria: proposal.brief.acceptanceCriteria,
    });
    this.persist(intakeId, { status: "launched", launchedMissionId: mission.id });
    return { intake: this.requireIntake(intakeId), mission };
  }

  getIntake(intakeId: string): IntakeSessionV2Record | null {
    const row = this.deps.db.prepare("SELECT * FROM intake_sessions_v2 WHERE id = ?").get(intakeId) as
      | IntakeRow | undefined;
    return row === undefined ? null : toIntake(row);
  }

  listIntakes(): IntakeSessionV2Record[] {
    return (this.deps.db.prepare("SELECT * FROM intake_sessions_v2 ORDER BY created_at").all() as unknown as IntakeRow[])
      .map(toIntake);
  }

  private requireIntake(intakeId: string): IntakeSessionV2Record {
    const intake = this.getIntake(intakeId);
    if (intake === null) throw new IntakeNotFoundError(intakeId);
    return intake;
  }

  private persist(
    intakeId: string,
    patch: { status?: string; proposal?: LaunchProposal; launchedMissionId?: string; nativeSessionId?: string | null; messages?: IntakeMessageV2[] },
  ): void {
    const intake = this.requireIntake(intakeId);
    this.deps.db
      .prepare(`UPDATE intake_sessions_v2 SET status = ?, native_session_id = ?, messages_json = ?,
        proposal_json = ?, launched_mission_id = ?, updated_at = ? WHERE id = ?`)
      .run(
        patch.status ?? intake.status,
        patch.nativeSessionId !== undefined ? patch.nativeSessionId : intake.nativeSessionId,
        JSON.stringify(patch.messages ?? intake.messages),
        JSON.stringify(patch.proposal ?? intake.proposal),
        patch.launchedMissionId ?? intake.launchedMissionId,
        this.now,
        intakeId,
      );
  }

  /** ONE Main Agent turn: read-only, tool-granted, and never a launch. */
  private async turn(intakeId: string, message: string): Promise<void> {
    const intake = this.requireIntake(intakeId);
    const messages: IntakeMessageV2[] = [...intake.messages, { role: "user", content: message, createdAt: this.now }];
    this.persist(intakeId, { messages });
    const [main, rules, skills, squads, homeCommit] = await Promise.all([
      this.deps.homeStore.findAgent("main"),
      this.deps.homeStore.listGlobalRules(),
      this.deps.homeStore.discoverSkills(),
      this.deps.homeStore.listSquads(),
      this.deps.homeStore.head(),
    ]);
    const agent = main ?? { id: "main", role: "Platform Intake", harness: "claude" as const, instructions: "" };
    const built = buildExternalContextV2({
      agent: { id: agent.id, role: agent.role, instructions: agent.instructions },
      homeCommit,
      rules,
      notes: [],
      skills: skills.map((skill) => ({ path: skill.relativePath, title: skill.title, summary: skill.summary })),
      squads: squads.map((squad) => ({ path: squad.relativePath, title: squad.name, summary: squad.description })),
      brief: {
        missionId: intakeId, projectId: "intake", version: 1, goal: message,
        acceptanceCriteria: [], constraints: [], decisions: [], rejected: [], verification: null,
        artifacts: [], updatedAt: this.now,
      },
      mode: "fresh",
      currentRequest: message,
      recentTurns: intake.messages.slice(-2).map((entry) => ({ role: entry.role, content: entry.content })),
    });
    const provenance = this.deps.briefStore.recordProvenance({
      missionId: intakeId, runId: this.id(), agentId: agent.id, homeCommit: built.provenance.homeCommit,
      includedRuleIds: built.provenance.includedRuleIds, demotedRuleIds: built.provenance.demotedRuleIds,
      catalogedPaths: built.provenance.catalogedPaths, staticPrefixHash: built.staticPrefixHash,
    });
    const result = await runAgent(this.deps.runtime, {
      missionId: intakeId,
      projectId: "intake",
      worktreePath: this.deps.homeStore.path,
      runId: this.id(),
      provenanceId: provenance.id,
      agentId: agent.id,
      agentRole: agent.role || "Platform Intake",
      agentInstructions: agent.instructions,
      harnessId: agent.harness,
      permissionMode: "read-only",
      objective: message,
      prompt: built.prompt,
      nativeSessionId: intake.nativeSessionId,
      allowedTools: INTAKE_TOOLS,
      ...(main?.model !== undefined ? { model: main.model } : {}),
      intakeId,
    });
    const reply = result.summary ?? result.output.trim() ?? "(no answer)";
    this.persist(intakeId, {
      messages: [...messages, { role: "assistant", content: reply, createdAt: this.now }],
      ...(result.sessionId !== null ? { nativeSessionId: result.sessionId } : {}),
    });
    if (result.failure !== null) throw new Error(result.failure);
  }
}
