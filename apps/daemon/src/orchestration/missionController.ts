import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  buildExternalContextV2, parseWorkerOutcome, type AskHumanInput, type ControlToolName, type DelegateInput,
  type LaunchTeamMember, type MissionBriefV2, type MissionV2Mode, type MissionV2Record, type MissionV2State,
  type WorkerOutcomeV2,
} from "@kuro/core";
import type { BriefStoreV2 } from "../brainV2/briefStore.ts";
import type { ControlSessionAuthV2, ControlSessionV2 } from "../brainV2/controlApi.ts";
import type { MissionEventBus } from "../eventBus.ts";
import { gitHead } from "../git.ts";
import type { HomeStoreV2 } from "../home/store.ts";
import { runAgent, type RunAgentDeps } from "./runAgent.ts";
import type { AcceptStrategyV2, WorktreeManagerV2 } from "./worktree.ts";
const execFileAsync = promisify(execFile);
const VERIFY_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_CONCURRENCY = 4;
const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS missions_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, project_path TEXT NOT NULL,
  mode TEXT NOT NULL, state TEXT NOT NULL, waiting_reason TEXT, waiting_prompt TEXT, squad_id TEXT,
  leader_agent_id TEXT NOT NULL, team_json TEXT NOT NULL, worktree_path TEXT, branch TEXT, base_commit TEXT,
  leader_session_id TEXT, verify_command TEXT, input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  completed_at TEXT, failure_reason TEXT);
CREATE INDEX IF NOT EXISTS missions_v2_project ON missions_v2 (project_id, created_at);
CREATE TABLE IF NOT EXISTS delegate_tasks_v2 (id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, mission_id TEXT NOT NULL,
  idempotency_key TEXT, agent_id TEXT NOT NULL, role TEXT NOT NULL, objective TEXT NOT NULL,
  write_scope_json TEXT NOT NULL, run_verify INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
  outcome_json TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT);
