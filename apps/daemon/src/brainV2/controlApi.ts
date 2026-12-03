import { randomBytes, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  MISSION_BRIEF_MAX_DECISIONS,
  askHumanInputSchema,
  delegateInputSchema,
  proposeLaunchInputSchema,
  readContextInputSchema,
  searchMissionsInputSchema,
  type AskHumanInput,
  type ControlToolName,
  type DelegateInput,
  type ProposeLaunchInput,
  type ReadContextInput,
  type ReadContextResult,
  type SearchMissionsInput,
  type SearchMissionsResult,
} from "@kuro/core";
import { contextDocumentKind, type HomeStoreV2 } from "../home/store.ts";
import { renderMissionBriefV2, type BriefStoreV2 } from "./briefStore.ts";

/**
 * A loopback Origin (ADR-0015). The MCP endpoint is reachable from a page too,
 * so it refuses any browser origin that is not this machine's own loopback.
 */
export function isLoopbackOrigin(origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/** The read-only control-plane routes (`brain-v2.md` §4.4). */
export const CONTROL_READ_CONTEXT_PATH = "/control/v2/read-context";
export const CONTROL_SEARCH_MISSIONS_PATH = "/control/v2/search-missions";
/** The three orchestration short calls. */
export const CONTROL_PROPOSE_LAUNCH_PATH = "/control/v2/propose-launch";
export const CONTROL_DELEGATE_PATH = "/control/v2/delegate";
export const CONTROL_ASK_HUMAN_PATH = "/control/v2/ask-human";

/** The Mission-scoped MCP endpoint; the context path stays as an alias. */
export const CONTROL_MCP_PATH_PREFIX = "/mcp/v2/control";
export const CONTROL_MCP_PATH = `${CONTROL_MCP_PATH_PREFIX}/:missionId`;
export const CONTEXT_MCP_PATH_PREFIX = "/mcp/v2/context";
export const CONTEXT_MCP_PATH = `${CONTEXT_MCP_PATH_PREFIX}/:missionId`;

/** A `read_context` document beyond this size is truncated, never streamed raw. */
export const MAX_CONTEXT_DOCUMENT_BYTES = 32 * 1024;

/** A session minted without an explicit grant may only read. */
export const READ_ONLY_CONTROL_TOOLS: readonly ControlToolName[] = [
  "read_context",
  "search_missions",
];

/** A control call that reaches outside the session's Project. */
export class ControlScopeViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControlScopeViolationError";
  }
}

/** A control call that names a context target that does not exist. */
export class ControlTargetNotFoundError extends Error {
  readonly target: string;

  constructor(target: string) {
    super(`Context target not found: ${target}`);
    this.name = "ControlTargetNotFoundError";
    this.target = target;
  }
}

/** A token whose turn was fenced by `delegate` / `ask_human` (HTTP 409). */
export class ControlSessionFencedError extends Error {
  readonly missionId: string;

  constructor(missionId: string) {
    super(
      `Control session of Mission ${missionId} is fenced: the Daemon owns the next turn`,
    );
    this.name = "ControlSessionFencedError";
    this.missionId = missionId;
  }
}

/** A role calling a tool it was never granted. */
export class ControlToolForbiddenError extends Error {
  readonly tool: ControlToolName;

  constructor(tool: ControlToolName) {
    super(`This control session is not allowed to call ${tool}`);
    this.name = "ControlToolForbiddenError";
    this.tool = tool;
  }
}

/** One scoped, single-use control-plane session. */
export interface ControlSessionV2 {
  token: string;
  missionId: string;
  projectId: string;
  runId: string;
  provenanceId: string;
  homeCommit: string | null;
  /** Exactly the tools this Agent role may call. */
  allowedTools: readonly ControlToolName[];
  /** True once `delegate` / `ask_human` ended the turn. */
  fenced: boolean;
  /** Set for the Main Agent incubating an intake instead of a Mission. */
  intakeId?: string | null;
}

interface StoredControlSession extends ControlSessionV2 {
  expiresAt: number;
}

