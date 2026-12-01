import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import {
  PERMISSION_PROMPT_MCP_SERVER_NAME,
  PERMISSION_PROMPT_TOOL_NAME,
  classifyHarnessAction,
  harnessActionPathCandidates,
  type AgentPermissionMode,
  type HarnessMcpServer,
  type HarnessPermissionGate,
  type HarnessPermissionOutcome,
  type HarnessPermissionRequest,
  type PermissionRequestRecord,
} from "@kuro/core";
import type { MissionEventBus } from "../eventBus.ts";
import type { RuntimeStore } from "../store.ts";

export class PermissionRequestNotFoundError extends Error {
  readonly requestId: string;

  constructor(requestId: string) {
    super(`Permission request not found: ${requestId}`);
    this.name = "PermissionRequestNotFoundError";
    this.requestId = requestId;
  }
}

export class PermissionRequestAlreadyDecidedError extends Error {
  readonly requestId: string;
  readonly state: PermissionRequestRecord["state"];

  constructor(requestId: string, state: PermissionRequestRecord["state"]) {
    super(`Permission request ${requestId} is already ${state}`);
    this.name = "PermissionRequestAlreadyDecidedError";
    this.requestId = requestId;
    this.state = state;
  }
}

export interface PermissionScope {
  missionId: string;
  workerRunId: string;
  taskId: string;
  agentId: string;
  permissionMode: AgentPermissionMode;
  /** The isolated checkout the Worker Run is executing in. */
  worktreePath: string;
  /** Settles as `expired` when the run is cancelled or the Daemon stops. */
  signal?: AbortSignal;
  /**
   * Called when the user explicitly DENIES a request. The Daemon uses it to
   * abort the Worker Run authoritatively, even when an adapter ignores the
   * decision and keeps running.
   */
  onDenied?: (record: PermissionRequestRecord) => void;
}

export interface PermissionGateServiceOptions {
  store: RuntimeStore;
  bus: MissionEventBus;
  idFactory?: () => string;
  /** The listening Daemon URL, so a scoped permission-prompt MCP route exists. */
  promptBaseUrl?: () => string | null;
}

interface PendingRequest {
  record: PermissionRequestRecord;
  resolve: (outcome: HarnessPermissionOutcome) => void;
  scope: PermissionScope;
  onAbort: () => void;
}

/**
 * The authoritative authorization gate (ADR-0007). Routine actions inside the
 * isolated worktree are approved without bothering the user; everything else is
 * persisted, emitted over SSE as `permission.requested`, and left pending until
 * an HTTP decision resolves it — completely independent of plan approval.
 */
export class PermissionGateService {
  private readonly store: RuntimeStore;
  private readonly bus: MissionEventBus;
  private readonly idFactory: () => string;
  private readonly promptBaseUrl: (() => string | null) | null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly promptTokens = new Map<
    string,
    (request: HarnessPermissionRequest) => Promise<HarnessPermissionOutcome>
  >();

  constructor(options: PermissionGateServiceOptions) {
    this.store = options.store;
    this.bus = options.bus;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.promptBaseUrl = options.promptBaseUrl ?? null;
  }

  /**
   * The gate handed to one Harness adapter for one Worker Run. When the Daemon
   * is listening, it also mints a scoped, bearer-authenticated MCP endpoint an
   * interactive CLI can call mid-turn (`--permission-prompt-tool`).
   */
  gateFor(scope: PermissionScope): HarnessPermissionGate {
    const authorize = (
      request: HarnessPermissionRequest,
    ): Promise<HarnessPermissionOutcome> => this.request(scope, request);
    const baseUrl = this.promptBaseUrl?.() ?? null;
    if (baseUrl === null) return { authorize };
    const token = `${randomUUID()}${randomUUID()}`;
    this.promptTokens.set(token, authorize);
    const promptServer: HarnessMcpServer = {
      name: PERMISSION_PROMPT_MCP_SERVER_NAME,
      url: `${baseUrl.replace(/\/$/, "")}/mcp/permission-prompts/${token}`,
      headers: { Authorization: `Bearer ${token}` },
    };
    return {
      authorize,
      promptServer,
      promptToolName: PERMISSION_PROMPT_TOOL_NAME,
      release: () => {
        this.promptTokens.delete(token);
      },
    };
  }

