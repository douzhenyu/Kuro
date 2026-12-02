import { createParser } from "eventsource-parser";
import {
  evolutionEventSchema,
  isTerminalMissionEventType,
  missionEventSchema,
} from "@kuro/core";
import type {
  AgentDefinition,
  AgentInput,
  ApproveMissionPlanInput,
  ChangeSetRecord,
  ContextSnapshotRecord,
  DreamRunResult,
  DreamStatus,
  DuplicateAgentInput,
  EditMissionPlanInput,
  EvolutionEvent,
  EvolutionInspection,
  EvolutionRecord,
  HabitDocument,
  HarnessDescriptor,
  HistoryImportInput,
  HistoryImportResult,
  HistoryScanInput,
  HistoryScanResult,
  HistorySource,
  HistorySourceCatalog,
  HomeReposSnapshot,
  HumanInterventionRecord,
  KeepMissionBranchInput,
  MergeMissionInput,
  MissionAcceptanceResult,
  MissionAcceptanceView,
  MissionBriefRecord,
  MissionDetail,
  MissionEvent,
  MissionFollowUpInput,
  MissionIntegrationDiff,
  MissionPlansResponse,
  MissionPlanTransitionResponse,
  MissionPolishInput,
  MissionRecord,
  MissionTokenUsage,
  MissionTurnRecord,
  MissionTurnResult,
  OpenExternalResult,
  OpenExternalTarget,
  PermissionDecisionInput,
  PermissionRequestRecord,
  PrHandoffInput,
  ProjectBinding,
  ProjectFileOverlap,
  ProjectNoteDocument,
  RejectMissionPlanInput,
  SkillDocument,
  SquadDefinition,
  SquadInput,
  StartMissionInput,
  UpdateAgentInput,
  UpdateProjectBindingInput,
  UpdateSquadInput,
  WorkerMessageResult,
  WorkerRunControlInput,
  WorkerRunDiff,
  WorkerRunControlResult,
} from "@kuro/core";
import type { RegisterProjectInput } from "@kuro/core";

/**
 * The only bridge between the Desktop UI and the local Daemon (ADR-0002).
 * Every call goes through the Zod-validated HTTP surface; errors keep the
 * Daemon's machine-readable code so the UI can explain a 409 conflict instead
 * of guessing.
 */

export const DEFAULT_DAEMON_URL = "http://127.0.0.1:4317";

/**
 * Vite dev overrides this, and tests point it at a live ephemeral Daemon.
 *
 * In the dev shell the UI talks to the Daemon through the Vite pass-through
 * proxy (same origin). The proxy never reads or injects the human control token:
 * the client either receives it from a host bridge or the user unlocks it in
 * memory for the session (see `setControlToken`).
 */
export function resolveDaemonBaseUrl(): string {
  const configured = import.meta.env?.VITE_KURO_DAEMON_URL;
  if (configured && configured.trim().length > 0) {
    return configured.trim().replace(/\/+$/, "");
  }
  return import.meta.env?.DEV === true ? "" : DEFAULT_DAEMON_URL;
}

export interface KuroApiErrorIssue {
  path: string;
  message: string;
}

