import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  askHumanInputSchema,
  delegateInputSchema,
  readContextInputSchema,
  searchThreadsInputSchema,
  type AskHumanInput,
  type ControlToolName,
  type DelegateInput,
  type ReadContextInput,
  type ReadContextResult,
  type SearchThreadsInput,
  type SearchThreadsResult,
  type ThreadRecord,
  type TimelineItemRecord,
} from "@kuro/core";
import {
  ControlScopeViolationError,
  ControlSessionFencedError,
  ControlTargetNotFoundError,
  ControlToolForbiddenError,
  assertControlTool,
  isLoopbackOrigin,
  type ControlSession,
  type ControlSessionAuth,
} from "../../kernel/auth.ts";
import type { ProjectStore } from "../../workspace/projectStore.ts";
import {
  InvalidWorkspacePathError,
  WorkspaceFileNotFoundError,
  readWorkspaceFile,
} from "../../workspace/fileService.ts";
import type { ThreadStore } from "../../runtime/threadStore.ts";

/**
 * The Thread-scoped control plane (ADR-0016 §1.1.5, `control-plane.md` §6.1).
 *
 * Two projections of ONE handler set live here: the MCP endpoint a Claude-class
 * Harness calls natively, and (through `transport/http/control.ts`) the
 * `kuro-ctl` CLI a shell-only Harness calls. Neither holds authority: the
 * Daemon re-derives the Thread, Project, Turn, and tool grant from the bearer
 * token on EVERY request.
 */

/** A context document beyond this size is truncated, never streamed raw. */
export const MAX_CONTEXT_DOCUMENT_BYTES = 32 * 1024;

/** The orchestration side of the short calls; the Daemon injects it. */
export interface ControlSurface {
  delegate(session: ControlSession, input: DelegateInput): Promise<unknown>;
  askHuman(session: ControlSession, input: AskHumanInput): Promise<unknown>;
}

/** Everything the control handlers may read. */
export interface ControlSurfaceDeps {
  threads: ThreadStore;
  projects: ProjectStore;
}

/** Truncates a document to the byte cap on a UTF-8 boundary. */
export function truncateUtf8(
  target: string,
  kind: string,
  content: string,
): ReadContextResult {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length <= MAX_CONTEXT_DOCUMENT_BYTES) {
    return { target, kind, content, truncated: false };
  }
  const truncated = bytes
    .subarray(0, MAX_CONTEXT_DOCUMENT_BYTES)
    .toString("utf8")
    .replace(/\uFFFD+$/, "");
  return { target, kind, content: truncated, truncated: true };
}

/**
 * `read_context({ target })`.
 *
 * Two target shapes exist: `thread:<id>` renders this session's own Thread, and
 * a Project-relative POSIX path reads one file from the Thread's checkout. A
 * Thread is only ever readable by its own session, and a file only from inside
 * the checkout the Thread already owns.
 */
export async function executeReadContext(
  session: ControlSession,
  input: ReadContextInput,
  deps: ControlSurfaceDeps,
): Promise<ReadContextResult> {
  const target = input.target.trim();

  if (target.startsWith("thread:")) {
    const threadId = target.slice("thread:".length).trim();
    if (threadId !== session.threadId) {
      throw new ControlScopeViolationError(
        `Thread ${threadId} is not the Thread of this control session`,
      );
    }
    const thread = deps.threads.getThread(threadId);
    if (thread === null) throw new ControlTargetNotFoundError(target);
    const items = deps.threads.listItems(threadId);
    return truncateUtf8(target, "thread", renderThreadContext(thread, items));
  }

  const cwd = resolveCwd(session, deps);
  assertSafeRelativeTarget(target);
  // The SAME bounded, symlink-checked, `fstat`-verified reader the workspace
  // inspector uses. A second ad-hoc `readFile` path here would drift from that
  // policy (and could follow a link out of the checkout).
  try {
    const file = await readWorkspaceFile(cwd, target);
    return truncateUtf8(target, contextDocumentKind(target), file.content);
  } catch (error) {
    if (error instanceof WorkspaceFileNotFoundError) {
      throw new ControlTargetNotFoundError(target);
    }
    if (error instanceof InvalidWorkspacePathError) {
      throw new ControlScopeViolationError(
        `Context target ${target} escapes the Thread workspace`,
      );
    }
    throw error;
  }
}

