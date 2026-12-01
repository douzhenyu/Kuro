import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  COMMANDER_MCP_SERVER_NAME,
  isTerminalMissionState,
  artifactInspectInputSchema,
  missionCompleteInputSchema,
  missionIntegrateInputSchema,
  missionVerifyInputSchema,
  planSubmitInputSchema,
  workerCancelInputSchema,
  workerDispatchInputSchema,
  workerMessageInputSchema,
  workerStatusInputSchema,
} from "@kuro/core";
import type { RuntimeStore } from "../store.ts";
import type { CommanderSessionAuth } from "./auth.ts";
import type { MissionDeliveryService } from "./delivery.ts";
import type { WorkerDispatchService } from "./dispatch.ts";
import type { MissionPlanService } from "./plan.ts";
import type { WorkerInterventionService } from "./intervention.ts";

/** The Mission-scoped path every Commander tool call is addressed to. */
export const COMMANDER_MCP_PATH_PREFIX = "/mcp/missions";

/** The route pattern the Daemon mounts the Commander endpoint on. */
export const COMMANDER_MCP_PATH = `${COMMANDER_MCP_PATH_PREFIX}/:missionId`;

/** The exact path of one Mission's Commander endpoint. */
export function commanderMcpPath(missionId: string): string {
  return `${COMMANDER_MCP_PATH_PREFIX}/${missionId}`;
}

/** The Commander endpoint a Leader Session connects to for one Mission. */
export function commanderMcpUrl(baseUrl: string, missionId: string): string {
  return `${baseUrl.replace(/\/$/, "")}${commanderMcpPath(missionId)}`;
}

/**
 * MCP Streamable HTTP security guidance: a browser-originated request (one that
 * carries `Origin`) is only trusted from the local machine. Anything else must
 * be refused so a hostile web page cannot drive the Commander with the user's
 * local privileges.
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
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]"
  );
}

interface JsonRpcErrorBody {
  jsonrpc: "2.0";
  error: { code: number; message: string };
  id: null;
}

function jsonRpcError(status: number, code: number, message: string): Response {
  const body: JsonRpcErrorBody = {
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  };
  return Response.json(body, { status });
}

/**
 * The Mission-scoped Commander MCP surface (ADR-0007, ADR-0010): a real
 * `@modelcontextprotocol/sdk` server whose Zod-validated tools can only
 * ever act on the Mission named in the request path. The transport is stateless,
 * so every request is answered without holding a per-Mission session open.
 *
 * Every request must prove it belongs to an active Leader Session of a Squad
 * Mission: a random per-session bearer token is checked in constant time, only
 * loopback browser origins are admitted, and Solo or non-active Missions are
 * refused before any tool runs.
 */
export class CommanderMcpEndpoint {
  private readonly store: RuntimeStore;
  private readonly dispatch: WorkerDispatchService;
  private readonly plans: MissionPlanService;
  private readonly delivery: MissionDeliveryService;
  private readonly interventions: WorkerInterventionService;
  private readonly auth: CommanderSessionAuth;

  constructor(deps: {
    store: RuntimeStore;
    dispatch: WorkerDispatchService;
    plans: MissionPlanService;
    delivery: MissionDeliveryService;
    interventions: WorkerInterventionService;
    auth: CommanderSessionAuth;
  }) {
    this.store = deps.store;
    this.dispatch = deps.dispatch;
    this.plans = deps.plans;
    this.delivery = deps.delivery;
    this.interventions = deps.interventions;
    this.auth = deps.auth;
  }