export interface ControlSessionAuthV2Options {
  now?: () => number;
  ttlMs?: number;
}

/** A control session outlives one Harness turn; it never outlives the run. */
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Owns the bearer tokens of the control plane.
 *
 * A token is minted with exactly one Mission, Project, run, provenance, and tool
 * grant, and every route re-derives its scope from that token — never from the
 * request body — so a Harness can only ever read its own Mission's context and
 * call the tools its role was granted.
 */
export class ControlSessionAuthV2 {
  private readonly sessions = new Map<string, StoredControlSession>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: ControlSessionAuthV2Options = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  mint(input: {
    missionId: string;
    projectId: string;
    runId: string;
    provenanceId: string;
    homeCommit: string | null;
    allowedTools?: readonly ControlToolName[];
    intakeId?: string | null;
  }): ControlSessionV2 {
    const token = randomBytes(32).toString("hex");
    const session: StoredControlSession = {
      token,
      missionId: input.missionId,
      projectId: input.projectId,
      runId: input.runId,
      provenanceId: input.provenanceId,
      homeCommit: input.homeCommit,
      allowedTools: input.allowedTools ?? READ_ONLY_CONTROL_TOOLS,
      fenced: false,
      intakeId: input.intakeId ?? null,
      expiresAt: this.now() + this.ttlMs,
    };
    this.sessions.set(token, session);
    return toPublicSession(session);
  }

  /** Validates `Authorization: Bearer <token>` in constant time. */
  authorize(header: string | null): ControlSessionV2 | null {
    if (header === null || header.trim() === "") return null;
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    const presented = match?.[1];
    if (presented === undefined) return null;
    this.pruneExpired();
    for (const session of this.sessions.values()) {
      if (constantTimeEquals(session.token, presented)) {
        return toPublicSession(session);
      }
    }
    return null;
  }

  /** Ends the current turn's authority: every later call answers 409. */
  fence(token: string): boolean {
    const session = this.sessions.get(token);
    if (session === undefined) return false;
    session.fenced = true;
    return true;
  }

  isFenced(token: string): boolean {
    return this.sessions.get(token)?.fenced === true;
  }

  /** Revokes exactly one session token. */
  revoke(token: string): boolean {
    return this.sessions.delete(token);
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(token);
    }
  }
}

/** Refuses a fenced session or an ungranted tool before any work happens. */
export function assertControlTool(
  auth: ControlSessionAuthV2,
  session: ControlSessionV2,
  tool: ControlToolName,
): void {
  if (auth.isFenced(session.token) || session.fenced) {
    throw new ControlSessionFencedError(session.missionId);
  }
  if (!session.allowedTools.includes(tool)) {
    throw new ControlToolForbiddenError(tool);
  }
}

/** The stores one control call is allowed to read from. */
export interface ControlSurfaceDeps {
  homeStore: HomeStoreV2;
  briefStore: BriefStoreV2;
}

/**
 * The orchestration side of the three short calls. The Daemon injects it; the
 * control plane never runs an Agent itself, so a route stays millisecond-fast.
 */
export interface ControlOrchestrationV2 {
  proposeLaunch(session: ControlSessionV2, input: ProposeLaunchInput): Promise<unknown>;
  delegate(session: ControlSessionV2, input: DelegateInput): Promise<unknown>;
  askHuman(session: ControlSessionV2, input: AskHumanInput): Promise<unknown>;
}

/**
 * `read_context({ target })`: one Home Repo knowledge document, or the Mission
 * Brief of this session's own Mission. Every successful fetch is appended to
 * the session's provenance record.
 */
