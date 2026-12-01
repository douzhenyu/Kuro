import { missionEventSchema } from "@kuro/core";
import type {
  AgentDefinition,
  AgentInput,
  ApproveMissionPlanInput,
  ChangeSetRecord,
  ContextSnapshotRecord,
  DuplicateAgentInput,
  EditMissionPlanInput,
  HabitDocument,
  HarnessDescriptor,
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
 * In the dev shell the UI talks to the Daemon through the Vite proxy (same
 * origin), so the proxy can attach the human control token server-side instead
 * of the browser holding it. A production/embedded build addresses the Daemon
 * directly and supplies the token through `VITE_KURO_CONTROL_TOKEN`.
 */
export function resolveDaemonBaseUrl(): string {
  const configured = import.meta.env?.VITE_KURO_DAEMON_URL;
  if (configured && configured.trim().length > 0) {
    return configured.trim().replace(/\/+$/, "");
  }
  return import.meta.env?.DEV === true ? "" : DEFAULT_DAEMON_URL;
}

/**
 * The human control token (ADR-0012) a browser client must present on control
 * endpoints. In the dev shell the Vite proxy injects it server-side; an
 * embedded/test client passes it explicitly. It is NEVER read from a URL or a
 * Mission document, and it is never sent to a Harness process.
 */
export function resolveControlToken(): string | undefined {
  const configured = import.meta.env?.VITE_KURO_CONTROL_TOKEN;
  return configured && configured.trim().length > 0
    ? configured.trim()
    : undefined;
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

export interface MissionEventStreamHandlers {
  /** Replays events after this sequence; 0 asks for the whole Mission. */
  after?: number;
  onEvent: (event: MissionEvent) => void;
  onError?: (error: unknown) => void;
  onClose?: (reason: "ended" | "closed") => void;
}

export interface KuroApiClient {
  readonly baseUrl: string;
  /** Present only when this client authenticates human control endpoints itself. */
  readonly controlToken: string | null;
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
  // Projects and Missions (the live Workbench)
  // -------------------------------------------------------------------------
  listProjects(): Promise<ProjectBinding[]>;
  registerProject(input: RegisterProjectInput): Promise<ProjectBinding>;
  listMissions(projectId?: string): Promise<MissionRecord[]>;
  startMission(input: StartMissionInput): Promise<MissionRecord>;
  getMission(missionId: string): Promise<MissionDetail>;
  listMissionTurns(missionId: string): Promise<MissionTurnRecord[]>;
  getMissionBrief(missionId: string): Promise<MissionBriefRecord | null>;
  listContextSnapshots(missionId: string): Promise<ContextSnapshotRecord[]>;
  getMissionTokenUsage(missionId: string): Promise<MissionTokenUsage>;
  getProjectFileOverlaps(
    projectId: string,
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
  ): Promise<ChangeSetRecord | null>;

  // -------------------------------------------------------------------------
  // Acceptance Boundary
  // -------------------------------------------------------------------------
  getMissionAcceptance(missionId: string): Promise<MissionAcceptanceView>;
  getMissionIntegrationDiff(
    missionId: string,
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
  controlToken?: string;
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
  const controlToken =
    options.controlToken ?? resolveControlToken() ?? null;

  async function request<T>(
    path: string,
    init: RequestInit = {},
    requestOptions: { control?: boolean } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.headers as Record<string, string> | undefined),
    };
    // The human control token is only attached to the endpoints that require it,
    // so a read-only call never carries authority it does not need.
    if (requestOptions.control === true && controlToken !== null) {
      headers.authorization = `Bearer ${controlToken}`;
    }
    const response = await fetchImpl(`${baseUrl}${path}`, { ...init, headers });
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
    controlToken,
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
    async getMission(missionId) {
      return request<MissionDetail>(missionPath(missionId));
    },
    async listMissionTurns(missionId) {
      const body = await request<{ turns: MissionTurnRecord[] }>(
        `${missionPath(missionId)}/turns`,
      );
      return body.turns;
    },
    async getMissionBrief(missionId) {
      const body = await request<{ brief: MissionBriefRecord | null }>(
        `${missionPath(missionId)}/brief`,
      );
      return body.brief;
    },
    async listContextSnapshots(missionId) {
      const body = await request<{ snapshots: ContextSnapshotRecord[] }>(
        `${missionPath(missionId)}/context-snapshots`,
      );
      return body.snapshots;
    },
    async getMissionTokenUsage(missionId) {
      return request<MissionTokenUsage>(`${missionPath(missionId)}/token-usage`);
    },
    async getProjectFileOverlaps(projectId) {
      return request<{ projectId: string; overlaps: ProjectFileOverlap[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/file-overlaps`,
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
          const frames = createSseDecoder();
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            for (const frame of frames.push(decoder.decode(value, { stream: true }))) {
              if (frame.event !== "mission-event" || frame.data.length === 0) {
                continue;
              }
              const parsed = parseMissionEventFrame(frame.data);
              if (parsed !== null) handlers.onEvent(parsed);
            }
          }
          if (!closed) handlers.onClose?.("ended");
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
    async getWorkerRunChangeSet(missionId, workerRunId) {
      const body = await request<{ changeSet: ChangeSetRecord }>(
        `${missionPath(missionId)}/worker-runs/${encodeURIComponent(workerRunId)}/changeset`,
      ).catch((error: unknown) => {
        if (error instanceof KuroApiError && error.code === "changeset_not_found") {
          return null;
        }
        throw error;
      });
      return body === null ? null : body.changeSet;
    },

    // -----------------------------------------------------------------------
    // Acceptance Boundary
    // -----------------------------------------------------------------------
    async getMissionAcceptance(missionId) {
      return request<MissionAcceptanceView>(
        `${missionPath(missionId)}/acceptance`,
      );
    },
    async getMissionIntegrationDiff(missionId) {
      return request<MissionIntegrationDiff>(
        `${missionPath(missionId)}/integration/diff`,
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

export interface SseFrame {
  id: string | null;
  event: string | null;
  data: string;
}

/**
 * A streaming Server-Sent Events decoder. It never throws on a partial frame:
 * the caller feeds decoded chunks and receives only complete frames, so a
 * multi-byte character or a half-written `data:` line split across TCP reads is
 * reassembled instead of corrupting the Mission stream.
 */
export function createSseDecoder(): { push(chunk: string): SseFrame[] } {
  let buffer = "";
  return {
    push(chunk) {
      buffer += chunk;
      // Normalize CRLF once the whole chunk is in the buffer, so a split
      // `\r\n` pair is never mistaken for two line breaks.
      buffer = buffer.replace(/\r\n/g, "\n");
      const frames: SseFrame[] = [];
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const frame = parseFrame(raw);
        if (frame !== null) frames.push(frame);
        boundary = buffer.indexOf("\n\n");
      }
      return frames;
    },
  };
}

function parseFrame(raw: string): SseFrame | null {
  let id: string | null = null;
  let event: string | null = null;
  const data: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.length === 0 || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const rawValue = colon === -1 ? "" : line.slice(colon + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  if (data.length === 0) return null;
  return { id, event, data: data.join("\n") };
}
