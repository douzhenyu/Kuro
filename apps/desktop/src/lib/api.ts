import { createParser } from "eventsource-parser";
import type {
  HarnessDescriptor, HistoryImportInput, HistoryImportResult, HistoryScanInput, HistoryScanResult,
  HistorySource, HistorySourceCatalog, IntakeSessionV2Record, KnowledgeDoc,
  LaunchTeamMember, MissionBriefV2, MissionEvent, MissionV2Record, PatchLaunchProposalInput,
  WorkerOutcomeV2,
} from "@kuro/core";

/**
 * The single bridge between the Brain v2 Desktop and the local Daemon
 * (ADR-0002, ADR-0015). Every call goes through the Zod-validated HTTP surface;
 * the human control token lives in this closure only — never storage, a URL, or
 * a log — and is attached only to the endpoints that require human authority.
 */
export const DEFAULT_DAEMON_URL = "http://127.0.0.1:4317";

export function resolveDaemonBaseUrl(): string {
  const configured = import.meta.env?.VITE_KURO_DAEMON_URL;
  if (configured && configured.trim().length > 0) return configured.trim().replace(/\/+$/, "");
  return import.meta.env?.DEV === true ? "" : DEFAULT_DAEMON_URL;
}

export class KuroApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "KuroApiError";
    this.status = status;
    this.code = code;
  }
}

export type HarnessId = LaunchTeamMember["harness"];
export type AcceptStrategy = "merge" | "keep_branch" | "pr_handoff";
export type PermissionDecision = "allow" | "deny";

export interface AgentInput {
  name: string; role: string; harness: HarnessId; permissionMode: string; instructions: string;
  skills?: string[]; model?: string; locked?: boolean;
}
export interface HomeAgentView {
  id: string; name: string; role: string; harness: HarnessId; permissionMode: string;
  instructions: string; model?: string; locked: boolean;
}
export interface HomeSquadView { id: string; name: string; leader: string; members: string[]; description: string }
export interface SkillView { id: string; name: string; title: string; summary: string; origin: string; relativePath: string }
export interface HomeProjectView { id: string; name: string; path: string; mode: "solo" | "squad"; leader: string }
export interface HomeSnapshotView {
  homeRepoPath: string;
  headCommit: string | null;
  rules: KnowledgeDoc[];
  notesByProject: Record<string, KnowledgeDoc[]>;
  skills: SkillView[];
  agents: HomeAgentView[];
  squads: HomeSquadView[];
  projects: HomeProjectView[];
}
export interface SavedSquadInput {
  id?: string; name: string; leader: string; members: string[]; description?: string; body?: string;
}
export interface MissionTaskView {
  id: string; agentId: string; role: string; objective: string; state: string;
  runVerify: boolean; error: string | null; outcome: WorkerOutcomeV2 | null;
}
export interface MissionMessageView { role: string; content: string; createdAt: string }
export interface MissionDetailView {
  mission: MissionV2Record; brief: MissionBriefV2 | null; tasks: MissionTaskView[]; messages: MissionMessageView[];
}
export interface PermissionRequestView {
  id: string; missionId: string; runId: string; agentId: string; kind: string; action: string;
  reason: string; state: "pending" | "allowed" | "denied" | "expired";
  decisionNote: string | null; createdAt: string; decidedAt: string | null;
}
export interface MissionEventHandlers {
  onEvent: (event: MissionEvent) => void;
  onError?: (error: unknown) => void;
}