export async function handleReadContext(
  session: ControlSessionV2,
  input: ReadContextInput,
  deps: ControlSurfaceDeps,
): Promise<ReadContextResult> {
  const target = input.target;
  const missionTarget = /^(?:brief|mission):(.+)$/.exec(target);
  if (missionTarget !== null) {
    const missionId = missionTarget[1]?.trim() ?? "";
    const brief = deps.briefStore.getBrief(missionId);
    if (brief === null) throw new ControlTargetNotFoundError(target);
    if (brief.projectId !== session.projectId) {
      throw new ControlScopeViolationError(
        `Mission ${missionId} belongs to another Project and cannot be read from this session`,
      );
    }
    deps.briefStore.recordFetchedTarget(session.provenanceId, target);
    return truncateUtf8(target, "mission_brief", renderMissionBriefV2(brief));
  }

  if (target.startsWith("projects/")) {
    const allowedDir = await deps.homeStore.resolveProjectDir(session.projectId);
    if (allowedDir === null || !target.startsWith(`${allowedDir}/`)) {
      throw new ControlScopeViolationError(
        `Project document ${target} is outside Project ${session.projectId}`,
      );
    }
  }

  const content = await deps.homeStore.readContextDocument(target, session.homeCommit);
  if (content === null) throw new ControlTargetNotFoundError(target);
  deps.briefStore.recordFetchedTarget(session.provenanceId, target);
  return truncateUtf8(target, contextDocumentKind(target), content);
}

