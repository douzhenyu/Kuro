import type {
  AcceptThreadInput,
  CheckpointRecord,
  CreateProjectInput,
  CreateThreadInput,
  HarnessDescriptor,
  PermissionDecisionInput,
  PermissionRequestView,
  ProjectRecord,
  SendMessageInput,
  SubtaskRecord,
  ThreadDetail,
  ThreadRecord,
  UpdateProjectInput,
  UpdateThreadConfigInput,
  WorkspaceBranchInfo,
  WorkspaceDiff,
  WorkspaceFileContent,
  WorkspaceFileTree,
} from "@kuro/core";

/**
 * The one bridge between the Workbench and the local Daemon
 * (`control-plane.md` §6.1).
 *
 * Every path, method, and response envelope mirrors
 * `apps/daemon/src/transport/http/*` verbatim: `/api/projects`,
 * `/api/projects/:id/branches`, `/api/threads`,
 * `/api/threads/:id/{files,file,diff,revert-file,messages,interrupt,accept,config}`,
 * `/api/threads/:id/subtasks/:subtaskId/cancel`,
 * `/api/threads/:id/checkpoints/:checkpointId/restore`, `/api/permissions`, and
 * `/health`. The human control token lives in this closure only — never in
 * storage, a URL, or a log — and EVERY request carries it whenever the client is
 * unlocked, because the Daemon authenticates the whole `/api/*` surface.
 */

export const DEFAULT_DAEMON_URL = "http://127.0.0.1:4317";

/** The Daemon's `/health` answer. */
export interface DaemonHealth {
  status: "ok";
  stateDbPath: string;
  latestSeq: number;
}

/** The one error envelope every HTTP route answers with. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues?: { path: string; message: string }[];

  constructor(
    status: number,
    code: string,
    message: string,
    issues?: { path: string; message: string }[],
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (issues !== undefined) this.issues = issues;
  }
}

function viteEnv(): Record<string, unknown> {
  const meta = import.meta as unknown as { env?: Record<string, unknown> };
  return meta.env ?? {};
}

/**
 * Where the Workbench talks to the Daemon.
 *
 * In a browser dev session this is the empty string, so requests go through the
 * Vite pass-through proxy on the page's own origin. A production renderer (and
 * a packaged Electron window) talks to the loopback Daemon directly.
 */
export function resolveDaemonBaseUrl(): string {
  const env = viteEnv();
  const configured =
    typeof env["VITE_KURO_DAEMON_URL"] === "string"
      ? (env["VITE_KURO_DAEMON_URL"] as string).trim()
      : "";
  if (configured.length > 0) return configured.replace(/\/+$/, "");
  return env["DEV"] === true ? "" : DEFAULT_DAEMON_URL;
}

export interface KuroApiClient {
  readonly baseUrl: string;
  readonly hasControlToken: boolean;
  getControlToken(): string | null;
  setControlToken(token: string | null): void;

  health(): Promise<DaemonHealth>;
  listHarnesses(): Promise<HarnessDescriptor[]>;

  listProjects(): Promise<ProjectRecord[]>;
  createProject(input: CreateProjectInput): Promise<ProjectRecord>;
  updateProject(projectId: string, input: UpdateProjectInput): Promise<ProjectRecord>;
  deleteProject(projectId: string): Promise<void>;

  listThreads(projectId?: string): Promise<ThreadRecord[]>;
  createThread(input: CreateThreadInput): Promise<ThreadRecord>;
  getThreadDetail(threadId: string): Promise<ThreadDetail>;
  updateThreadConfig(
    threadId: string,
    input: UpdateThreadConfigInput,
  ): Promise<ThreadRecord>;
  deleteThread(threadId: string): Promise<void>;
  sendMessage(threadId: string, input: SendMessageInput): Promise<ThreadRecord>;
  interruptThread(threadId: string): Promise<ThreadRecord>;
  /** Cancels ONE `delegate` sub-task; the rest of its batch keeps running. */
  cancelSubtask(threadId: string, subtaskId: string): Promise<SubtaskRecord>;
  acceptThread(threadId: string, input: AcceptThreadInput): Promise<ThreadRecord>;

  listThreadFiles(threadId: string): Promise<WorkspaceFileTree>;
  readThreadFile(threadId: string, filePath: string): Promise<WorkspaceFileContent>;
  listProjectBranches(projectId: string): Promise<WorkspaceBranchInfo>;

  getThreadDiff(threadId: string): Promise<WorkspaceDiff>;
  revertThreadFile(threadId: string, filePath: string): Promise<WorkspaceDiff>;
  restoreCheckpoint(
    threadId: string,
    checkpointId: string,
  ): Promise<{ checkpoint: CheckpointRecord; diff: WorkspaceDiff }>;

  listPermissions(
    threadId?: string,
  ): Promise<{ requests: PermissionRequestView[]; pending: PermissionRequestView[] }>;
  decidePermission(
    requestId: string,
    input: PermissionDecisionInput,
  ): Promise<PermissionRequestView>;
}

export interface CreateKuroApiClientOptions {
  baseUrl?: string;
  controlToken?: string | null;
  fetchImpl?: typeof fetch;
}

interface ErrorEnvelope {
  error?: {
    code?: string;
    message?: string;
    issues?: { path: string; message: string }[];
  };
}

const encode = encodeURIComponent;
const threadPath = (threadId: string): string =>
  `/api/threads/${encode(threadId)}`;