export interface KuroApiClient {
  readonly baseUrl: string;
  readonly hasControlToken: boolean;
  setControlToken(token: string | null): void;
  getHealth(): Promise<{ status: "ok"; homeRepoPath: string; homeHeadCommit: string | null }>;
  listHarnesses(): Promise<HarnessDescriptor[]>;
  getHomeSnapshot(): Promise<HomeSnapshotView>;
  saveAgent(input: AgentInput): Promise<HomeAgentView>;
  updateAgent(agentId: string, input: AgentInput): Promise<HomeAgentView>;
  deleteAgent(agentId: string): Promise<void>;
  deleteSquad(squadId: string): Promise<void>;
  saveSquadBlueprint(input: SavedSquadInput): Promise<HomeSquadView>;
  listIntakes(): Promise<IntakeSessionV2Record[]>;
  startIntake(idea: string): Promise<IntakeSessionV2Record>;
  getIntake(intakeId: string): Promise<IntakeSessionV2Record>;
  sendIntakeMessage(intakeId: string, message: string): Promise<IntakeSessionV2Record>;
  patchIntakeProposal(intakeId: string, patch: PatchLaunchProposalInput): Promise<IntakeSessionV2Record>;
  confirmIntakeLaunch(intakeId: string): Promise<{ intake: IntakeSessionV2Record; mission: MissionV2Record }>;
  listMissions(): Promise<Array<MissionV2Record & { goal: string }>>;
  getMission(missionId: string, signal?: AbortSignal): Promise<MissionDetailView>;
  sendMissionMessage(missionId: string, message: string): Promise<MissionV2Record>;
  acceptMission(missionId: string, strategy: AcceptStrategy, note?: string): Promise<MissionV2Record>;
  cancelMission(missionId: string, reason?: string): Promise<MissionV2Record>;
  subscribeMissionEvents(missionId: string, handlers: MissionEventHandlers): () => void;
  listPendingPermissions(missionId?: string): Promise<PermissionRequestView[]>;
  decidePermission(requestId: string, decision: PermissionDecision, note?: string): Promise<PermissionRequestView>;
  listOnboardingSources(source: HistorySource, consent: boolean): Promise<HistorySourceCatalog>;
  scanOnboarding(input: HistoryScanInput): Promise<HistoryScanResult>;
  importOnboarding(input: HistoryImportInput): Promise<HistoryImportResult>;
}

export interface CreateKuroApiClientOptions {
  baseUrl?: string;
  controlToken?: string | (() => string | null);
  fetchImpl?: typeof fetch;
}

interface ErrorEnvelope { error?: { code?: string; message?: string } }

