import { randomUUID } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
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
  /** Worker Runs whose gate was released: they may never authorize anything. */
  private readonly releasedWorkerRuns = new Set<string>();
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
    // A released gate belongs to a Worker Run that already ended: a late
    // `authorize()` may never insert another pending row (or hang an MCP call).
    let released = false;
    const authorize = (
      request: HarnessPermissionRequest,
    ): Promise<HarnessPermissionOutcome> => {
      if (released) {
        return Promise.resolve({
          decision: "deny",
          requestId: null,
          note: "The Worker Run has already finished; no action can be authorized",
          autoApproved: false,
        });
      }
      return this.request(scope, request);
    };
    const baseUrl = this.promptBaseUrl?.() ?? null;
    const token =
      baseUrl === null ? null : `${randomUUID()}${randomUUID()}`;
    if (token !== null) this.promptTokens.set(token, authorize);
    const promptServer: HarnessMcpServer | null =
      baseUrl === null || token === null
        ? null
        : {
            name: PERMISSION_PROMPT_MCP_SERVER_NAME,
            url: `${baseUrl.replace(/\/$/, "")}/mcp/permission-prompts/${token}`,
            headers: { Authorization: `Bearer ${token}` },
          };
    return {
      authorize,
      ...(promptServer !== null
        ? {
            promptServer,
            promptToolName: PERMISSION_PROMPT_TOOL_NAME,
          }
        : {}),
      release: () => {
        released = true;
        this.releasedWorkerRuns.add(scope.workerRunId);
        if (token !== null) this.promptTokens.delete(token);
        // A terminal Worker Run can never leave a pending request (or a hanging
        // MCP tool call) behind: every request it still owns expires here.
        this.expirePendingFor(
          scope.workerRunId,
          "The Worker Run finished before the user answered",
          "gate_released",
        );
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
    // A finished or cancelled Worker Run authorizes NOTHING — not even a routine
    // action. These guards therefore run BEFORE classification: a late
    // `pnpm test` from an already-cancelled attempt is denied instead of being
    // auto-approved after the run is gone.
    if (this.releasedWorkerRuns.has(scope.workerRunId)) {
      return {
        decision: "deny",
        requestId: null,
        note: "The Worker Run has already finished; no action can be authorized",
        autoApproved: false,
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
   * Expires every pending request one Worker Run still owns and releases the
   * caller waiting inside the gate. Used when the run is over: nothing may stay
   * pending (or hang an MCP permission prompt) after its process exited.
   */
  private expirePendingFor(
    workerRunId: string,
    note: string,
    reason: string,
  ): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.scope.workerRunId !== workerRunId) continue;
      const settled = this.settle(entry.record, "expired", note, reason);
      entry.scope.signal?.removeEventListener("abort", entry.onAbort);
      entry.resolve({
        decision: "deny",
        requestId: settled.id,
        note: settled.decisionNote,
        autoApproved: false,
      });
    }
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
    // The request row, the event that describes its decision, and (for a
    // denial) its Friction record commit together; a concurrent settle must
    // never rewrite an already terminal row.
    const { settled, event, frictionEvent } = this.store.withTransaction(() => {
      const latest = this.store.getPermissionRequest(record.missionId, record.id);
      const transitioning = latest === null || latest.state === "pending";
      const settled =
        latest && latest.state !== "pending"
          ? latest
          : this.store.decidePermissionRequest(
              record.missionId,
              record.id,
              state,
              note,
            );
      const event = transitioning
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
      // A denial is durable evidence, persisted atomically with the decision: a
      // crash right after `decide(..., "deny")` and BEFORE the Worker Run's own
      // terminal transaction still leaves the denial recorded.
      let frictionEvent: ReturnType<RuntimeStore["appendEvent"]> | null = null;
      if (transitioning && settled.state === "denied") {
        const friction = this.store.addFriction({
          id: this.idFactory(),
          missionId: settled.missionId,
          workerRunId: settled.workerRunId,
          kind: "permission_denied",
          message: `Permission denied for ${settled.kind} ${settled.action} (permission request ${settled.id})${
            settled.decisionNote ? `: ${settled.decisionNote}` : ""
          }`,
        });
        frictionEvent = this.store.appendEvent({
          missionId: settled.missionId,
          type: "friction.recorded",
          payload: {
            frictionId: friction.id,
            workerRunId: friction.workerRunId,
            kind: friction.kind,
            message: friction.message,
            permissionRequestId: settled.id,
          },
        });
      }
      return { settled, event, frictionEvent };
    });
    if (event) this.bus.publish(event);
    if (frictionEvent) this.bus.publish(frictionEvent);
    return settled;
  }
}