CREATE INDEX IF NOT EXISTS delegate_tasks_v2_mission ON delegate_tasks_v2 (mission_id, created_at);
CREATE TABLE IF NOT EXISTS mission_messages_v2 (id INTEGER PRIMARY KEY AUTOINCREMENT, mission_id TEXT NOT NULL,
  role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mission_messages_v2_mission ON mission_messages_v2 (mission_id, id);`;
export class MissionV2NotFoundError extends Error {
  constructor(missionId: string) { super(`Mission not found: ${missionId}`); this.name = "MissionV2NotFoundError"; }
}
export class MissionV2StateError extends Error {
  constructor(missionId: string, state: MissionV2State, action: string) {
    super(`Mission ${missionId} is ${state} and cannot ${action}`);
    this.name = "MissionV2StateError";
  }
}
export interface StartMissionV2Input {
  projectId: string; projectPath: string; mode: MissionV2Mode; squadId?: string | null;
  leader: LaunchTeamMember; members: LaunchTeamMember[]; goal: string; acceptanceCriteria?: readonly string[];
  constraints?: readonly string[]; sharedDirectories?: readonly string[]; setupHook?: string; verifyCommand?: string;
}
export interface DelegateBatchResult { batchId: string; taskIds: string[]; status: "dispatched" }
export interface MissionMessageV2 { role: string; content: string; createdAt: string }
export interface DelegateTaskV2 {
  id: string; batchId: string; agentId: string; role: string; objective: string; runVerify: boolean;
  state: string; outcome: WorkerOutcomeV2 | null; error: string | null;
}
export interface MissionDetailV2 {
  mission: MissionV2Record; brief: MissionBriefV2 | null; tasks: DelegateTaskV2[]; messages: MissionMessageV2[];
}
interface MissionRow {
  id: string; project_id: string; project_path: string; mode: string; state: string; squad_id: string | null;
  waiting_reason: string | null; waiting_prompt: string | null; leader_agent_id: string; team_json: string; worktree_path: string | null;
  branch: string | null; base_commit: string | null; leader_session_id: string | null; verify_command: string | null;
  created_at: string; updated_at: string; completed_at: string | null; failure_reason: string | null;
}
interface TaskRow {
  id: string; batch_id: string; mission_id: string; idempotency_key: string | null; agent_id: string;
  role: string; objective: string; write_scope_json: string; run_verify: number; state: string;
  outcome_json: string | null; error: string | null; created_at: string; finished_at: string | null;
}
function toMission(row: MissionRow): MissionV2Record {
  return {
    id: row.id, projectId: row.project_id, projectPath: row.project_path, mode: row.mode as MissionV2Mode,
    state: row.state as MissionV2State, waitingReason: row.waiting_reason as MissionV2Record["waitingReason"],
    waitingPrompt: row.waiting_prompt, squadId: row.squad_id, leaderAgentId: row.leader_agent_id, branch: row.branch,
    team: JSON.parse(row.team_json) as LaunchTeamMember[], worktreePath: row.worktree_path, baseCommit: row.base_commit,
    leaderSessionId: row.leader_session_id, createdAt: row.created_at, updatedAt: row.updated_at,
    completedAt: row.completed_at, failureReason: row.failure_reason };
}
function toTask(row: TaskRow): DelegateTaskV2 {
  return {
    id: row.id, batchId: row.batch_id, agentId: row.agent_id, role: row.role, objective: row.objective,
    runVerify: row.run_verify === 1, state: row.state, error: row.error,
    outcome: row.outcome_json === null ? null : (JSON.parse(row.outcome_json) as WorkerOutcomeV2) };
}
export interface MissionControllerV2Deps {
  db: DatabaseSync; homeStore: HomeStoreV2; briefStore: BriefStoreV2; worktrees: WorktreeManagerV2;
  auth: ControlSessionAuthV2; bus: MissionEventBus; runtime: RunAgentDeps;
  concurrency?: number; now?: () => string; idFactory?: () => string;
}
/**
 * The Hub-and-Spoke star orchestrator (`brain-v2.md` §4.2–§4.6). The Daemon owns
 * dispatch, checkpointing, verification, wake-ups, and delivery; no Agent Loop,
 * polling, or blocking MCP call exists anywhere in this file.
 */
export class MissionControllerV2 {
  private readonly deps: MissionControllerV2Deps;
  private readonly inflight = new Set<Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly waiters: Array<() => void> = [];
  private readonly turnQueue = new Map<string, Promise<void>>();
  private readonly mergeChains = new Map<string, Promise<unknown>>();
  private active = 0;
  private shuttingDown = false;
  constructor(deps: MissionControllerV2Deps) { this.deps = deps; deps.db.exec(SCHEMA_V2); }
  private get now(): string { return (this.deps.now ?? (() => new Date().toISOString()))(); }
  private id(): string { return (this.deps.idFactory ?? randomUUID)(); }
  private q(sql: string) { return this.deps.db.prepare(sql); }
  async startMission(input: StartMissionV2Input): Promise<MissionV2Record> {
    const id = this.id();
    const { sharedDirectories, setupHook } = input;
    const worktree = await this.deps.worktrees.provisionMissionWorktree({
      missionId: id, projectPath: input.projectPath,
      ...(sharedDirectories !== undefined ? { sharedDirectories } : {}), ...(setupHook !== undefined ? { setupHook } : {}),
    });
    this.deps.briefStore.createBrief({ missionId: id, projectId: input.projectId, goal: input.goal,
      acceptanceCriteria: input.acceptanceCriteria ?? [], constraints: input.constraints ?? [] });

    this.q(`INSERT INTO missions_v2 (id, project_id, project_path, mode, state, squad_id, leader_agent_id,
      team_json, worktree_path, branch, base_commit, verify_command, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.projectId, input.projectPath, input.mode, input.squadId ?? null, input.leader.name,
        JSON.stringify([input.leader, ...input.members]), worktree.worktreePath, worktree.branch,
        worktree.baseCommit, input.verifyCommand ?? null, this.now, this.now);
    this.appendMessage(id, "user", input.goal);
    this.publish(id, "mission.created", { mode: input.mode, branch: worktree.branch });
    this.wake(id, input.goal);
    return this.requireMission(id);
  }
  /** `delegate`: persist, fence, return immediately, dispatch in the background. */
  async handleDelegate(session: ControlSessionV2, input: DelegateInput): Promise<DelegateBatchResult> {
    const mission = this.requireMission(session.missionId); const key = input.idempotencyKey ?? null;
    this.deps.auth.fence(session.token);
    const existing = key === null ? null : this.batchForKey(mission.id, key);
    if (existing !== null) return existing;
    const batchId = this.id();
    const taskIds = input.tasks.map(() => this.id());
    const insert = this.q(`INSERT INTO delegate_tasks_v2 (id, batch_id, mission_id, idempotency_key, agent_id,
      role, objective, write_scope_json, run_verify, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`);
    for (const [index, task] of input.tasks.entries()) {
      const role = this.memberFor(mission, task.agentId)?.role ?? "Specialist";
      insert.run(taskIds[index] ?? this.id(), batchId, mission.id, key, task.agentId, role, task.objective,
        JSON.stringify(task.writeScope ?? []), task.runVerify === true ? 1 : 0, this.now);
    }
    this.publish(mission.id, "task.created", { batchId, taskIds });
    this.track(this.runBatch(mission.id, batchId));
    return { batchId, taskIds, status: "dispatched" };
  }
  /** `ask_human`: fence, park the Mission, return immediately. */
  async handleAskHuman(session: ControlSessionV2, input: AskHumanInput): Promise<{ status: "waiting_for_human" }> {
    this.requireMission(session.missionId); this.deps.auth.fence(session.token);
    this.setState(session.missionId, { state: "waiting", waitingReason: "input", waitingPrompt: input.question });
    this.appendMessage(session.missionId, "assistant", input.question); return { status: "waiting_for_human" };
  }
  /** A human reply: record it, resume `waiting`, and wake the Agent that asked. */
  async sendHumanMessage(missionId: string, message: string): Promise<MissionV2Record> {
    const mission = this.requireMission(missionId);
    this.appendMessage(missionId, "user", message); this.updateBrief(missionId, { addConstraints: [message] });
    if (mission.state !== "waiting") return mission;
    this.setState(missionId, { state: "running", waitingReason: null, waitingPrompt: null });
    this.wake(missionId, message); return this.requireMission(missionId);
  }
  /** The delivery boundary: merge / keep the branch / hand off a PR. */
  async acceptMission(missionId: string, input: { strategy: AcceptStrategyV2; note?: string }): Promise<MissionV2Record> {
    const mission = this.requireMission(missionId);
    if (mission.state !== "waiting" || mission.waitingReason !== "acceptance" || mission.worktreePath === null || mission.branch === null) {
      throw new MissionV2StateError(missionId, mission.state, "be accepted");
    }
    await this.deps.worktrees.acceptMission({ missionWorktreePath: mission.worktreePath,
      projectPath: mission.projectPath, branch: mission.branch, strategy: input.strategy });
    const record = this.setState(missionId, { state: "done", waitingReason: null, waitingPrompt: null, completedAt: this.now });
    this.publish(missionId, "mission.completed", { strategy: input.strategy, note: input.note ?? null });
    return record;
  }
  /** A cancelled Mission is `failed` but never feeds the silent evolution loop. */
  cancelMission(missionId: string, reason = "cancelled by the human"): MissionV2Record {
    this.requireMission(missionId);
    this.controllers.get(missionId)?.abort(new Error(reason)); this.controllers.delete(missionId);
    this.q("UPDATE delegate_tasks_v2 SET state = 'cancelled', finished_at = ? WHERE mission_id = ? AND state IN ('queued', 'running')")
      .run(this.now, missionId);
    return this.setState(missionId, { state: "failed", failureReason: `cancelled: ${reason}` });
  }
  /** Startup recovery: no Mission or sub-task survives a boot as in-flight. */
  recoverInterrupted(): { missions: number; tasks: number } { const at = this.now;
    const run = (sql: string) => Number(this.q(sql).run(at).changes);
    return { missions: run("UPDATE missions_v2 SET state = 'interrupted', updated_at = ? WHERE state = 'running'"),
      tasks: run("UPDATE delegate_tasks_v2 SET state = 'cancelled', finished_at = ? WHERE state IN ('queued', 'running')") };
  }
  getMissionDetail(missionId: string): MissionDetailV2 | null {
    const mission = this.getMission(missionId); if (mission === null) return null;
    const rows = this.q("SELECT role, content, created_at FROM mission_messages_v2 WHERE mission_id = ? ORDER BY id")
      .all(missionId) as unknown as Array<{ role: string; content: string; created_at: string }>;
    const messages = rows.map((row) => ({ role: row.role, content: row.content, createdAt: row.created_at }));
    return { mission, brief: this.deps.briefStore.getBrief(missionId), tasks: this.listTasks(missionId), messages };
  }
  /** The Mission list plus each frozen goal, so a sidebar needs no extra round trip. */
  listMissionSummaries(projectId?: string): Array<MissionV2Record & { goal: string }> {
    return this.listMissions(projectId).map((mission) => ({
      ...mission, goal: this.deps.briefStore.getBrief(mission.id)?.goal ?? mission.id,
    }));
  }
  listMissions(projectId?: string): MissionV2Record[] {
    const rows = (projectId === undefined ? this.q("SELECT * FROM missions_v2 ORDER BY created_at").all()
      : this.q("SELECT * FROM missions_v2 WHERE project_id = ? ORDER BY created_at").all(projectId)) as unknown as MissionRow[];
    return rows.map(toMission); }
  getMission(missionId: string): MissionV2Record | null {
    const row = this.q("SELECT * FROM missions_v2 WHERE id = ?").get(missionId) as MissionRow | undefined;
    return row === undefined ? null : toMission(row); }
  async settledAll(): Promise<void> { while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]); }
  shutdown(): void {
    this.shuttingDown = true;
    for (const controller of this.controllers.values()) controller.abort(new Error("daemon stopped"));
    this.controllers.clear();
  }
  private requireMission(missionId: string): MissionV2Record {
    const mission = this.getMission(missionId);
    if (mission === null) throw new MissionV2NotFoundError(missionId);
    return mission;
  }
  private track(run: Promise<void>): void {
    this.inflight.add(run); void run.catch(() => undefined).finally(() => this.inflight.delete(run));
  }
  private publish(missionId: string, type: Parameters<MissionEventBus["publish"]>[0]["type"], payload: Record<string, unknown>): void {
    this.deps.bus.publish({ id: 0, missionId, sequence: 0, type, payload, createdAt: this.now });
  }
  private appendMessage(missionId: string, role: "user" | "assistant", content: string): void {
    this.q("INSERT INTO mission_messages_v2 (mission_id, role, content, created_at) VALUES (?, ?, ?, ?)")
      .run(missionId, role, content, this.now);
  }
  private setState(missionId: string, patch: Partial<MissionV2Record>): MissionV2Record {
    const current = this.requireMission(missionId); const state = patch.state ?? current.state;
    const pick = <K extends keyof MissionV2Record>(key: K): MissionV2Record[K] => (key in patch ? patch[key] as MissionV2Record[K] : current[key]);
    this.q(`UPDATE missions_v2 SET state = ?, waiting_reason = ?, waiting_prompt = ?, completed_at = ?,
      failure_reason = ?, leader_session_id = ?, updated_at = ? WHERE id = ?`)
      .run(state, pick("waitingReason"), pick("waitingPrompt"), pick("completedAt"), pick("failureReason"), pick("leaderSessionId"), this.now, missionId);
    if (state !== current.state) this.publish(missionId, "mission.state_changed", { from: current.state, to: state });
    return this.requireMission(missionId);
  }
  private listTasks(missionId: string): DelegateTaskV2[] {
    return (this.q("SELECT * FROM delegate_tasks_v2 WHERE mission_id = ? ORDER BY created_at, rowid").all(missionId) as unknown as TaskRow[]).map(toTask);
  }
  private activeTaskCount(missionId: string): number {
    const row = this.q("SELECT COUNT(*) AS total FROM delegate_tasks_v2 WHERE mission_id = ? AND state IN ('queued', 'running')").get(missionId) as { total: number };
    return Number(row.total);
  }
  private batchForKey(missionId: string, key: string): DelegateBatchResult | null {
    const rows = this.q("SELECT id, batch_id FROM delegate_tasks_v2 WHERE mission_id = ? AND idempotency_key = ? ORDER BY created_at, rowid")
      .all(missionId, key) as unknown as Array<{ id: string; batch_id: string }>;
    return rows.length === 0
      ? null
      : { batchId: rows[0]?.batch_id ?? "", taskIds: rows.map((row) => row.id), status: "dispatched" };
  }
  /** CAS write with retry: a parallel Worker finishing first only costs a re-read. */
  private updateBrief(missionId: string, patch: Parameters<BriefStoreV2["updateBriefCas"]>[2]): void {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const brief = this.deps.briefStore.getBrief(missionId);
      if (brief === null) return;
      try { this.deps.briefStore.updateBriefCas(missionId, brief.version, patch); return; } catch { /* re-read and retry */ }
    }
  }
  private memberFor(mission: MissionV2Record, agentId: string): LaunchTeamMember | undefined {
    return mission.team.find((member) => member.name === agentId);
  }
  /** ONE Leader turn at a time per Mission: a wake is queued, never interleaved. */
  private wake(missionId: string, request: string): void {
    if (this.shuttingDown) return;
    const previous = this.turnQueue.get(missionId) ?? Promise.resolve();
    const run = previous.then(() => this.leaderTurn(missionId, request)).catch((error: unknown) => this.failMission(missionId, error));
    this.turnQueue.set(missionId, run);
    this.track(run);
  }
  private failMission(missionId: string, error: unknown): void {
    if (this.shuttingDown) return;
    const reason = error instanceof Error ? error.message : String(error);
    this.setState(missionId, { state: "failed", failureReason: reason });
    this.publish(missionId, "mission.failed", { reason });
  }
  private async leaderTurn(missionId: string, request: string): Promise<void> {
    const mission = this.requireMission(missionId); const brief = this.deps.briefStore.getBrief(missionId);
    const leader = mission.team[0];
    if (brief === null || mission.worktreePath === null || leader === undefined) return;
    const controller = new AbortController(); this.controllers.set(missionId, controller);
    const squad = mission.mode === "squad";
    const allowedTools: ControlToolName[] = ["read_context", "search_missions", "ask_human", ...(squad ? (["delegate"] as const) : [])];
    try {
      const context = await this.buildContext(mission, brief, leader, request, mission.leaderSessionId !== null);
      const result = await runAgent(this.deps.runtime, {
        missionId, projectId: mission.projectId, worktreePath: mission.worktreePath, runId: this.id(),
        provenanceId: context.provenanceId, agentId: leader.name, agentRole: leader.role || "Leader",
        agentInstructions: context.instructions, harnessId: leader.harness, allowedTools, objective: request,
        permissionMode: squad ? "read-only" : leader.permissionMode, prompt: context.prompt,
        nativeSessionId: mission.leaderSessionId, signal: controller.signal,
        ...(leader.model !== undefined ? { model: leader.model } : {}) });
      if (result.summary !== undefined) this.appendMessage(missionId, "assistant", result.summary);
      if (result.sessionId !== null) this.setState(missionId, { leaderSessionId: result.sessionId });
      this.q("UPDATE missions_v2 SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ? WHERE id = ?")
        .run(result.inputTokens, result.outputTokens, missionId);
      if (result.failure !== null) this.failMission(missionId, new Error(result.failure));
      else if (!result.fenced) await this.settleNaturalEnd(missionId);
    } finally { this.controllers.delete(missionId); }
  }
  /** The automatic acceptance rule (§4.5): never force an AI Review. */
  private async settleNaturalEnd(missionId: string): Promise<void> {
    const mission = this.requireMission(missionId);
    if (mission.state !== "running" || this.activeTaskCount(missionId) > 0) return;
    const { worktreePath, baseCommit } = mission;
    // A Solo Agent works directly in the Mission worktree, so its delivery must
    // be checkpointed here: an unreleased branch would lose the human's work.
    if (worktreePath !== null) await this.deps.worktrees.checkpointCommit(worktreePath, `feat(kuro): delivery ${missionId}`).catch(() => null);
    const diff = worktreePath !== null && baseCommit !== null ? await this.deps.worktrees.diffFromBase(worktreePath, baseCommit).catch(() => null) : null;
    const hasWork = diff !== null && (diff.hasCommits || diff.changedFiles.length > 0);
    this.setState(missionId, { state: "waiting", waitingReason: hasWork ? "acceptance" : "input",
      waitingPrompt: hasWork ? null : "Continue the conversation to keep working." });
  }
  private async buildContext(
    mission: MissionV2Record, brief: MissionBriefV2, member: LaunchTeamMember, request: string, resume: boolean,
  ): Promise<{ prompt: string; instructions: string; provenanceId: string }> {
    const store = this.deps.homeStore;
    const [rules, projectRules, notes, skills, homeCommit] = await Promise.all([
      store.listGlobalRules(), store.listProjectRules(mission.projectId), store.listProjectNotes(mission.projectId),
      store.discoverSkills(), store.head(),
    ]);
    const homeAgent = await store.findAgent(member.name);
    const instructions = homeAgent?.instructions ?? `${member.name}: ${member.role || "Specialist"}`;
    const built = buildExternalContextV2({
      agent: { id: member.name, role: member.role || "Specialist", instructions }, homeCommit,
      rules: [...rules, ...projectRules], notes, brief,
      skills: skills.map((skill) => ({ path: skill.relativePath, title: skill.title, summary: skill.summary })),
      mode: resume ? "native_resume" : "fresh", currentRequest: request });
    const provenance = this.deps.briefStore.recordProvenance({
      missionId: mission.id, runId: this.id(), agentId: member.name, ...built.provenance,
      staticPrefixHash: built.staticPrefixHash });
    return { prompt: built.prompt, instructions, provenanceId: provenance.id };
  }
  private async runBatch(missionId: string, batchId: string): Promise<void> {
    try { await this.runBatchUnsafe(missionId, batchId); } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      for (const task of this.listTasks(missionId)) if (task.batchId === batchId && task.state === "queued") this.markTask(task.id, "failed", null, reason);
      this.failMission(missionId, new Error(`delegate batch failed: ${reason}`));
    }
  }
  private async runBatchUnsafe(missionId: string, batchId: string): Promise<void> {
    const mission = this.requireMission(missionId);
    const tasks = this.listTasks(missionId).filter((task) => task.batchId === batchId);
    const writers = tasks.filter((task) => this.memberFor(mission, task.agentId)?.permissionMode === "workspace-write");
    const parallel = writers.length >= 2;
    if (this.shuttingDown) return;
    // Two or more writers run concurrently in derived checkouts; sequential
    // relays share the Mission worktree and must therefore never overlap.
    const results: Array<WorkerOutcomeV2 | null> = [];
    if (parallel) {
      results.push(...await Promise.all(tasks.map((task) =>
        this.withSlot(() => this.executeTask(mission, task, writers.includes(task))))));
    } else for (const task of tasks) results.push(await this.withSlot(() => this.executeTask(mission, task, false)));
    const paired = results
      .map((outcome, index) => (outcome === null ? null : { task: tasks[index]!, outcome }))
      .filter((entry): entry is { task: DelegateTaskV2; outcome: WorkerOutcomeV2 } => entry !== null);
    const outcomes = paired.map((entry) => entry.outcome);
    if (paired.length > 0) {
      const addArtifacts = paired.map(({ task, outcome }) => ({
        taskId: task.id, agentId: task.agentId, role: task.role,
        summary: outcome.summary, paths: outcome.artifacts, commit: outcome.commit, createdAt: this.now,
      }));
      this.updateBrief(missionId, {
        addDecisions: outcomes.flatMap((outcome) => outcome.decisions),
        addRejected: outcomes.flatMap((outcome) => outcome.rejected),
        verification: outcomes.find((outcome) => outcome.verification)?.verification ?? null, addArtifacts,
      });
    }
    if (this.activeTaskCount(missionId) > 0) return;
    const failed = this.listTasks(missionId).filter((task) => task.batchId === batchId && task.state === "failed");
    if (tasks.length > 0 && failed.length === tasks.length) {
      return void this.setState(missionId, { state: "waiting", waitingReason: "input", waitingPrompt: "Every sub-task failed; how now?" });
    }
    const notes = outcomes.map((outcome) => `${outcome.summary}${outcome.commit === null ? "" : ` @${outcome.commit}`}`);
    this.wake(missionId, notes.length > 0 ? `Sub-tasks finished. Results:\n${notes.join("\n")}` : "Sub-tasks finished.");
  }
  /** One sub-task: a parallel writer gets a derived checkout merged back here. */
  private async executeTask(mission: MissionV2Record, task: DelegateTaskV2, parallel: boolean): Promise<WorkerOutcomeV2 | null> {
    const member = this.memberFor(mission, task.agentId); const brief = this.deps.briefStore.getBrief(mission.id);
    if (member === undefined || brief === null || mission.worktreePath === null) {
      this.markTask(task.id, "failed", null, `unknown team member ${task.agentId}`); return null;
    }
    const subBase = parallel ? ((await gitHead(mission.worktreePath)) ?? mission.baseCommit) : null;
    const sub = parallel && subBase !== null ? await this.deps.worktrees.provisionSubWorktree({
      missionId: mission.id, taskId: task.id, baseCommit: subBase, projectPath: mission.projectPath }) : null;
    const worktreePath = sub?.worktreePath ?? mission.worktreePath;
    this.q("UPDATE delegate_tasks_v2 SET state = 'running' WHERE id = ?").run(task.id);
    let delivered: WorkerOutcomeV2 | null = null;
    try {
      const context = await this.buildContext(mission, brief, member, task.objective, false);
      const result = await runAgent(this.deps.runtime, {
        missionId: mission.id, projectId: mission.projectId, worktreePath, runId: task.id,
        provenanceId: context.provenanceId, agentId: task.agentId, agentRole: member.role || "Specialist",
        agentInstructions: context.instructions, harnessId: member.harness, permissionMode: member.permissionMode,
        objective: task.objective, prompt: context.prompt, nativeSessionId: null,
        allowedTools: ["read_context", "search_missions"],
        ...(member.model !== undefined ? { model: member.model } : {}) });
      if (result.failure !== null) {
        if (sub !== null) await this.deps.worktrees.releaseWorktree(sub.worktreePath).catch(() => undefined);
        this.markTask(task.id, "failed", null, result.failure);
        return null;
      }
      const commit = await this.deps.worktrees.checkpointCommit(worktreePath, `feat(kuro): ${task.agentId} ${task.objective.slice(0, 60)}`);
      const outcome = parseWorkerOutcome(result.output, commit);
      const verification = task.runVerify ? await this.runVerify(mission.id, worktreePath) : null;
      delivered = { ...outcome, ...(verification === null ? {} : { verification }) };
      this.markTask(task.id, "done", delivered, null);
    } catch (error) {
      if (sub !== null) await this.deps.worktrees.releaseWorktree(sub.worktreePath).catch(() => undefined);
      this.markTask(task.id, "failed", null, error instanceof Error ? error.message : String(error));
      return null;
    }
    if (sub === null || delivered === null) return delivered;
    const merged = await this.serialMerge(mission.id, () => this.deps.worktrees.mergeSubWorktree({
      missionWorktreePath: mission.worktreePath ?? "", subBranch: sub.branch, subWorktreePath: sub.worktreePath }));
    if (merged.merged) return delivered;
    const conflicted: WorkerOutcomeV2 = {
      ...delivered, summary: `${delivered.summary} (merge conflict)`, commit: null,
      decisions: [...delivered.decisions, `conflict: ${merged.conflictFiles.join(", ") || "unknown files"}`],
    };
    this.markTask(task.id, "failed", conflicted, `merge conflict: ${merged.conflictFiles.join(", ")}`);
    return conflicted;
  }
  /** Two parallel writers must never merge into ONE worktree at once. */
  private serialMerge<T>(missionId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.mergeChains.get(missionId) ?? Promise.resolve();
    const next = previous.then(run, run);
    this.mergeChains.set(missionId, next.catch(() => undefined));
    return next;
  }
  private markTask(id: string, state: string, outcome: WorkerOutcomeV2 | null, error: string | null): void {
    this.q("UPDATE delegate_tasks_v2 SET state = ?, outcome_json = ?, error = ?, finished_at = ? WHERE id = ?")
      .run(state, outcome === null ? null : JSON.stringify(outcome), error, this.now, id);
  }
  /** `verifyCommand` runs in the checkout with a minimal environment and a bound. */
  private async runVerify(missionId: string, worktreePath: string): Promise<string | null> {
    const row = this.q("SELECT verify_command FROM missions_v2 WHERE id = ?").get(missionId) as { verify_command: string | null } | undefined;
    const command = row?.verify_command?.trim() ?? "";
    if (command.length === 0) return null;
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: worktreePath, CI: "1" };
    try {
      const { stdout, stderr } = await execFileAsync("sh", ["-c", command], { cwd: worktreePath, timeout: VERIFY_TIMEOUT_MS, killSignal: "SIGKILL", env });
      return `exit 0: ${tail(stdout || stderr)}`;
    } catch (error) {
      const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      return `exit ${failure.code ?? "unknown"}: ${tail(failure.stderr ?? failure.stdout ?? failure.message ?? "")}`;
    }
  }
  private async withSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.active >= (this.deps.concurrency ?? DEFAULT_CONCURRENCY)) await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active += 1;
    try { return await run(); } finally { this.active -= 1; this.waiters.shift()?.(); }
  }
}
function tail(value: string): string {
  const trimmed = value.trim().split("\n").slice(-20).join("\n");
  return trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}…` : trimmed;
}