  async handle(missionId: string, request: Request): Promise<Response> {
    const mission = this.store.getMission(missionId);
    if (!mission) {
      return jsonRpcError(404, -32001, `Mission not found: ${missionId}`);
    }
    // A Solo Mission has no Leader Session and therefore no Commander surface.
    if (mission.mode !== "squad") {
      return jsonRpcError(
        403,
        -32003,
        `Mission ${missionId} is Solo and has no Commander surface`,
      );
    }
    // A terminal Mission may only be driven by a follow-up Leader Session that
    // is still active; otherwise the endpoint is closed.
    if (
      isTerminalMissionState(mission.state) &&
      !this.auth.hasActiveSession(missionId)
    ) {
      return jsonRpcError(
        403,
        -32004,
        `Mission ${missionId} is ${mission.state} and cannot accept Commander calls`,
      );
    }
    const origin = request.headers.get("origin");
    if (origin !== null && !isLoopbackOrigin(origin)) {
      return jsonRpcError(
        403,
        -32005,
        `Commander rejected non-loopback Origin: ${origin}`,
      );
    }
    const authorized = this.auth.authorize(
      missionId,
      request.headers.get("authorization"),
    );
    if (!authorized.ok) {
      return jsonRpcError(
        authorized.status,
        -32006,
        authorized.message,
      );
    }

    const server = this.buildServer(missionId, authorized.session.sessionId);
    const transport = new WebStandardStreamableHTTPServerTransport({
      // Stateless: no session id is issued, so nothing survives a request.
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

  private buildServer(missionId: string, sessionId: string): McpServer {
    const server = new McpServer({
      name: COMMANDER_MCP_SERVER_NAME,
      version: "0.1.0",
    });

    /**
     * Every tool action re-proves that the Leader turn which authenticated this
     * request is still the active session. The HTTP bearer check happens once
     * at entry, but a slow/in-flight call can outlive its turn; binding each
     * action to `sessionId` keeps Turn 1 from executing under Turn 2.
     */
    const requireActiveSession = (): void => {
      if (!this.auth.isSessionActive(missionId, sessionId)) {
        throw new Error(
          `Commander session for Mission ${missionId} is no longer active`,
        );
      }
    };

    server.registerTool(
      "squad_list",
      {
        title: "List the Mission Squad",
        description:
          "Lists the Squad bound to this Mission: the Leader and every subordinate Agent with its Harness and permission mode. Use it before planning dispatches.",
        inputSchema: {},
      },
      async () => {
        requireActiveSession();
        const result = await this.dispatch.squadList(missionId);
        return toolResult(result);
      },
    );

    server.registerTool(
      "plan_submit",
      {
        title: "Submit a dispatch plan for approval",
        description:
          "Proposes a concise multi-Agent dispatch plan (assigned Agents, write scopes, estimated cost tiers) for complex work. The Mission moves to awaiting_approval and this call waits until the user approves, rejects, or edits it. Only an approved plan may be executed; a rejection or edit returns the Mission to planning.",
        inputSchema: planSubmitInputSchema.shape,
      },
      async (args) => {
        requireActiveSession();
        const input = planSubmitInputSchema.parse(args);
        const result = await this.plans.submit(missionId, input);
        return toolResult(result);
      },
    );

    server.registerTool(
      "worker_dispatch",
      {
        title: "Dispatch a Worker Run",
        description:
          "Starts one Worker Run attempt for a subordinate Squad member. Omit taskId to create a Task and its first attempt; pass an existing taskId to retry or reroute the same logical Task to another Agent or Harness. Writable Agents run in an isolated Git worktree and deliver a commit-bounded ChangeSet. Returns immediately; poll worker_status.",
        inputSchema: workerDispatchInputSchema.shape,
      },
      async (args) => {
        requireActiveSession();
        const input = workerDispatchInputSchema.parse(args);
        const result = await this.dispatch.dispatch(missionId, input, sessionId);
        return toolResult(result);
      },
    );

    server.registerTool(
      "worker_status",
      {
        title: "Inspect a Worker Run",
        description:
          "Returns the authoritative state of one Worker Run attempt of this Mission, plus its ChangeSet and any Friction evidence.",
        inputSchema: workerStatusInputSchema.shape,
      },
      async (args) => {
        requireActiveSession();
        const input = workerStatusInputSchema.parse(args);
        const result = await this.dispatch.status(missionId, input.workerRunId);
        return toolResult(result);
      },
    );

    server.registerTool(
      "worker_cancel",
      {
        title: "Cancel a Worker Run",
        description:
          "Stops an in-flight Worker Run attempt gracefully, releases its child process and worktree, and records structured Friction evidence.",
        inputSchema: workerCancelInputSchema.shape,
      },
      async (args) => {
        requireActiveSession();
        const input = workerCancelInputSchema.parse(args);
        const result = await this.dispatch.cancel(
          missionId,
          input.workerRunId,
          input.reason ?? "cancelled by the Leader",
        );
        return toolResult(result);
      },
    );

    server.registerTool(
      "worker_message",
      {
        title: "Send a live message to a Worker Run",
        description:
          "Delivers a Leader follow-up instruction to a running Worker Run. The Daemon records a HumanIntervention attributed to the Leader, synchronizes the Mission's Leader Session, and degrades delivery to direct steering, next-turn queueing, stop-and-resume, or cancel-and-redispatch according to the Harness's declared capabilities.",
        inputSchema: workerMessageInputSchema.shape,
      },
      async (args) => {
        requireActiveSession();
        const input = workerMessageInputSchema.parse(args);
        const result = await this.interventions.interject(
          missionId,
          input.workerRunId,
          input.message,
          "leader",
        );
        return toolResult(result);
      },
    );

    server.registerTool(
      "artifact_inspect",
      {
        title: "Inspect a ChangeSet",
        description:
          "Returns a commit-bounded ChangeSet by id, or the ChangeSet produced by a Worker Run or Task: baseCommit, headCommit, changedFiles, diffStat, and the full patch.",
        inputSchema: artifactInspectInputSchema.shape,
      },
      async (args) => {
        requireActiveSession();
        // The schema itself requires changeSetId, workerRunId, or taskId.
        const input = artifactInspectInputSchema.parse(args);
        const result = this.dispatch.inspect(missionId, input);
        return toolResult(result);
      },
    );

    server.registerTool(
      "mission_verify",
      {
        title: "Record a Reviewer verdict",
        description:
          "Records a read-only Reviewer audit of one ChangeSet or the integrated delivery. A rejection records structured Friction and (within the Daemon-enforced rework budget) starts a new Worker Run rework attempt for the audited Task; once the budget is spent the Mission moves to acceptance instead of looping.",
        inputSchema: missionVerifyInputSchema.shape,
      },
      async (args) => {
        requireActiveSession();
        const input = missionVerifyInputSchema.parse(args);
        const result = await this.delivery.verify(missionId, input, sessionId);
        return toolResult(result);
      },
    );

    server.registerTool(
      "mission_integrate",
      {
        title: "Integrate the Mission ChangeSets",
        description:
          "Merges every ChangeSet of this Mission into the isolated integration branch kuro/<mission-id>/integration. File-scope overlaps are refused before Git runs and a real Git conflict is aborted cleanly, returning conflict details and leaving no stale branch. Cross-Mission file overlaps are returned as warnings.",
        inputSchema: missionIntegrateInputSchema.shape,
      },
      async (args) => {
        requireActiveSession();
        const input = missionIntegrateInputSchema.parse(args);
        const result = await this.delivery.integrate(missionId, input);
        return toolResult(result);
      },
    );

    server.registerTool(
      "mission_complete",
      {
        title: "Complete the delivery for acceptance",
        description:
          "Moves a verified delivery to awaiting_acceptance so the user can open the integration worktree, merge into a clean primary branch, keep the branch, or hand off a pull request. Refuses while a Worker Run is in flight, a Task is unfinished, or no merged integration exists.",
        inputSchema: missionCompleteInputSchema.shape,
      },
      async (args) => {
        requireActiveSession();
        const input = missionCompleteInputSchema.parse(args);
        const result = await this.delivery.complete(missionId, input);
        return toolResult(result);
      },
    );

    return server;
  }
}

/** MCP tool result carrying JSON the calling Harness can parse deterministically. */
function toolResult(value: unknown): {
  content: { type: "text"; text: string }[];
} {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}