/** `search_threads({ query, limit? })`, always isolated to this Project. */
export function executeSearchThreads(
  session: ControlSession,
  input: SearchThreadsInput,
  deps: ControlSurfaceDeps,
): SearchThreadsResult {
  return {
    hits: deps.threads.searchThreads(
      session.projectId,
      input.query,
      input.limit ?? 10,
    ),
  };
}

function resolveCwd(
  session: ControlSession,
  deps: ControlSurfaceDeps,
): string {
  const thread = deps.threads.getThread(session.threadId);
  if (thread === null) throw new ControlTargetNotFoundError(`thread:${session.threadId}`);
  if (thread.worktreePath !== null) return thread.worktreePath;
  return deps.projects.require(thread.projectId).path;
}

/**
 * Refuses any target that is not a plain Project-relative POSIX file name:
 * absolute or drive paths, `..` segments, a NUL byte, and every `.git` component
 * (which holds Git's own state, never a document an Agent should read).
 */
function assertSafeRelativeTarget(target: string): void {
  if (target.length === 0 || target.includes("\0")) {
    throw new ControlScopeViolationError("A context target must be a non-empty path");
  }
  if (target.startsWith("~") || target.startsWith("$")) {
    throw new ControlScopeViolationError(
      `Context target ${target} resolves outside the Thread workspace`,
    );
  }
  if (path.isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target)) {
    throw new ControlScopeViolationError(
      `Context target ${target} must be Project-relative`,
    );
  }
  const segments = target.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.includes("..") || segments.includes(".git")) {
    throw new ControlScopeViolationError(
      `Context target ${target} is not a readable workspace path`,
    );
  }
}

function contextDocumentKind(target: string): string {
  const extension = path.extname(target).toLowerCase();
  switch (extension) {
    case ".md":
    case ".mdx":
      return "document";
    case ".json":
      return "json";
    case ".yaml":
    case ".yml":
      return "yaml";
    default:
      return "file";
  }
}

function renderThreadContext(
  thread: ThreadRecord,
  items: readonly TimelineItemRecord[],
): string {
  const lines = [
    `# Thread: ${thread.title}`,
    `State: ${thread.state}`,
    `Harness: ${thread.harnessId}`,
    `Workspace: ${thread.workspaceMode}${thread.branch === null ? "" : ` (${thread.branch})`}`,
    "",
    "## Timeline",
  ];
  for (const item of items) {
    const payload = item.payload as unknown as Record<string, unknown>;
    const text = typeof payload["text"] === "string" ? payload["text"] : "";
    switch (item.kind) {
      case "user_message":
        lines.push(`User: ${text}`);
        break;
      case "assistant_text":
        lines.push(`Assistant: ${text}`);
        break;
      case "tool_call":
        lines.push(
          `Tool: ${String(payload["label"] ?? payload["tool"] ?? "tool")} [${String(payload["status"] ?? "done")}]`,
        );
        break;
      case "permission":
        lines.push(
          `Permission: ${String(payload["actionKind"] ?? "action")} ${String(payload["action"] ?? "")} (${String(payload["state"] ?? "pending")})`,
        );
        break;
      case "subtask":
        lines.push(
          `Subtask: ${String(payload["agentLabel"] ?? "agent")} (${String(payload["state"] ?? "queued")})`,
        );
        break;
      case "checkpoint":
        lines.push(`Checkpoint: ${String(payload["checkpointId"] ?? "")}`);
        break;
      case "system_note":
        lines.push(`Note: ${String(payload["message"] ?? "")}`);
        break;
    }
  }
  return lines.join("\n");
}

export interface ControlMcpOptions {
  auth: ControlSessionAuth;
  threads: ThreadStore;
  projects: ProjectStore;
  surface: ControlSurface;
}

/**
 * The Streamable-HTTP MCP projection of the same handlers.
 *
 * Stateless by design: every request re-authenticates and re-derives its scope
 * from the URL's Thread id plus the bearer token, and only the tools the session
 * was granted are even registered — an ungranted tool is not discoverable.
 */
export class ControlMcpServer {
  private readonly deps: ControlMcpOptions;

  constructor(deps: ControlMcpOptions) {
    this.deps = deps;
  }