export class KuroApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: KuroApiErrorIssue[];

  constructor(
    status: number,
    code: string,
    message: string,
    issues: KuroApiErrorIssue[] = [],
  ) {
    super(message);
    this.name = "KuroApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

export interface SkillListResponse {
  skills: SkillDocument[];
  externalSkillsDirs: string[];
  externalSkillCount: number;
}

export interface EvolutionEventStreamHandlers {
  onEvent: (event: EvolutionEvent) => void;
  onError?: (error: unknown) => void;
  onClose?: () => void;
}

export interface MissionEventStreamHandlers {
  /** Replays events after this sequence; 0 asks for the whole Mission. */
  after?: number;
  onEvent: (event: MissionEvent) => void;
  onError?: (error: unknown) => void;
  /**
   * `terminal` means the Daemon closed the stream after a terminal Mission
   * event (the Mission itself finished), not that the connection dropped.
   */
  onClose?: (reason: "terminal" | "ended" | "closed") => void;
}

export interface KuroApiClient {
  readonly baseUrl: string;
  /**
   * True when this client currently holds a human control token in memory. The
   * token is never persisted, logged, or placed in a URL; a host bridge or the
   * user's in-session unlock sets it.
   */
  readonly hasControlToken: boolean;
  /** Sets (or clears) the in-memory human control token for this client. */
  setControlToken(token: string | null): void;
  getHealth(): Promise<{
    status: "ok";
    homeRepoPath: string;
    homeHeadCommit: string | null;
    stateDbPath: string;
  }>;
  getHomeRepo(): Promise<HomeReposSnapshot>;
  listHarnesses(): Promise<HarnessDescriptor[]>;
  listHabits(): Promise<HabitDocument[]>;
  setHabitLocked(
    habitId: string,
    locked: boolean,
    expectedRevision?: string,
  ): Promise<HabitDocument>;
  /** Locks or unlocks a reusable Agent document against autonomous edits. */
  setAgentLocked(
    agentId: string,
    locked: boolean,
    expectedRevision?: string,
  ): Promise<AgentDefinition>;
  listAgents(): Promise<AgentDefinition[]>;
  createAgent(input: AgentInput): Promise<AgentDefinition>;
  updateAgent(agentId: string, input: UpdateAgentInput): Promise<AgentDefinition>;
  duplicateAgent(
    agentId: string,
    input?: DuplicateAgentInput,
  ): Promise<AgentDefinition>;
  deleteAgent(agentId: string, expectedRevision?: string): Promise<void>;
  listSquads(): Promise<SquadDefinition[]>;
  createSquad(input: SquadInput): Promise<SquadDefinition>;
  updateSquad(squadId: string, input: UpdateSquadInput): Promise<SquadDefinition>;
  deleteSquad(squadId: string, expectedRevision?: string): Promise<void>;
  listSkills(): Promise<SkillListResponse>;
  getProjectNotes(projectId: string): Promise<ProjectNoteDocument[]>;
  setProjectNoteLocked(
    projectId: string,
    noteId: string,
    locked: boolean,
    expectedRevision?: string,
  ): Promise<ProjectNoteDocument>;
  updateProjectBinding(
    projectId: string,
    input: UpdateProjectBindingInput,
  ): Promise<ProjectBinding>;

  // -------------------------------------------------------------------------
  // Evolution Timeline (autonomous RSI)
  // -------------------------------------------------------------------------
  listEvolutions(missionId?: string): Promise<EvolutionRecord[]>;
  /** One commit plus its evidence, Context Snapshot attribution, and Git patch. */
  getEvolution(evolutionId: string): Promise<EvolutionInspection>;
  /** One-click `git revert` of an Evolution commit. */
  revertEvolution(evolutionId: string, reason?: string): Promise<EvolutionRecord>;
  /** Live applied/reverted/skipped events, for the quiet micro-notice. */
  streamEvolutionEvents(handlers: EvolutionEventStreamHandlers): () => void;

  // -------------------------------------------------------------------------
  // Idle Dream consolidation (slow cadence)
  // -------------------------------------------------------------------------
  getDreamStatus(): Promise<DreamStatus>;
  /** Explicit human invocation; writes one atomic commit per action. */
  runDream(): Promise<{ dream: DreamStatus; result: DreamRunResult }>;

  // -------------------------------------------------------------------------
  // Opt-in local history-scan onboarding
  // -------------------------------------------------------------------------
  /** Discovery only: metadata, never transcript content. */
  getHistoryCatalog(
    source: HistorySource,
    consent: boolean,
  ): Promise<HistorySourceCatalog>;
  /** Reads and redacts ONLY the selected transcripts. */
  scanHistory(input: HistoryScanInput): Promise<HistoryScanResult>;
  /** Seeds the explicitly selected candidates into the Home Repo. */
  importHistoryCandidates(
    input: HistoryImportInput,
  ): Promise<HistoryImportResult>;

  // -------------------------------------------------------------------------
  // Projects and Missions (the live Workbench)
  // -------------------------------------------------------------------------
  listProjects(): Promise<ProjectBinding[]>;
  registerProject(input: RegisterProjectInput): Promise<ProjectBinding>;
  listMissions(projectId?: string): Promise<MissionRecord[]>;
  startMission(input: StartMissionInput): Promise<MissionRecord>;
  getMission(missionId: string, signal?: AbortSignal): Promise<MissionDetail>;
  listMissionTurns(missionId: string): Promise<MissionTurnRecord[]>;
  getMissionBrief(
    missionId: string,
    signal?: AbortSignal,
  ): Promise<MissionBriefRecord | null>;
  listContextSnapshots(
    missionId: string,
    signal?: AbortSignal,
  ): Promise<ContextSnapshotRecord[]>;
  getMissionTokenUsage(
    missionId: string,
    signal?: AbortSignal,
  ): Promise<MissionTokenUsage>;
  getProjectFileOverlaps(
    projectId: string,
    signal?: AbortSignal,
  ): Promise<{ projectId: string; overlaps: ProjectFileOverlap[] }>;
  followUpMission(
    missionId: string,
    input: MissionFollowUpInput,
  ): Promise<MissionTurnResult>;
  streamMissionEvents(
    missionId: string,
    handlers: MissionEventStreamHandlers,
  ): () => void;

  // -------------------------------------------------------------------------
  // Dispatch Plan approval and Permission Gates
  // -------------------------------------------------------------------------
  getMissionPlans(missionId: string): Promise<MissionPlansResponse>;
  approveMissionPlan(
    missionId: string,
    input?: ApproveMissionPlanInput,
  ): Promise<MissionPlanTransitionResponse>;
  rejectMissionPlan(
    missionId: string,
    input?: RejectMissionPlanInput,
  ): Promise<MissionPlanTransitionResponse>;
  editMissionPlan(
    missionId: string,
    input: EditMissionPlanInput,
  ): Promise<MissionPlanTransitionResponse>;
  listPermissionRequests(
    missionId: string,
  ): Promise<PermissionRequestRecord[]>;
  decidePermission(
    missionId: string,
    requestId: string,
    input: PermissionDecisionInput,
  ): Promise<PermissionRequestRecord>;
  listInterventions(missionId: string): Promise<HumanInterventionRecord[]>;

  // -------------------------------------------------------------------------
  // Worker Run control
  // -------------------------------------------------------------------------
  interjectWorkerRun(
    missionId: string,
    workerRunId: string,
    message: string,
  ): Promise<WorkerMessageResult>;
  controlWorkerRun(
    missionId: string,
    workerRunId: string,
    input: WorkerRunControlInput,
  ): Promise<WorkerRunControlResult>;
  getWorkerRunChangeSet(
    missionId: string,
    workerRunId: string,
    signal?: AbortSignal,
  ): Promise<ChangeSetRecord | null>;
  /** The reviewable diff of one attempt: ChangeSet, or the live worktree. */
  getWorkerRunDiff(
    missionId: string,
    workerRunId: string,
    signal?: AbortSignal,
  ): Promise<WorkerRunDiff>;

  // -------------------------------------------------------------------------
  // Acceptance Boundary
  // -------------------------------------------------------------------------
  getMissionAcceptance(
    missionId: string,
    signal?: AbortSignal,
  ): Promise<MissionAcceptanceView>;
  getMissionIntegrationDiff(
    missionId: string,
    signal?: AbortSignal,
  ): Promise<MissionIntegrationDiff>;
  mergeMission(
    missionId: string,
    input?: MergeMissionInput,
  ): Promise<MissionAcceptanceResult>;
  keepMissionBranch(
    missionId: string,
    input?: KeepMissionBranchInput,
  ): Promise<MissionAcceptanceResult>;
  handoffMissionPullRequest(
    missionId: string,
    input?: PrHandoffInput,
  ): Promise<MissionAcceptanceResult>;
  polishMission(
    missionId: string,
    input: MissionPolishInput,
  ): Promise<MissionTurnResult>;
  openMissionExternally(
    missionId: string,
    target: OpenExternalTarget,
  ): Promise<OpenExternalResult>;
}

export interface CreateKuroApiClientOptions {
  baseUrl?: string;
  /**
   * An in-memory human control token (ADR-0012), a getter for a host-provided
   * one, or omitted until the user unlocks control in the session.
   */
  controlToken?: string | (() => string | null);
  fetchImpl?: typeof fetch;
}

/**
 * A Project note id is a POSIX path relative to the Project folder and keeps
 * its `.md` extension (`notes/arch.md`, `.md`, `..md`). Each segment is encoded
 * separately so the path separator stays a real URL path separator and a note
 * named `..md` is never confused with a `..` traversal segment.
 */
export function encodeNotePath(noteId: string): string {
  return noteId.split("/").map(encodeURIComponent).join("/");
}

interface ErrorEnvelope {
  error?: {
    code?: string;
    message?: string;
    issues?: KuroApiErrorIssue[];
  };
}

export function createKuroApiClient(
  options: CreateKuroApiClientOptions = {},
): KuroApiClient {
  const baseUrl = (options.baseUrl ?? resolveDaemonBaseUrl()).replace(
    /\/+$/,
    "",
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  // The token lives in this closure only: no storage, no URL, no logging.
  let controlToken: string | null = null;
  const readControlToken = (): string | null => {
    if (typeof options.controlToken === "function") {
      const value = options.controlToken();
      return value !== null && value.trim().length > 0 ? value.trim() : null;
    }
    return controlToken;
  };
  if (typeof options.controlToken === "string") {
    controlToken = options.controlToken.trim() || null;
  }

  async function request<T>(
    path: string,
    init: RequestInit = {},
    requestOptions: { control?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.headers as Record<string, string> | undefined),
    };
    // The human control token is only attached to the endpoints that require it,
    // so a read-only call never carries authority it does not need.
    if (requestOptions.control === true) {
      const token = readControlToken();
      if (token !== null) headers.authorization = `Bearer ${token}`;
    }
    const response = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      headers,
      ...(requestOptions.signal !== undefined
        ? { signal: requestOptions.signal }
        : {}),
    });
    const text = await response.text();
    let body: unknown = null;
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        if (!response.ok) {
          throw new KuroApiError(
            response.status,
            "invalid_response",
            `Daemon returned non-JSON response for ${path}`,
          );
        }
      }
    }
    if (!response.ok) {
      const envelope = body as ErrorEnvelope | null;
      throw new KuroApiError(
        response.status,
        envelope?.error?.code ?? "request_failed",
        envelope?.error?.message ?? `Request failed with ${response.status}`,
        envelope?.error?.issues ?? [],
      );
    }
    return body as T;
  }

  const missionPath = (missionId: string) =>
    `/api/missions/${encodeURIComponent(missionId)}`;

  return {
    baseUrl,
    get hasControlToken() {
      return readControlToken() !== null;
    },
    setControlToken(token) {
      controlToken =
        token !== null && token.trim().length > 0 ? token.trim() : null;
    },
    async getHealth() {
      return request("/health");
    },
    async getHomeRepo() {
      return request<HomeReposSnapshot>("/api/home-repo");
    },
    async listHarnesses() {
      const body = await request<{ harnesses: HarnessDescriptor[] }>(
        "/api/harnesses",
      );
      return body.harnesses;
    },
    async listHabits() {
      const body = await request<{ habits: HabitDocument[] }>("/api/habits");
      return body.habits;
    },
    async setHabitLocked(habitId, locked, expectedRevision) {
      const body = await request<{ habit: HabitDocument }>(
        `/api/habits/${encodeURIComponent(habitId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            locked,
            ...(expectedRevision ? { expectedRevision } : {}),
          }),
        },
      );
      return body.habit;
    },
    async setAgentLocked(agentId, locked, expectedRevision) {
      const body = await request<{ agent: AgentDefinition }>(
        `/api/agents/${encodeURIComponent(agentId)}/lock`,
        {
          method: "PATCH",
          body: JSON.stringify({
            locked,
            ...(expectedRevision ? { expectedRevision } : {}),
          }),
        },
      );
      return body.agent;
    },
    async listAgents() {
      const body = await request<{ agents: AgentDefinition[] }>("/api/agents");
      return body.agents;
    },
    async createAgent(input) {
      const body = await request<{ agent: AgentDefinition }>("/api/agents", {
        method: "POST",
        body: JSON.stringify(input),
      });
      return body.agent;
    },
    async updateAgent(agentId, input) {
      const body = await request<{ agent: AgentDefinition }>(
        `/api/agents/${encodeURIComponent(agentId)}`,
        { method: "PUT", body: JSON.stringify(input) },
      );
      return body.agent;
    },
    async duplicateAgent(agentId, input = {}) {
      const body = await request<{ agent: AgentDefinition }>(
        `/api/agents/${encodeURIComponent(agentId)}/duplicate`,
        { method: "POST", body: JSON.stringify(input) },
      );
      return body.agent;
    },
    async deleteAgent(agentId, expectedRevision) {
      await request(`/api/agents/${encodeURIComponent(agentId)}`, {
        method: "DELETE",
        ...(expectedRevision
          ? { headers: { "if-match": expectedRevision } }
          : {}),
      });
    },
    async listSquads() {
      const body = await request<{ squads: SquadDefinition[] }>("/api/squads");
      return body.squads;
    },
    async createSquad(input) {
      const body = await request<{ squad: SquadDefinition }>("/api/squads", {
        method: "POST",
        body: JSON.stringify(input),
      });
      return body.squad;
    },
    async updateSquad(squadId, input) {
      const body = await request<{ squad: SquadDefinition }>(
        `/api/squads/${encodeURIComponent(squadId)}`,
        { method: "PUT", body: JSON.stringify(input) },
      );
      return body.squad;
    },
    async deleteSquad(squadId, expectedRevision) {
      await request(`/api/squads/${encodeURIComponent(squadId)}`, {
        method: "DELETE",
        ...(expectedRevision
          ? { headers: { "if-match": expectedRevision } }
          : {}),
      });
    },
    async listSkills() {
      return request<SkillListResponse>("/api/skills");
    },
    async getProjectNotes(projectId) {
      const body = await request<{ notes: ProjectNoteDocument[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/notes`,
      );
      return body.notes;
    },
    async setProjectNoteLocked(projectId, noteId, locked, expectedRevision) {
      const body = await request<{ note: ProjectNoteDocument }>(
        `/api/projects/${encodeURIComponent(projectId)}/notes/${encodeNotePath(noteId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            locked,
            ...(expectedRevision ? { expectedRevision } : {}),
          }),
        },
      );
      return body.note;
    },
    async updateProjectBinding(projectId, input) {
      return request<ProjectBinding>(
        `/api/projects/${encodeURIComponent(projectId)}`,
        { method: "PATCH", body: JSON.stringify(input) },
      );
    },

    // -----------------------------------------------------------------------
    // Evolution Timeline
    // -----------------------------------------------------------------------
    async listEvolutions(missionId) {
      const query =
        missionId === undefined
          ? ""
          : `?missionId=${encodeURIComponent(missionId)}`;
      const body = await request<{ evolutions: EvolutionRecord[] }>(
        `/api/evolutions${query}`,
      );
      return body.evolutions;
    },
    async getEvolution(evolutionId) {
      const body = await request<{ inspection: EvolutionInspection }>(
        `/api/evolutions/${encodeURIComponent(evolutionId)}`,
      );
      return body.inspection;
    },
    async revertEvolution(evolutionId, reason) {
      const body = await request<{ evolution: EvolutionRecord }>(
        `/api/evolutions/${encodeURIComponent(evolutionId)}/revert`,
        {
          method: "POST",
          body: JSON.stringify(reason === undefined ? {} : { reason }),
        },
        { control: true },
      );
      return body.evolution;
    },
    streamEvolutionEvents(handlers) {
      return streamSse({
        url: `${baseUrl}/api/evolutions/events`,
        fetchImpl,
        eventName: "evolution-event",
        parse: parseEvolutionEventFrame,
        onEvent: handlers.onEvent,
        ...(handlers.onError ? { onError: handlers.onError } : {}),
        onClose: () => handlers.onClose?.(),
      });
    },

    // -----------------------------------------------------------------------
    // Idle Dream consolidation
    // -----------------------------------------------------------------------
    async getDreamStatus() {
      const body = await request<{ dream: DreamStatus }>("/api/dream");
      return body.dream;
    },
    async runDream() {
      return request<{ dream: DreamStatus; result: DreamRunResult }>(
        "/api/dream/run",
        { method: "POST", body: JSON.stringify({}) },
        { control: true },
      );
    },

    // -----------------------------------------------------------------------
    // Opt-in local history-scan onboarding
    // -----------------------------------------------------------------------
    async getHistoryCatalog(source, consent) {
      const body = await request<{ catalog: HistorySourceCatalog }>(
        `/api/onboarding/history?source=${encodeURIComponent(source)}&consent=${consent ? "true" : "false"}`,
        {},
        { control: true },
      );
      return body.catalog;
    },
    async scanHistory(input) {
      const body = await request<{ scan: HistoryScanResult }>(
        "/api/onboarding/history/scan",
        { method: "POST", body: JSON.stringify(input) },
        { control: true },
      );
      return body.scan;
    },
    async importHistoryCandidates(input) {
      return request<HistoryImportResult>(
        "/api/onboarding/history/import",
        { method: "POST", body: JSON.stringify(input) },
        { control: true },
      );
    },

    // -----------------------------------------------------------------------
    // Projects and Missions
    // -----------------------------------------------------------------------
    async listProjects() {
      const body = await request<{ projects: ProjectBinding[] }>(
        "/api/projects",
      );
      return body.projects;
    },
    async registerProject(input) {
      return request<ProjectBinding>("/api/projects", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    async listMissions(projectId) {
      const query =
        projectId === undefined
          ? ""
          : `?projectId=${encodeURIComponent(projectId)}`;
      const body = await request<{ missions: MissionRecord[] }>(
        `/api/missions${query}`,
      );
      return body.missions;
    },
    async startMission(input) {
      const body = await request<{ mission: MissionRecord }>("/api/missions", {
        method: "POST",
        body: JSON.stringify(input),
      });
      return body.mission;
    },
    async getMission(missionId, signal) {
      return request<MissionDetail>(missionPath(missionId), {}, { signal });
    },
    async listMissionTurns(missionId) {
      const body = await request<{ turns: MissionTurnRecord[] }>(
        `${missionPath(missionId)}/turns`,
      );
      return body.turns;
    },
    async getMissionBrief(missionId, signal) {
      const body = await request<{ brief: MissionBriefRecord | null }>(
        `${missionPath(missionId)}/brief`,
        {},
        { signal },
      );
      return body.brief;
    },
    async listContextSnapshots(missionId, signal) {
      const body = await request<{ snapshots: ContextSnapshotRecord[] }>(
        `${missionPath(missionId)}/context-snapshots`,
        {},
        { signal },
      );
      return body.snapshots;
    },
    async getMissionTokenUsage(missionId, signal) {
      return request<MissionTokenUsage>(
        `${missionPath(missionId)}/token-usage`,
        {},
        { signal },
      );
    },
    async getProjectFileOverlaps(projectId, signal) {
      return request<{ projectId: string; overlaps: ProjectFileOverlap[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/file-overlaps`,
        {},
        { signal },
      );
    },
    async followUpMission(missionId, input) {
      return request<MissionTurnResult>(`${missionPath(missionId)}/turns`, {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    streamMissionEvents(missionId, handlers) {
      const controller = new AbortController();
      let closed = false;
      const after = handlers.after ?? 0;
      void (async () => {
        try {
          const response = await fetchImpl(
            `${baseUrl}${missionPath(missionId)}/events?after=${after}`,
            {
              headers: { accept: "text/event-stream" },
              signal: controller.signal,
            },
          );
          if (!response.ok || response.body === null) {
            throw new KuroApiError(
              response.status,
              "stream_failed",
              `Mission event stream failed with ${response.status}`,
            );
          }
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let terminal = false;
          let cleanEnd = false;
          // ADR-0010: a maintained SSE parser instead of hand-rolled framing.
          const parser = createParser({
            onEvent: (message) => {
              if (message.event === "mission-stream-end") {
                cleanEnd = true;
                return;
              }
              if (
                message.event !== "mission-event" ||
                message.data.length === 0
              ) {
                return;
              }
              const parsed = parseMissionEventFrame(message.data);
              if (parsed === null) return;
              if (isTerminalMissionEventType(parsed.type)) terminal = true;
              handlers.onEvent(parsed);
            },
          });
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            parser.feed(decoder.decode(value, { stream: true }));
          }
          // Flush any trailing multibyte character from the decoder.
          parser.feed(decoder.decode());
          if (!closed) {
            handlers.onClose?.(terminal || cleanEnd ? "terminal" : "ended");
          }
        } catch (error) {
          if (!closed) {
            if (controller.signal.aborted) handlers.onClose?.("closed");
            else handlers.onError?.(error);
          }
        }
      })();
      return () => {
        closed = true;
        controller.abort();
      };
    },

    // -----------------------------------------------------------------------
    // Plan approval and Permission Gates
    // -----------------------------------------------------------------------
    async getMissionPlans(missionId) {
      return request<MissionPlansResponse>(`${missionPath(missionId)}/plans`);
    },
    async approveMissionPlan(missionId, input = {}) {
      return request<MissionPlanTransitionResponse>(
        `${missionPath(missionId)}/plan/approve`,
        { method: "POST", body: JSON.stringify(input) },
      );
    },
    async rejectMissionPlan(missionId, input = {}) {
      return request<MissionPlanTransitionResponse>(
        `${missionPath(missionId)}/plan/reject`,
        { method: "POST", body: JSON.stringify(input) },
      );
    },
    async editMissionPlan(missionId, input) {
      return request<MissionPlanTransitionResponse>(
        `${missionPath(missionId)}/plan`,
        { method: "PUT", body: JSON.stringify(input) },
      );
    },
    async listPermissionRequests(missionId) {
      const body = await request<{ requests: PermissionRequestRecord[] }>(
        `${missionPath(missionId)}/permission-requests`,
      );
      return body.requests;
    },
    async decidePermission(missionId, requestId, input) {
      const body = await request<{ request: PermissionRequestRecord }>(
        `${missionPath(missionId)}/permission-requests/${encodeURIComponent(requestId)}/decision`,
        { method: "POST", body: JSON.stringify(input) },
        { control: true },
      );
      return body.request;
    },
    async listInterventions(missionId) {
      const body = await request<{ interventions: HumanInterventionRecord[] }>(
        `${missionPath(missionId)}/interventions`,
      );
      return body.interventions;
    },

    // -----------------------------------------------------------------------
    // Worker Run control
    // -----------------------------------------------------------------------
    async interjectWorkerRun(missionId, workerRunId, message) {
      return request<WorkerMessageResult>(
        `${missionPath(missionId)}/worker-runs/${encodeURIComponent(workerRunId)}/message`,
        {
          method: "POST",
          body: JSON.stringify({ workerRunId, message }),
        },
        { control: true },
      );
    },
    async controlWorkerRun(missionId, workerRunId, input) {
      return request<WorkerRunControlResult>(
        `${missionPath(missionId)}/worker-runs/${encodeURIComponent(workerRunId)}/control`,
        { method: "POST", body: JSON.stringify(input) },
        { control: true },
      );
    },
    async getWorkerRunChangeSet(missionId, workerRunId, signal) {
      const body = await request<{ changeSet: ChangeSetRecord }>(
        `${missionPath(missionId)}/worker-runs/${encodeURIComponent(workerRunId)}/changeset`,
        {},
        { signal },
      ).catch((error: unknown) => {
        if (error instanceof KuroApiError && error.code === "changeset_not_found") {
          return null;
        }
        throw error;
      });
      return body === null ? null : body.changeSet;
    },
    async getWorkerRunDiff(missionId, workerRunId, signal) {
      return request<WorkerRunDiff>(
        `${missionPath(missionId)}/worker-runs/${encodeURIComponent(workerRunId)}/diff`,
        {},
        { signal },
      );
    },

    // -----------------------------------------------------------------------
    // Acceptance Boundary
    // -----------------------------------------------------------------------
    async getMissionAcceptance(missionId, signal) {
      return request<MissionAcceptanceView>(
        `${missionPath(missionId)}/acceptance`,
        {},
        { signal },
      );
    },
    async getMissionIntegrationDiff(missionId, signal) {
      return request<MissionIntegrationDiff>(
        `${missionPath(missionId)}/integration/diff`,
        {},
        { signal },
      );
    },
    async mergeMission(missionId, input = {}) {
      return request<MissionAcceptanceResult>(
        `${missionPath(missionId)}/acceptance/merge`,
        { method: "POST", body: JSON.stringify(input) },
      );
    },
    async keepMissionBranch(missionId, input = {}) {
      return request<MissionAcceptanceResult>(
        `${missionPath(missionId)}/acceptance/keep-branch`,
        { method: "POST", body: JSON.stringify(input) },
      );
    },
    async handoffMissionPullRequest(missionId, input = {}) {
      return request<MissionAcceptanceResult>(
        `${missionPath(missionId)}/acceptance/pr-handoff`,
        { method: "POST", body: JSON.stringify(input) },
      );
    },
    async polishMission(missionId, input) {
      return request<MissionTurnResult>(
        `${missionPath(missionId)}/acceptance/polish`,
        { method: "POST", body: JSON.stringify(input) },
      );
    },
    async openMissionExternally(missionId, target) {
      return request<OpenExternalResult>(
        `${missionPath(missionId)}/open`,
        { method: "POST", body: JSON.stringify({ target }) },
        { control: true },
      );
    },
  };
}

/**
 * One reusable SSE reader for the Daemon's live streams (ADR-0010: framing is
 * delegated to `eventsource-parser`). Returns a disposer that aborts the
 * connection.
 */
function streamSse<T>(options: {
  url: string;
  fetchImpl: typeof fetch;
  eventName: string;
  parse: (data: string) => T | null;
  onEvent: (value: T) => void;
  onError?: (error: unknown) => void;
  onClose?: () => void;
}): () => void {
  const controller = new AbortController();
  let closed = false;
  void (async () => {
    try {
      const response = await options.fetchImpl(options.url, {
        headers: { accept: "text/event-stream" },
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) {
        throw new KuroApiError(
          response.status,
          "stream_failed",
          `Event stream failed with ${response.status}`,
        );
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createParser({
        onEvent: (message) => {
          if (message.event !== options.eventName || message.data.length === 0) {
            return;
          }
          const parsed = options.parse(message.data);
          if (parsed !== null) options.onEvent(parsed);
        },
      });
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        parser.feed(decoder.decode(value, { stream: true }));
      }
      parser.feed(decoder.decode());
      if (!closed) options.onClose?.();
    } catch (error) {
      if (!closed) {
        if (controller.signal.aborted) options.onClose?.();
        else options.onError?.(error);
      }
    }
  })();
  return () => {
    closed = true;
    controller.abort();
  };
}

/** Parses one `evolution-event` frame, ignoring a frame the Daemon never wrote. */
function parseEvolutionEventFrame(data: string): EvolutionEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  const result = evolutionEventSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/** Parses one `mission-event` frame, ignoring a frame the Daemon never wrote. */
function parseMissionEventFrame(data: string): MissionEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  const result = missionEventSchema.safeParse(parsed);
  return result.success ? result.data : null;
}