/** `search_missions({ query, files?, limit? })`, always Project-isolated. */
export function handleSearchMissions(
  session: ControlSessionV2,
  input: SearchMissionsInput,
  deps: ControlSurfaceDeps,
): SearchMissionsResult {
  return {
    hits: deps.briefStore.searchMissions({
      projectId: session.projectId,
      query: input.query,
      ...(input.files !== undefined ? { files: input.files } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    }),
  };
}

/**
 * The MCP projection of the same handlers (Claude Code's native surface), with
 * ONLY the tools this role was granted registered — an ungranted tool is not
 * even discoverable. Stateless: every request re-authenticates and re-derives
 * its scope from the URL's Mission id plus the bearer token.
 */
export class ControlMcpEndpointV2 {
  private readonly auth: ControlSessionAuthV2;
  private readonly deps: ControlSurfaceDeps;
  private readonly orchestration: ControlOrchestrationV2 | null;

  constructor(input: {
    auth: ControlSessionAuthV2;
    homeStore: HomeStoreV2;
    briefStore: BriefStoreV2;
    orchestration?: ControlOrchestrationV2;
  }) {
    this.auth = input.auth;
    this.deps = { homeStore: input.homeStore, briefStore: input.briefStore };
    this.orchestration = input.orchestration ?? null;
  }

  async handle(missionId: string, request: Request): Promise<Response> {
    const origin = request.headers.get("origin");
    if (origin !== null && !isLoopbackOrigin(origin)) {
      return jsonRpcError(403, -32005, `Control endpoint rejected non-loopback Origin: ${origin}`);
    }
    const session = this.auth.authorize(request.headers.get("authorization"));
    if (session === null) {
      return jsonRpcError(401, -32006, "Control endpoint requires Authorization: Bearer <session token>");
    }
    if (session.missionId !== missionId) {
      return jsonRpcError(403, -32007, `Session token is not scoped to Mission ${missionId}`);
    }

    const server = this.buildServer(session);
    const transport = new WebStandardStreamableHTTPServerTransport({
      // Stateless: nothing of a turn survives the response.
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

  private buildServer(session: ControlSessionV2): McpServer {
    const server = new McpServer({ name: "kuro-control-v2", version: "0.1.0" });
    const allows = (tool: ControlToolName): boolean => session.allowedTools.includes(tool);
    const guarded = async (tool: ControlToolName, run: () => Promise<unknown>): Promise<unknown> => {
      assertControlTool(this.auth, session, tool);
      return run();
    };

    if (allows("read_context")) {
      server.registerTool(
        "read_context",
        {
          title: "Read Kuro context",
          description:
            "Reads one Home Repo knowledge document (rules/, notes/, skills/, squads/) or this Mission's shared brief. The Daemon records every fetched target.",
          inputSchema: readContextInputSchema.shape,
        },
        async (args) => {
          const input = readContextInputSchema.parse(args);
          return toolResult(
            await guarded("read_context", () => handleReadContext(session, input, this.deps)),
          );
        },
      );
    }

    if (allows("search_missions")) {
      server.registerTool(
        "search_missions",
        {
          title: "Search past Missions",
          description: `Searches this Project's historical Mission Briefs by keyword and/or file path (up to ${MISSION_BRIEF_MAX_DECISIONS} rolling decisions per Mission are indexed).`,
          inputSchema: searchMissionsInputSchema.shape,
        },
        async (args) => {
          const input = searchMissionsInputSchema.parse(args);
          return toolResult(
            await guarded("search_missions", async () => handleSearchMissions(session, input, this.deps)),
          );
        },
      );
    }

    const orchestration = this.orchestration;
    if (orchestration !== null && allows("propose_launch")) {
      server.registerTool(
        "propose_launch",
        {
          title: "Propose a launch",
          description:
            "Emits or updates the editable Solo/Squad startup card. Never starts execution: the human confirms first.",
          inputSchema: proposeLaunchInputSchema.shape,
        },
        async (args) => {
          const input = proposeLaunchInputSchema.parse(args);
          return toolResult(
            await guarded("propose_launch", () => orchestration.proposeLaunch(session, input)),
          );
        },
      );
    }

    if (orchestration !== null && allows("delegate")) {
      server.registerTool(
        "delegate",
        {
          title: "Delegate sub-tasks",
          description:
            'Dispatches 1-10 sub-tasks and returns { batchId, taskIds, status: "dispatched" } immediately. This turn is fenced: the Daemon wakes you with a new turn once every sub-task finished.',
          inputSchema: delegateInputSchema.shape,
        },
        async (args) => {
          const input = delegateInputSchema.parse(args);
          return toolResult(await guarded("delegate", () => orchestration.delegate(session, input)));
        },
      );
    }

    if (orchestration !== null && allows("ask_human")) {
      server.registerTool(
        "ask_human",
        {
          title: "Ask the human",
          description:
            'Asks the human one question and returns { status: "waiting_for_human" } immediately. This turn is fenced until the human answers.',
          inputSchema: askHumanInputSchema.shape,
        },
        async (args) => {
          const input = askHumanInputSchema.parse(args);
          return toolResult(await guarded("ask_human", () => orchestration.askHuman(session, input)));
        },
      );
    }

    return server;
  }
}

/** Truncates a document to the byte cap on a UTF-8 boundary. */
export function truncateUtf8(target: string, kind: string, content: string): ReadContextResult {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length <= MAX_CONTEXT_DOCUMENT_BYTES) {
    return { target, kind, content, truncated: false };
  }
  let truncated = bytes.subarray(0, MAX_CONTEXT_DOCUMENT_BYTES).toString("utf8");
  // A multi-byte character split by the cap decodes as U+FFFD; drop it rather
  // than deliver a mangled character at the end of the document.
  truncated = truncated.replace(/\uFFFD+$/, "");
  return { target, kind, content: truncated, truncated: true };
}

function toPublicSession(session: StoredControlSession): ControlSessionV2 {
  return {
    token: session.token,
    missionId: session.missionId,
    projectId: session.projectId,
    runId: session.runId,
    provenanceId: session.provenanceId,
    homeCommit: session.homeCommit,
    allowedTools: session.allowedTools,
    fenced: session.fenced,
    intakeId: session.intakeId ?? null,
  };
}

interface JsonRpcErrorBody {
  jsonrpc: "2.0";
  error: { code: number; message: string };
  id: null;
}

function jsonRpcError(status: number, code: number, message: string): Response {
  const body: JsonRpcErrorBody = { jsonrpc: "2.0", error: { code, message }, id: null };
  return Response.json(body, { status });
}

function toolResult(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function constantTimeEquals(expected: string, presented: string): boolean {
  const expectedBytes = Buffer.from(expected, "utf8");
  const presentedBytes = Buffer.from(presented, "utf8");
  if (expectedBytes.length !== presentedBytes.length) return false;
  return timingSafeEqual(expectedBytes, presentedBytes);
}