  async handle(threadId: string, request: Request): Promise<Response> {
    const origin = request.headers.get("origin");
    if (origin !== null && !isLoopbackOrigin(origin)) {
      return jsonRpcError(
        403,
        -32005,
        `Control endpoint rejected non-loopback Origin: ${origin}`,
      );
    }

    const token = extractBearerToken(request.headers.get("authorization"));
    let session: ControlSession | null;
    try {
      session = this.deps.auth.authorize(token);
    } catch (error) {
      if (error instanceof ControlSessionFencedError) {
        return jsonRpcError(409, -32008, error.message);
      }
      throw error;
    }
    if (session === null) {
      return jsonRpcError(
        401,
        -32006,
        "Control endpoint requires Authorization: Bearer <session token>",
      );
    }
    if (session.threadId !== threadId) {
      return jsonRpcError(
        403,
        -32007,
        `Session token is not scoped to Thread ${threadId}`,
      );
    }

    const server = this.buildServer(session);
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

  private buildServer(session: ControlSession): McpServer {
    const server = new McpServer({ name: "kuro-control", version: "0.1.0" });
    const allows = (tool: ControlToolName): boolean =>
      session.allowedTools.includes(tool);
    const guarded = async <T>(
      tool: ControlToolName,
      run: () => Promise<T> | T,
    ): Promise<T> => {
      assertControlTool(this.deps.auth, session, tool);
      return run();
    };

    if (allows("read_context")) {
      server.registerTool(
        "read_context",
        {
          title: "Read Kuro context",
          description:
            "Reads this Thread (target `thread:<id>`) or one Project-relative file from the Thread's checkout.",
          inputSchema: readContextInputSchema.shape,
        },
        async (args) => {
          const input = readContextInputSchema.parse(args);
          return toolResult(
            await guarded("read_context", () =>
              executeReadContext(session, input, this.deps),
            ),
          );
        },
      );
    }

    if (allows("search_threads")) {
      server.registerTool(
        "search_threads",
        {
          title: "Search Threads",
          description:
            "Searches this Project's Threads by title and timeline text. Never returns another Project's Thread.",
          inputSchema: searchThreadsInputSchema.shape,
        },
        async (args) => {
          const input = searchThreadsInputSchema.parse(args);
          return toolResult(
            await guarded("search_threads", () =>
              executeSearchThreads(session, input, this.deps),
            ),
          );
        },
      );
    }

    if (allows("delegate")) {
      server.registerTool(
        "delegate",
        {
          title: "Delegate sub-tasks",
          description:
            'Dispatches 1-10 sub-tasks and returns { batchId, subtaskIds, status: "dispatched" } immediately. This Turn is fenced: the Daemon wakes a new Turn once every sub-task finished.',
          inputSchema: delegateInputSchema.shape,
        },
        async (args) => {
          const input = delegateInputSchema.parse(args);
          return toolResult(
            await guarded("delegate", () => this.deps.surface.delegate(session, input)),
          );
        },
      );
    }

    if (allows("ask_human")) {
      server.registerTool(
        "ask_human",
        {
          title: "Ask the human",
          description:
            'Asks the human one question and returns { status: "waiting_for_human" } immediately. This Turn is fenced until the human answers.',
          inputSchema: askHumanInputSchema.shape,
        },
        async (args) => {
          const input = askHumanInputSchema.parse(args);
          return toolResult(
            await guarded("ask_human", () => this.deps.surface.askHuman(session, input)),
          );
        },
      );
    }

    return server;
  }
}

/** Refuses a token the session was not granted, with the same 403 shape. */
export function controlToolError(error: unknown): Response | null {
  if (error instanceof ControlToolForbiddenError) {
    return jsonRpcError(403, -32009, error.message);
  }
  return null;
}

/** Strips the `Bearer ` scheme, because the kernel compares the RAW token. */
export function extractBearerToken(header: string | null | undefined): string | null {
  if (header === undefined || header === null) return null;
  const trimmed = header.trim();
  if (trimmed.length === 0) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  return match?.[1] ?? null;
}

function jsonRpcError(status: number, code: number, message: string): Response {
  const body = { jsonrpc: "2.0" as const, error: { code, message }, id: null };
  return Response.json(body, { status });
}

function toolResult(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}
