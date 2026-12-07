import path from "node:path";
import {
  CONTROL_MCP_SERVER_NAME,
  DomainError,
  type AgentPermissionMode,
  type ControlToolName,
  type HarnessId,
  type HarnessMcpServer,
  type HarnessRunRequest,
  type HarnessStreamEvent,
} from "@kuro/core";
import { CONTROL_MCP_PATH_PREFIX, type ControlSessionAuth } from "../kernel/auth.ts";
import type { HarnessAdapterRegistry } from "../harness/registry.ts";
import {
  consumeHarnessStream,
  type HarnessToolActivity,
} from "../harness/consume.ts";
import type { PermissionGateService } from "./permissionGate.ts";

/** No adapter on this machine can run the requested Harness. */
export class HarnessUnavailableError extends DomainError {
  readonly harnessId: HarnessId;

  constructor(harnessId: HarnessId) {
    super(400, "harness_unavailable", `Harness ${harnessId} is not available on this machine`);
    this.harnessId = harnessId;
  }
}

export interface RunAgentDeps {
  adapters: HarnessAdapterRegistry;
  permissions: PermissionGateService;
  auth: ControlSessionAuth;
  /** The listening Daemon URL, or `null` before the socket is bound. */
  apiBaseUrl: () => string | null;
  /** `apps/daemon/src/transport/bin`, so a Harness can reach `kuro-ctl`. */
  binDir: string;
}

export interface RunAgentInput {
  threadId: string;
  /** `null` for a run that serves a Subtask only. */
  turnId: string | null;
  subtaskId: string | null;
  projectId: string;
  /** The checkout the Harness executes in. */
  worktreePath: string;
  runId: string;
  agentId: string;
  agentRole: string;
  agentInstructions: string;
  harnessId: HarnessId;
  permissionMode: AgentPermissionMode;
  objective: string;
  /** The Context Builder's compiled prompt. */
  prompt: string;
  nativeSessionId: string | null;
  /** Exactly the control-plane tools this run may call. */
  allowedTools: readonly ControlToolName[];
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Receives every structured stream event the moment it arrives. */
  onEvent?: (event: HarnessStreamEvent) => void;
}

export interface RunAgentResult {
  output: string;
  summary: string | undefined;
  sessionId: string | null;
  failure: string | null;
  /** True when the adapter reported that native session resume itself failed. */
  resumeFailed: boolean;
  /** True when this run was fenced by `delegate` / `ask_human`. */
  fenced: boolean;
  tools: HarnessToolActivity[];
  inputTokens: number;
  outputTokens: number;
}

const DEFAULT_RUN_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * THE single execution primitive (`control-plane.md` §4 `runtime/runAgent.ts`).
 *
 * Every Thread Turn and every `delegate` Subtask goes through this function, so
 * one place owns the scoped session token, the injected `KURO_*` environment,
 * the control-plane MCP endpoint, the permission gate, the timeout, and the
 * settlement. No Agent loop is ever reinvented above it.
 */
export async function runAgent(
  deps: RunAgentDeps,
  input: RunAgentInput,
): Promise<RunAgentResult> {
  const adapter = deps.adapters.find(input.harnessId);
  if (adapter === null) throw new HarnessUnavailableError(input.harnessId);

  // An already-aborted Run must never mint a session, open a permission gate,
  // or spawn a Harness process: the caller cancelled before anything started,
  // so "interrupted" is the whole outcome.
  if (input.signal?.aborted === true) {
    return {
      output: "",
      summary: undefined,
      sessionId: null,
      failure: null,
      resumeFailed: false,
      fenced: false,
      tools: [],
      inputTokens: 0,
      outputTokens: 0,
    };
  }

  const session = deps.auth.mint({
    threadId: input.threadId,
    projectId: input.projectId,
    turnId: input.turnId,
    runId: input.runId,
    allowedTools: input.allowedTools,
  });

  const baseUrl = deps.apiBaseUrl();
  const timeoutMs = input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("run timed out")), timeoutMs);
  timer.unref?.();
  const onAbort = (): void => controller.abort(input.signal?.reason);
  input.signal?.addEventListener("abort", onAbort, { once: true });

  const gate = deps.permissions.createGate({
    threadId: input.threadId,
    turnId: input.turnId,
    runId: input.runId,
    permissionMode: input.permissionMode,
    worktreePath: input.worktreePath,
    signal: controller.signal,
  });

  const mcpServers: HarnessMcpServer[] = [];
  if (adapter.descriptor.capabilities.mcpTools && baseUrl !== null) {
    mcpServers.push({
      name: CONTROL_MCP_SERVER_NAME,
      url: `${baseUrl}${CONTROL_MCP_PATH_PREFIX}/${encodeURIComponent(input.threadId)}`,
      headers: { authorization: `Bearer ${session.token}` },
    });
  }

  const controlEnv: Record<string, string> = {
    ...(baseUrl !== null ? { KURO_API_URL: baseUrl } : {}),
    KURO_SESSION_TOKEN: session.token,
    KURO_THREAD_ID: input.threadId,
    ...(input.turnId !== null ? { KURO_TURN_ID: input.turnId } : {}),
    KURO_RUN_ID: input.runId,
    // The packaged `kuro-ctl` launcher runs the staged bundle with this runtime
    // (Electron-as-Node in the Desktop app), so a machine without system Node
    // still has a working control CLI.
    KURO_NODE_EXEC: process.execPath,
    PATH: [deps.binDir, process.env.PATH ?? ""].filter(Boolean).join(path.delimiter),
  };

  const request: HarnessRunRequest = {
    threadId: input.threadId,
    turnId: input.turnId,
    subtaskId: input.subtaskId,
    projectId: input.projectId,
    projectPath: input.worktreePath,
    agentId: input.agentId,
    agentRole: input.agentRole,
    agentInstructions: input.agentInstructions,
    harnessId: input.harnessId,
    objective: input.objective,
    contextPrompt: input.prompt,
    permissionMode: input.permissionMode,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(mcpServers.length > 0 ? { mcpServers } : {}),
    controlEnv,
    permissionGate: gate,
    ...(adapter.descriptor.capabilities.sessionResume && input.nativeSessionId !== null
      ? {
          continuity: {
            mode: "native_resume" as const,
            nativeSessionId: input.nativeSessionId,
            handoffPacketId: null,
            turnIndex: 0,
            reason: null,
          },
        }
      : {}),
  };

  let fenced = false;
  try {
    const outcome = await consumeHarnessStream({
      adapter,
      request,
      signal: controller.signal,
      ...(input.onEvent !== undefined ? { onEvent: input.onEvent } : {}),
    });
    // Capture the fence BEFORE the token is released: `delegate` / `ask_human`
    // fence the session to own the next Turn, and the caller must know.
    fenced = deps.auth.isFenced(session.token);
    return {
      output: outcome.output,
      summary: outcome.summary,
      sessionId: outcome.sessionId,
      failure: outcome.failure,
      resumeFailed: outcome.resumeFailed,
      fenced,
      tools: outcome.tools,
      inputTokens: outcome.inputTokens,
      outputTokens: outcome.outputTokens,
    };
  } finally {
    gate.release?.();
    input.signal?.removeEventListener("abort", onAbort);
    clearTimeout(timer);
    // A FENCED session is kept so a later call answers "409 session fenced"
    // instead of "401 unknown token": the client can recover from the first.
    if (!deps.auth.isFenced(session.token)) deps.auth.revoke(session.token);
  }
}