  /**
   * Handles one scoped permission-prompt MCP request. The token is minted per
   * Worker Run and released when that run exits; an unknown or expired token is
   * refused before any tool can run.
   */
  async handlePromptRequest(token: string, request: Request): Promise<Response> {
    const authorize = this.promptTokens.get(token);
    if (!authorize) {
      return Response.json(
        { error: "unknown or expired permission-prompt token" },
        { status: 403 },
      );
    }
    const authorization = request.headers.get("authorization");
    if (authorization !== `Bearer ${token}`) {
      return Response.json(
        { error: "permission-prompt token mismatch" },
        { status: 403 },
      );
    }
    const server = new McpServer({
      name: PERMISSION_PROMPT_MCP_SERVER_NAME,
      version: "0.1.0",
    });
    server.registerTool(
      PERMISSION_PROMPT_TOOL_NAME,
      {
        title: "Request permission",
        description:
          "Asks the Daemon to authorize one action. Returns allow with the unchanged input, or deny with the user's message.",
        inputSchema: {
          tool_name: z.string(),
          input: z.record(z.string(), z.unknown()).default({}),
        },
      },
      async (args) => {
        const raw = args as Record<string, unknown>;
        const toolName =
          typeof raw.tool_name === "string" ? raw.tool_name : "tool";
        const input =
          typeof raw.input === "object" && raw.input !== null
            ? (raw.input as Record<string, unknown>)
            : {};
        const outcome = await authorize(promptRequestFor(toolName, input));
        const body =
          outcome.decision === "allow"
            ? { behavior: "allow", updatedInput: input }
            : {
                behavior: "deny",
                message:
                  outcome.note ?? "The user denied this action in Kuro",
              };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(body) }],
        };
      },
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close().catch(() => {
        // The transport may already be closed by the response stream.
      });
    }
  }

  async request(
    scope: PermissionScope,
    request: HarnessPermissionRequest,
  ): Promise<HarnessPermissionOutcome> {
    let classification = classifyHarnessAction({
      permissionMode: scope.permissionMode,
      worktreePath: scope.worktreePath,
      kind: request.kind,
      action: request.action,
      operation: request.operation,
    });
    // The lexical classifier cannot see symlinks. A path that resolves outside
    // the real worktree is ALWAYS explicit, even when its spelling stays inside.
    if (classification.risk === "routine") {
      const escaping = this.symlinkEscapingCandidate(scope, request);
      if (escaping !== null) {
        classification = {
          risk: "explicit",
          reason: `${escaping} resolves outside the isolated worktree`,
        };
      }
    }
    if (classification.risk === "routine") {
      return {
        decision: "allow",
        requestId: null,
        note: classification.reason,
        autoApproved: true,
      };
    }
    if (scope.signal?.aborted) {
      return {
        decision: "deny",
        requestId: null,
        note: "The Worker Run was cancelled before authorization",
        autoApproved: false,
      };
    }

    const { record, event } = this.store.withTransaction(() => {
      const record = this.store.createPermissionRequest({
        id: this.idFactory(),
        missionId: scope.missionId,
        workerRunId: scope.workerRunId,
        taskId: scope.taskId,
        agentId: scope.agentId,
        permissionMode: scope.permissionMode,
        kind: request.kind,
        action: request.action,
        reason: request.reason,
      });
      return {
        record,
        event: this.store.appendEvent({
          missionId: record.missionId,
          type: "permission.requested",
          payload: {
            requestId: record.id,
            workerRunId: record.workerRunId,
            taskId: record.taskId,
            agentId: record.agentId,
            kind: record.kind,
            action: record.action,
            reason: record.reason,
            classification: classification.reason,
          },
        }),
      };
    });
    this.bus.publish(event);

    return new Promise<HarnessPermissionOutcome>((resolve) => {
      const onAbort = (): void => {
        const settled = this.settle(
          record,
          "expired",
          "The Worker Run was cancelled before the user answered",
          scope.signal?.reason instanceof Error
            ? scope.signal.reason.message
            : "cancelled",
        );
        resolve({
          decision: "deny",
          requestId: settled.id,
          note: settled.decisionNote,
          autoApproved: false,
        });
      };
      const entry: PendingRequest = { record, resolve, scope, onAbort };
      this.pending.set(record.id, entry);
      scope.signal?.addEventListener("abort", onAbort, { once: true });
      // The signal may have aborted between the guard above and registration.
      if (scope.signal?.aborted) onAbort();
    });
  }

  list(missionId: string, workerRunId?: string): PermissionRequestRecord[] {
    return this.store.listPermissionRequests(missionId, workerRunId);
  }

  pendingFor(missionId: string): PermissionRequestRecord[] {
    return this.store.listPendingPermissionRequests(missionId);
  }

  /**
   * Records the user's decision and wakes exactly the run waiting on it. A
   * request that survived a restart has no waiter and is refused as expired
   * instead of pretending the answer reached a Harness.
   */
  decide(
    missionId: string,
    requestId: string,
    decision: "allow" | "deny",
    note: string | null = null,
  ): PermissionRequestRecord {
    const current = this.store.getPermissionRequest(missionId, requestId);
    if (!current) throw new PermissionRequestNotFoundError(requestId);
    if (current.state !== "pending") {
      throw new PermissionRequestAlreadyDecidedError(requestId, current.state);
    }
    const entry = this.pending.get(requestId);
    if (!entry) {
      const expired = this.settle(
        current,
        "expired",
        "The Worker Run is no longer waiting for an answer",
        "no_waiter",
      );
      throw new PermissionRequestAlreadyDecidedError(requestId, expired.state);
    }
    const settled = this.settle(
      current,
      decision === "allow" ? "allowed" : "denied",
      note,
    );
    entry.scope.signal?.removeEventListener("abort", entry.onAbort);
    entry.resolve({
      decision,
      requestId: settled.id,
      note: settled.decisionNote,
      autoApproved: false,
    });
    // The Daemon enforces a denial itself: an adapter that ignores the decision
    // and keeps running must still be stopped authoritatively.
    if (decision === "deny") entry.scope.onDenied?.(settled);
    return settled;
  }

  /** Settles every still-pending request and releases every waiting run. */
  abortAll(reason = "Daemon stopped before the user answered"): void {
    for (const entry of [...this.pending.values()]) {
      const settled = this.settle(entry.record, "expired", reason);
      entry.scope.signal?.removeEventListener("abort", entry.onAbort);
      entry.resolve({
        decision: "deny",
        requestId: settled.id,
        note: settled.decisionNote,
        autoApproved: false,
      });
    }
    this.promptTokens.clear();
  }

  /**
   * The first path-like argument of a request that resolves outside the real
   * worktree. Only the nearest existing ancestor is resolved, so a not-yet
   * created target is still judged by the directory it would land in.
   */
  private symlinkEscapingCandidate(
    scope: PermissionScope,
    request: HarnessPermissionRequest,
  ): string | null {
    for (const candidate of harnessActionPathCandidates(
      request.kind,
      request.action,
    )) {
      if (resolvesOutsideWorktree(candidate, scope.worktreePath)) {
        return candidate;
      }
    }
    return null;
  }

  private settle(
    record: PermissionRequestRecord,
    state: "allowed" | "denied" | "expired",
    note: string | null,
    reason = "settled",
  ): PermissionRequestRecord {
    const entry = this.pending.get(record.id);
    if (entry) this.pending.delete(record.id);
    // The request row and the event that describes its decision commit
    // together; a concurrent settle must never rewrite an already terminal row.
    const { settled, event } = this.store.withTransaction(() => {
      const latest = this.store.getPermissionRequest(record.missionId, record.id);
      const settled =
        latest && latest.state !== "pending"
          ? latest
          : this.store.decidePermissionRequest(
              record.missionId,
              record.id,
              state,
              note,
            );
      const event =
        latest?.state === "pending" || latest === null
          ? this.store.appendEvent({
              missionId: record.missionId,
              type: "permission.decided",
              payload: {
                requestId: settled.id,
                workerRunId: settled.workerRunId,
                taskId: settled.taskId,
                decision:
                  settled.state === "allowed"
                    ? "allow"
                    : settled.state === "denied"
                      ? "deny"
                      : "expired",
                note: settled.decisionNote,
                reason,
              },
            })
          : null;
      return { settled, event };
    });
    if (event) this.bus.publish(event);
    return settled;
  }
}

