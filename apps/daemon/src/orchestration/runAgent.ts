import path from "node:path";
import {
  CONTROL_MCP_SERVER_NAME,
  type AgentPermissionMode,
  type ControlToolName,
  type HarnessId,
  type HarnessMcpServer,
  type HarnessRunRequest,
  type MissionEventType,
} from "@kuro/core";
import type { ControlSessionAuthV2 } from "../brainV2/controlApi.ts";
import { consumeHarnessStream } from "../harness/consume.ts";
import type { HarnessAdapterRegistry } from "../harness/registry.ts";
import type { MissionEventBus } from "../eventBus.ts";
import type { PermissionGateServiceV2 } from "./permissions.ts";

/** A Harness id that has no adapter on this machine. */
export class HarnessUnavailableError extends Error {
  readonly harnessId: HarnessId;
  constructor(harnessId: HarnessId) {
    super(`Harness ${harnessId} is not available on this machine`);
    this.name = "HarnessUnavailableError";
    this.harnessId = harnessId;
  }
}

export interface RunAgentDeps {
  adapters: HarnessAdapterRegistry;
  permissions: PermissionGateServiceV2;
  auth: ControlSessionAuthV2;
  bus: MissionEventBus;
  /** The listening Daemon URL, or `null` before the socket is bound. */
  apiBaseUrl: () => string | null;
  /** `apps/daemon/src/bin`, so every Harness can call `kuro-ctl`. */
  binDir: string;
}

export interface RunAgentInput {
  missionId: string;
  projectId: string;
  /** The checkout the Harness executes in (the Mission worktree). */
  worktreePath: string;
  runId: string;
  provenanceId: string;
  agentId: string;
  agentRole: string;
  agentInstructions: string;
  harnessId: HarnessId;
  permissionMode: "read-only" | "docs-write" | "workspace-write";
  objective: string;
  /** The compiled external context for this turn. */
  prompt: string;
  nativeSessionId: string | null;
  /** Exactly the control-plane tools this role may call. */
  allowedTools: readonly ControlToolName[];
  intakeId?: string | null;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RunAgentResult {
  output: string;
  summary: string | undefined;
  sessionId: string | null;
  failure: string | null;
  /** True when this turn was fenced by `delegate` / `ask_human`. */
  fenced: boolean;
  inputTokens: number;
  outputTokens: number;
}

const DEFAULT_RUN_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * A `docs-write` role writes inside the Mission worktree only, which is exactly
 * what the Harness's `workspace-write` sandbox already confines it to.
 */
function harnessPermissionMode(
  mode: RunAgentInput["permissionMode"],
): AgentPermissionMode {
  return mode === "read-only" ? "read-only" : "workspace-write";
}

/**
 * THE single control-plane execution primitive (`brain-v2.md` §4.1). Every
 * Leader, Solo, specialist, and Main Agent turn goes through this function, so
 * one place owns the session token, the injected environment, the MCP server,
 * the timeout, and the settlement — and no Agent Loop is ever reinvented here.
 */
export async function runAgent(
  deps: RunAgentDeps,
  input: RunAgentInput,
): Promise<RunAgentResult> {
  const adapter = deps.adapters.find(input.harnessId);
  if (adapter === null) throw new HarnessUnavailableError(input.harnessId);

  const session = deps.auth.mint({
    missionId: input.missionId,
    projectId: input.projectId,
    runId: input.runId,
    provenanceId: input.provenanceId,
    homeCommit: null,
    allowedTools: input.allowedTools,
    intakeId: input.intakeId ?? null,
  });
  const baseUrl = deps.apiBaseUrl();
  const timeoutMs = input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("run timed out")), timeoutMs);
  timer.unref?.();
  const onAbort = (): void => controller.abort(input.signal?.reason);
  input.signal?.addEventListener("abort", onAbort, { once: true });

  const gate = deps.permissions.createGate({
    missionId: input.missionId,
    runId: input.runId,
    agentId: input.agentId,
    permissionMode: harnessPermissionMode(input.permissionMode),
    worktreePath: input.worktreePath,
    signal: controller.signal,
  });
  let inputTokens = 0;
  let outputTokens = 0;
  let sequence = 0;
  const record = (
    missionId: string,
    type: MissionEventType,
    payload: Record<string, unknown>,
  ): void => {
    sequence += 1;
    deps.bus.publish({
      id: sequence,
      missionId,
      sequence,
      type,
      payload,
      createdAt: new Date().toISOString(),
    });
  };

  const mcpServers: HarnessMcpServer[] = [];
  if (adapter.descriptor.capabilities.mcpTools && baseUrl !== null) {
    mcpServers.push({
      name: CONTROL_MCP_SERVER_NAME,
      url: `${baseUrl}/mcp/v2/control/${encodeURIComponent(input.missionId)}`,
      headers: { authorization: `Bearer ${session.token}` },
    });
  }

  const controlEnv: Record<string, string> = {
    ...(baseUrl !== null ? { KURO_API_URL: baseUrl } : {}),
    KURO_SESSION_TOKEN: session.token,
    KURO_MISSION_ID: input.missionId,
    KURO_RUN_ID: input.runId,
    PATH: [deps.binDir, process.env.PATH ?? ""].filter(Boolean).join(path.delimiter),
  };

  const request: HarnessRunRequest = {
    missionId: input.missionId,
    taskId: null,
    workerRunId: null,
    turnId: input.runId,
    projectId: input.projectId,
    projectPath: input.worktreePath,
    agentId: input.agentId,
    agentRole: input.agentRole,
    agentInstructions: input.agentInstructions,
    harnessId: input.harnessId,
    objective: input.objective,
    contextPrompt: input.prompt,
    permissionMode: harnessPermissionMode(input.permissionMode),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(mcpServers.length > 0 ? { mcpServers } : {}),
    permissionGate: gate,
    controlEnv,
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

  try {
    const outcome = await consumeHarnessStream({
      adapter,
      request,
      signal: controller.signal,
      eventScope: { runId: input.runId, agentId: input.agentId },
      record: (missionId, type, payload) => {
        if (type === "harness.token_usage") {
          inputTokens += Number(payload.inputTokens ?? 0);
          outputTokens += Number(payload.outputTokens ?? 0);
        }
        record(missionId, type, payload);
      },
    });
    return {
      output: outcome.output,
      summary: outcome.summary,
      sessionId: outcome.sessionId,
      failure: outcome.failure,
      fenced: deps.auth.isFenced(session.token),
      inputTokens,
      outputTokens,
    };
  } finally {
    gate.release?.();
    input.signal?.removeEventListener("abort", onAbort);
    clearTimeout(timer);
    deps.auth.revoke(session.token);
  }
}