export function createKuroApiClient(options: CreateKuroApiClientOptions = {}): KuroApiClient {
  const baseUrl = (options.baseUrl ?? resolveDaemonBaseUrl()).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  let token: string | null = typeof options.controlToken === "string" ? options.controlToken.trim() || null : null;
  const readToken = (): string | null =>
    typeof options.controlToken === "function" ? options.controlToken()?.trim() || null : token;

  async function request<T>(path: string, init: RequestInit & { control?: boolean } = {}): Promise<T> {
    const { control, ...rest } = init;
    const headers: Record<string, string> = {
      ...(rest.body === undefined ? {} : { "content-type": "application/json" }),
      ...(rest.headers as Record<string, string> | undefined),
    };
    const humanToken = control === true ? readToken() : null;
    if (humanToken !== null) headers.authorization = `Bearer ${humanToken}`;
    const response = await fetchImpl(`${baseUrl}${path}`, { ...rest, headers });
    const text = await response.text();
    let body: unknown = null;
    if (text.trim().length > 0) {
      try { body = JSON.parse(text); } catch { body = null; }
    }
    if (!response.ok) {
      const envelope = body as ErrorEnvelope | null;
      throw new KuroApiError(response.status, envelope?.error?.code ?? "request_failed",
        envelope?.error?.message ?? `Request failed with ${response.status}`);
    }
    return body as T;
  }

  const send = <T,>(path: string, method: string, payload?: unknown, control = false): Promise<T> =>
    request<T>(path, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), ...(control ? { control: true } : {}) });
  const mission = (id: string) => `/api/v2/missions/${encodeURIComponent(id)}`;
  const intake = (id: string) => `/api/v2/intakes/${encodeURIComponent(id)}`;

  return {
    baseUrl,
    get hasControlToken() { return readToken() !== null; },
    setControlToken(next) { token = next !== null && next.trim().length > 0 ? next.trim() : null; },
    getHealth: () => request("/health"),
    async listHarnesses() { return (await request<{ harnesses: HarnessDescriptor[] }>("/api/harnesses")).harnesses; },
    getHomeSnapshot: () => request<HomeSnapshotView>("/api/home"),
    async saveAgent(input) { return (await send<{ agent: HomeAgentView }>("/api/agents", "POST", input)).agent; },
    async updateAgent(agentId, input) {
      return (await send<{ agent: HomeAgentView }>(`/api/agents/${encodeURIComponent(agentId)}`, "PUT", input)).agent;
    },
    async deleteAgent(agentId) { await send(`/api/agents/${encodeURIComponent(agentId)}`, "DELETE"); },
    async deleteSquad(squadId) { await send(`/api/squads/${encodeURIComponent(squadId)}`, "DELETE"); },
    async saveSquadBlueprint(input) {
      const { body, ...squad } = input;
      return (await send<{ squad: HomeSquadView }>("/api/v2/squads/save", "POST", { squad, ...(body === undefined ? {} : { body }) })).squad;
    },
    async listIntakes() { return (await request<{ intakes: IntakeSessionV2Record[] }>("/api/v2/intakes")).intakes; },
    async startIntake(idea) { return (await send<{ intake: IntakeSessionV2Record }>("/api/v2/intakes", "POST", { idea })).intake; },
    async getIntake(intakeId) { return (await request<{ intake: IntakeSessionV2Record }>(intake(intakeId))).intake; },
    async sendIntakeMessage(intakeId, message) {
      return (await send<{ intake: IntakeSessionV2Record }>(`${intake(intakeId)}/messages`, "POST", { message })).intake;
    },
    async patchIntakeProposal(intakeId, patch) {
      return (await send<{ intake: IntakeSessionV2Record }>(`${intake(intakeId)}/proposal`, "PATCH", patch)).intake;
    },
    confirmIntakeLaunch: (intakeId) => send(`${intake(intakeId)}/confirm`, "POST", {}),
    async listMissions() { return (await request<{ missions: Array<MissionV2Record & { goal: string }> }>("/api/v2/missions")).missions; },
    getMission: (missionId, signal) => request<MissionDetailView>(mission(missionId), signal === undefined ? {} : { signal }),
    async sendMissionMessage(missionId, message) {
      return (await send<{ mission: MissionV2Record }>(`${mission(missionId)}/messages`, "POST", { message })).mission;
    },
    async acceptMission(missionId, strategy, note) {
      return (await send<{ mission: MissionV2Record }>(`${mission(missionId)}/accept`, "POST",
        { strategy, ...(note === undefined ? {} : { note }) }, true)).mission;
    },
    async cancelMission(missionId, reason) {
      return (await send<{ mission: MissionV2Record }>(`${mission(missionId)}/cancel`, "POST",
        reason === undefined ? {} : { reason })).mission;
    },
    subscribeMissionEvents(missionId, handlers) {
      const controller = new AbortController();
      void (async () => {
        try {
          const response = await fetchImpl(`${baseUrl}${mission(missionId)}/events`, {
            headers: { accept: "text/event-stream" }, signal: controller.signal,
          });
          if (!response.ok || response.body === null) {
            throw new KuroApiError(response.status, "stream_failed", `Mission stream failed with ${response.status}`);
          }
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          const parser = createParser({
            onEvent: (message) => {
              if (message.event !== "mission-event") return;
              try { handlers.onEvent(JSON.parse(message.data) as MissionEvent); } catch { /* a torn frame is skipped */ }
            },
          });
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            parser.feed(decoder.decode(value, { stream: true }));
          }
        } catch (error) {
          if (!controller.signal.aborted) handlers.onError?.(error);
        }
      })();
      return () => controller.abort();
    },
    async listPendingPermissions(missionId) {
      const query = missionId === undefined ? "" : `?missionId=${encodeURIComponent(missionId)}`;
      return (await request<{ pending: PermissionRequestView[] }>(`/api/v2/permissions${query}`)).pending;
    },
    async decidePermission(requestId, decision, note) {
      return (await send<{ request: PermissionRequestView }>(
        `/api/v2/permissions/${encodeURIComponent(requestId)}/decide`, "POST",
        { decision, ...(note === undefined ? {} : { note }) })).request;
    },
    async listOnboardingSources(source, consent) {
      const query = `?source=${encodeURIComponent(source)}&consent=${consent ? "true" : "false"}`;
      return (await request<{ catalog: HistorySourceCatalog }>(`/api/onboarding/sources${query}`, { control: true })).catalog;
    },
    async scanOnboarding(input) {
      return (await send<{ scan: HistoryScanResult }>("/api/onboarding/scan", "POST", input, true)).scan;
    },
    importOnboarding: (input) => send<HistoryImportResult>("/api/onboarding/import", "POST", input, true),
  };
}