/** Symlink hops allowed while resolving one path before it counts as a loop. */
const MAX_SYMLINK_HOPS = 40;

/** The path segments of `absolute`, without its root. */
function pathSegments(absolute: string): string[] {
  return absolute
    .slice(path.parse(absolute).root.length)
    .split(path.sep)
    .filter((segment) => segment.length > 0);
}

/**
 * Resolves `absolute` component by component, following EVERY symlink it meets —
 * dangling intermediate/ancestor links, multi-hop chains, and relative targets —
 * without requiring the target to exist. Remaining segments are appended
 * lexically once a component is missing (nothing below a missing component can
 * exist yet). `null` means the walk could not be proven safe: a symlink loop
 * (`maxHops` exhausted) or an unreadable component.
 */
function resolveCanonicalPath(
  absolute: string,
  maxHops = MAX_SYMLINK_HOPS,
): string | null {
  const target = path.resolve(absolute);
  const resolved: string[] = [path.parse(target).root];
  const queue = pathSegments(target);
  let hops = maxHops;
  while (queue.length > 0) {
    const segment = queue.shift() as string;
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (resolved.length > 1) resolved.pop();
      continue;
    }
    const candidate = path.join(...resolved, segment);
    let stats;
    try {
      stats = lstatSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") return null;
      // Nothing below a non-existent component can exist yet: append the rest
      // lexically, still normalizing `.` and `..`.
      resolved.push(segment);
      for (const rest of queue) {
        if (rest.length === 0 || rest === ".") continue;
        if (rest === "..") {
          if (resolved.length > 1) resolved.pop();
          continue;
        }
        resolved.push(rest);
      }
      return path.join(...resolved);
    }
    if (!stats.isSymbolicLink()) {
      resolved.push(segment);
      continue;
    }
    if (hops <= 0) {
      // A symlink loop (or an unresolvable chain) is never treated as safe.
      return null;
    }
    hops -= 1;
    let link: string;
    try {
      link = readlinkSync(candidate);
    } catch {
      return null;
    }
    if (path.isAbsolute(link)) {
      // An absolute target restarts the walk at its own root.
      resolved.length = 1;
      resolved[0] = path.parse(link).root;
      queue.unshift(...pathSegments(link));
      continue;
    }
    // A relative target is resolved from the link's own directory, which is
    // exactly where `resolved` currently stands.
    queue.unshift(
      ...link.split(path.sep).filter((segment) => segment.length > 0),
    );
  }
  return path.join(...resolved);
}

/**
 * True when `target` (already canonical) is outside `root`.
 */
function isOutsideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    (relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative))
  );
}

/**
 * True when `candidate` resolves (through symlinks) outside the real worktree.
 * Relative candidates resolve against the worktree itself. A path the walker
 * cannot prove (a symlink loop, an unreadable component) is treated as outside:
 * the Daemon must never auto-approve what it cannot verify.
 */
function resolvesOutsideWorktree(
  candidate: string,
  worktreePath: string,
): boolean {
  const root = resolveCanonicalPath(worktreePath);
  if (root === null) return false;
  const absolute = path.isAbsolute(candidate)
    ? path.resolve(candidate)
    : path.resolve(worktreePath, candidate);
  const target = resolveCanonicalPath(absolute);
  if (target === null) return true;
  return isOutsideRoot(root, target);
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
