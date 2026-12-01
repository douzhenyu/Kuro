/// <reference types="vite/client" />
import type {
  AgentDefinition,
  AgentInput,
  DuplicateAgentInput,
  HabitDocument,
  HarnessDescriptor,
  HomeReposSnapshot,
  ProjectBinding,
  ProjectNoteDocument,
  SkillDocument,
  SquadDefinition,
  SquadInput,
  UpdateAgentInput,
  UpdateProjectBindingInput,
  UpdateSquadInput,
} from "@kuro/core";

/**
 * The only bridge between the Desktop UI and the local Daemon (ADR-0002).
 * Every call goes through the Zod-validated HTTP surface; errors keep the
 * Daemon's machine-readable code so the UI can explain a 409 conflict instead
 * of guessing.
 */

export const DEFAULT_DAEMON_URL = "http://127.0.0.1:4317";

/** Vite dev overrides this, and tests point it at a live ephemeral Daemon. */
export function resolveDaemonBaseUrl(): string {
  const configured = import.meta.env?.VITE_KURO_DAEMON_URL;
  return configured && configured.trim().length > 0
    ? configured.trim().replace(/\/+$/, "")
    : DEFAULT_DAEMON_URL;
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

export interface KuroApiClient {
  readonly baseUrl: string;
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
}

export interface CreateKuroApiClientOptions {
  baseUrl?: string;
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

  async function request<T>(
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.headers as Record<string, string> | undefined),
      },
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

  return {
    baseUrl,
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
  };
}
