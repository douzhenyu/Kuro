import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  artifactInspectInputSchema,
  workerCancelInputSchema,
  workerDispatchInputSchema,
  workerStatusInputSchema,
} from "@kuro/core";
import type { RuntimeStore } from "../store.ts";
import type { WorkerDispatchService } from "./dispatch.ts";

export const COMMANDER_MCP_SERVER_NAME = "kuro-commander";
export const COMMANDER_MCP_PATH_PREFIX = "/mcp/missions";

/** The Commander endpoint a Leader Session connects to for one Mission. */
export function commanderMcpUrl(baseUrl: string, missionId: string): string {
  return `${baseUrl.replace(/\/$/, "")}${COMMANDER_MCP_PATH_PREFIX}/${missionId}`;
}

/**
 * The Mission-scoped Commander MCP surface (ADR-0007, ADR-0010): a real
 * `@modelcontextprotocol/sdk` server whose five Zod-validated tools can only
 * ever act on the Mission named in the request path. The transport is stateless,
 * so every request is answered without holding a per-Mission session open.
 */
export class CommanderMcpEndpoint {
  private readonly store: RuntimeStore;
  private readonly dispatch: WorkerDispatchService;

  constructor(deps: { store: RuntimeStore; dispatch: WorkerDispatchService }) {
    this.store = deps.store;
    this.dispatch = deps.dispatch;
  }

  async handle(missionId: string, request: Request): Promise<Response> {
    if (!this.store.getMission(missionId)) {
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32001, message: `Mission not found: ${missionId}` },
          id: null,
        },
        { status: 404 },
      );
    }

    const server = this.buildServer(missionId);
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

  private buildServer(missionId: string): McpServer {
    const server = new McpServer({
      name: COMMANDER_MCP_SERVER_NAME,
      version: "0.1.0",
    });

    server.registerTool(
      "squad_list",
      {
        title: "List the Mission Squad",
        description:
          "Lists the Squad bound to this Mission: the Leader and every subordinate Agent with its Harness and permission mode. Use it before planning dispatches.",
        inputSchema: {},
      },
      async () => {
        const result = await this.dispatch.squadList(missionId);
        return toolResult(result);
      },
    );

    server.registerTool(
      "worker_dispatch",
      {
        title: "Dispatch a Worker Run",
        description:
          "Starts one Worker Run attempt. Omit taskId to create a Task and its first attempt; pass an existing taskId to retry or reroute the same logical Task to another Agent or Harness. Writable Agents run in an isolated Git worktree and deliver a commit-bounded ChangeSet. Returns immediately; poll worker_status.",
        inputSchema: workerDispatchInputSchema.shape,
      },
      async (args) => {
        const input = workerDispatchInputSchema.parse(args);
        const result = await this.dispatch.dispatch(missionId, input);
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
      "artifact_inspect",
      {
        title: "Inspect a ChangeSet",
        description:
          "Returns a commit-bounded ChangeSet by id, or the ChangeSet produced by a Worker Run: baseCommit, headCommit, changedFiles, diffStat, and the full patch.",
        inputSchema: artifactInspectInputSchema.shape,
      },
      async (args) => {
        const input = artifactInspectInputSchema.parse(args);
        if (!input.changeSetId && !input.workerRunId) {
          throw new Error(
            "artifact_inspect requires a changeSetId or a workerRunId",
          );
        }
        const result = this.dispatch.inspect(missionId, input);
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