export function createKuroApiClient(
  options: CreateKuroApiClientOptions = {},
): KuroApiClient {
  const baseUrl = (options.baseUrl ?? resolveDaemonBaseUrl()).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  let token: string | null =
    typeof options.controlToken === "string" && options.controlToken.trim().length > 0
      ? options.controlToken.trim()
      : null;

  const request = async <T>(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    if (token !== null) headers["authorization"] = `Bearer ${token}`;
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });

    const text = await response.text();
    let body: unknown = null;
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (!response.ok) {
      const envelope = body as ErrorEnvelope | null;
      throw new ApiError(
        response.status,
        envelope?.error?.code ?? "request_failed",
        envelope?.error?.message ?? `Request failed with ${response.status}`,
        envelope?.error?.issues,
      );
    }
    return body as T;
  };

  return {
    baseUrl,
    get hasControlToken() {
      return token !== null;
    },
    getControlToken() {
      return token;
    },
    setControlToken(next) {
      token = next !== null && next.trim().length > 0 ? next.trim() : null;
    },

    health: () => request<DaemonHealth>("/health"),
    async listHarnesses() {
      const body = await request<{ harnesses: HarnessDescriptor[] }>("/api/harnesses");
      return body.harnesses;
    },

    async listProjects() {
      const body = await request<{ projects: ProjectRecord[] }>("/api/projects");
      return body.projects;
    },
    async createProject(input) {
      const body = await request<{ project: ProjectRecord }>("/api/projects", {
        method: "POST",
        body: input,
      });
      return body.project;
    },
    async updateProject(projectId, input) {
      const body = await request<{ project: ProjectRecord }>(
        `/api/projects/${encode(projectId)}`,
        { method: "PATCH", body: input },
      );
      return body.project;
    },
    async deleteProject(projectId) {
      await request<null>(`/api/projects/${encode(projectId)}`, { method: "DELETE" });
    },
    listProjectBranches: (projectId) =>
      request<WorkspaceBranchInfo>(`/api/projects/${encode(projectId)}/branches`),

    async listThreads(projectId) {
      const query = projectId === undefined ? "" : `?projectId=${encode(projectId)}`;
      const body = await request<{ threads: ThreadRecord[] }>(`/api/threads${query}`);
      return body.threads;
    },
    async createThread(input) {
      const body = await request<{ thread: ThreadRecord }>("/api/threads", {
        method: "POST",
        body: input,
      });
      return body.thread;
    },
    getThreadDetail: (threadId) => request<ThreadDetail>(threadPath(threadId)),
    async updateThreadConfig(threadId, input) {
      const body = await request<{ thread: ThreadRecord }>(
        `${threadPath(threadId)}/config`,
        { method: "PATCH", body: input },
      );
      return body.thread;
    },
    async deleteThread(threadId) {
      await request<null>(threadPath(threadId), { method: "DELETE" });
    },
    async sendMessage(threadId, input) {
      const body = await request<{ thread: ThreadRecord }>(
        `${threadPath(threadId)}/messages`,
        { method: "POST", body: input },
      );
      return body.thread;
    },
    async interruptThread(threadId) {
      const body = await request<{ thread: ThreadRecord }>(
        `${threadPath(threadId)}/interrupt`,
        { method: "POST" },
      );
      return body.thread;
    },
    async cancelSubtask(threadId, subtaskId) {
      const body = await request<{ subtask: SubtaskRecord }>(
        `${threadPath(threadId)}/subtasks/${encode(subtaskId)}/cancel`,
        { method: "POST" },
      );
      return body.subtask;
    },
    async acceptThread(threadId, input) {
      const body = await request<{ thread: ThreadRecord }>(
        `${threadPath(threadId)}/accept`,
        { method: "POST", body: input },
      );
      return body.thread;
    },

    async listThreadFiles(threadId) {
      const body = await request<{ tree: WorkspaceFileTree }>(
        `${threadPath(threadId)}/files`,
      );
      return body.tree;
    },
    async readThreadFile(threadId, filePath) {
      const body = await request<{ file: WorkspaceFileContent }>(
        `${threadPath(threadId)}/file?path=${encode(filePath)}`,
      );
      return body.file;
    },

    async getThreadDiff(threadId) {
      const body = await request<{ diff: WorkspaceDiff }>(
        `${threadPath(threadId)}/diff`,
      );
      return body.diff;
    },
    async revertThreadFile(threadId, filePath) {
      const body = await request<{ diff: WorkspaceDiff }>(
        `${threadPath(threadId)}/revert-file`,
        { method: "POST", body: { path: filePath } },
      );
      return body.diff;
    },
    restoreCheckpoint: (threadId, checkpointId) =>
      request<{ checkpoint: CheckpointRecord; diff: WorkspaceDiff }>(
        `${threadPath(threadId)}/checkpoints/${encode(checkpointId)}/restore`,
        { method: "POST" },
      ),

    async listPermissions(threadId) {
      const query = threadId === undefined ? "" : `?threadId=${encode(threadId)}`;
      const body = await request<{ requests: PermissionRequestView[] }>(
        `/api/permissions${query}`,
      );
      return {
        requests: body.requests,
        pending: body.requests.filter((entry) => entry.state === "pending"),
      };
    },
    async decidePermission(requestId, input) {
      const body = await request<{ request: PermissionRequestView }>(
        `/api/permissions/${encode(requestId)}/decide`,
        { method: "POST", body: input },
      );
      return body.request;
    },
  };
}