/** The real path of `target`, or of its nearest existing ancestor. */
function realpathOrNearest(target: string): string | null {
  let current = path.resolve(target);
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : path.resolve(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * True when `candidate` resolves (through symlinks) outside the real worktree.
 * Relative candidates resolve against the worktree itself.
 */
function resolvesOutsideWorktree(
  candidate: string,
  worktreePath: string,
): boolean {
  const root = realpathOrNearest(worktreePath);
  if (root === null) return false;
  const absolute = path.isAbsolute(candidate)
    ? candidate
    : path.resolve(worktreePath, candidate);
  const target = realpathOrNearest(absolute);
  if (target === null) return false;
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    (relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative))
  );
}

/** Translates one `permission_prompt` tool call into a Daemon request. */
function promptRequestFor(
  toolName: string,
  input: Record<string, unknown>,
): HarnessPermissionRequest {
  const tool = toolName.toLowerCase();
  const firstString = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = input[key];
      if (typeof value === "string" && value.trim().length > 0) return value;
    }
    return null;
  };
  const reason = `Claude Code requested ${toolName}`;
  if (tool === "bash" || tool === "shell" || tool === "command") {
    return {
      kind: "command",
      action: firstString("command", "cmd") ?? toolName,
      reason,
    };
  }
  if (tool.startsWith("web") || tool === "fetch") {
    return {
      kind: "network",
      action: firstString("url", "query") ?? toolName,
      reason,
    };
  }
  const pathValue =
    firstString("file_path", "path", "pattern", "notebook_path", "directory") ??
    toolName;
  if (tool === "read" || tool === "glob" || tool === "grep" || tool === "ls") {
    return { kind: "path", action: pathValue, reason, operation: "read" };
  }
  return { kind: "path", action: pathValue, reason, operation: "write" };
}
