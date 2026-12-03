import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  agentInputSchema,
  askHumanInputSchema,
  delegateInputSchema,
  evolutionRevertInputSchema,
  historyImportInputSchema,
  historyScanInputSchema,
  historySourceSchema,
  MissionBriefCasConflictError,
  patchLaunchProposalInputSchema,
  proposeLaunchInputSchema,
  readContextInputSchema,
  registerProjectInputSchema,
  searchMissionsInputSchema,
  squadInputSchema,
  updateAgentInputSchema,
  acceptMissionV2InputSchema,
  type HarnessDescriptor,
} from "@kuro/core";
import {
  CONTROL_ASK_HUMAN_PATH, CONTROL_DELEGATE_PATH, CONTROL_MCP_PATH, CONTROL_PROPOSE_LAUNCH_PATH,
  CONTROL_READ_CONTEXT_PATH, CONTROL_SEARCH_MISSIONS_PATH, CONTEXT_MCP_PATH,
  ControlScopeViolationError, ControlSessionFencedError, ControlTargetNotFoundError, ControlToolForbiddenError,
  handleReadContext, handleSearchMissions, type ControlMcpEndpointV2, type ControlOrchestrationV2,
  type ControlSessionAuthV2, type ControlSessionV2, type ControlSurfaceDeps,
} from "./brainV2/controlApi.ts";
import { MissionBriefNotFoundError, type BriefStoreV2 } from "./brainV2/briefStore.ts";
import type { EvolutionEventBus, MissionEventBus } from "./eventBus.ts";
import { EvolutionNotFoundError, EvolutionNotRevertibleError, type EvolutionService } from "./evolution.ts";
import { InvalidDocumentError } from "./documents.ts";
import { isLoopbackHost, jsonError, normalizeOrigin, readJson, readJsonOrDefault, requireControl } from "./httpSupport.ts";
import {
  AgentExistsError, AgentInUseError, AgentNotFoundError, DocumentConflictError, EvolutionTargetNotFoundError,
  ExternalSkillsPathConflictError, HomeDocumentNotFoundError, HomeRepoSymlinkEscapeError,
  ProjectNotFoundError, ProjectPathConflictError, ProjectPathNotRepositoryError,
  SquadInUseError, SquadNotFoundError,
} from "./home/errors.ts";
import { HomeContextReadError, type HomeStoreV2 } from "./home/store.ts";
import { DEFAULT_ALLOWED_ORIGINS } from "./paths.ts";
import {
  HistoryConsentRequiredError, HistoryImportRejectedError, HistoryRootUnavailableError,
  HistoryScanDisabledError, HistorySelectionRequiredError, HistoryTranscriptNotAllowedError,
  type HistoryScanService,
} from "./historyScan.ts";
import {
  IntakeNotFoundError, type IntakeServiceV2,
} from "./orchestration/intake.ts";
import { MissionV2NotFoundError, MissionV2StateError, type MissionControllerV2 } from "./orchestration/missionController.ts";
import { PermissionRequestNotPendingError, type PermissionGateServiceV2 } from "./orchestration/permissions.ts";
import { HarnessUnavailableError } from "./orchestration/runAgent.ts";
import { PrimaryCheckoutDirtyError } from "./orchestration/worktree.ts";
import type { RuntimeStore } from "./store.ts";

export interface HttpDependencies {
  homeStore: HomeStoreV2;
  store: RuntimeStore;
  evolution: EvolutionService;
  evolutionBus: EvolutionEventBus;
  onboarding: HistoryScanService;
  descriptors: readonly HarnessDescriptor[];
  bus: MissionEventBus;
  stateDbPath: string;
  controlToken: string;
  allowedOrigins?: readonly string[];
  permissions: PermissionGateServiceV2;
  controlV2: {
    auth: ControlSessionAuthV2;
    homeStore: HomeStoreV2;
    briefStore: BriefStoreV2;
    mcp: ControlMcpEndpointV2;
    orchestration: ControlOrchestrationV2;
  };
  missions: MissionControllerV2;
  intakes: IntakeServiceV2;
}

const intakeInputSchema = z.object({ idea: z.string().trim().min(1).max(20_000) });
const messageInputSchema = z.object({ message: z.string().trim().min(1).max(20_000) });
const cancelInputSchema = z.object({ reason: z.string().max(1000).optional() });
const permissionDecisionSchema = z.object({
  decision: z.enum(["allow", "deny"]),
  note: z.string().trim().max(2000).optional(),
});
const squadSaveInputSchema = z.object({ squad: squadInputSchema, body: z.string().max(20_000).optional() });

/**
 * The local HTTP/SSE surface (ADR-0002, ADR-0015). Every body is Zod-validated
 * before it can touch the Home Repo or the runtime store. Brain v2 exposes ONE
 * control plane with two thin projections (MCP + `kuro-ctl`) and five tools.
 */
export function createHttpApp(deps: HttpDependencies): Hono {
  const app = new Hono();
  const allowedOrigins = new Set((deps.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS).map(normalizeOrigin));

  // DNS-rebinding defence: any non-loopback Host is refused for every route.
  app.use("*", async (c, next) => {
    if (!isLoopbackHost(c.req.header("host"))) {
      return jsonError(c, 403, "forbidden_host", `Requests with non-loopback Host ${c.req.header("host") ?? "(missing)"} are rejected`);
    }
    return next();
  });

  // Browser-originated calls are trusted only from the Desktop's own origins.
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    const allowed = origin !== undefined && allowedOrigins.has(normalizeOrigin(origin));
    if (origin !== undefined && !allowed) {
      return jsonError(c, 403, "forbidden_origin", `Requests from untrusted Origin ${origin} are rejected`);
    }
    if (allowed) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
      c.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      c.header("Access-Control-Allow-Headers", c.req.header("access-control-request-headers") ?? "content-type, authorization, if-match");
      c.header("Access-Control-Max-Age", "600");
    }
    if (c.req.method.toUpperCase() === "OPTIONS") return c.body(null, 204);
    return next();
  });

  app.onError((error, c) => {
    const mapped = mapError(error);
    if (mapped !== null) return jsonError(c, mapped.status, mapped.code, error.message);
    return jsonError(c, 500, "internal_error", error instanceof Error ? error.message : String(error));
  });

  app.get("/health", async (c) => c.json({
    status: "ok" as const,
    homeRepoPath: deps.homeStore.path,
    homeHeadCommit: await deps.homeStore.head(),
    stateDbPath: deps.stateDbPath,
  }));

  app.get("/api/harnesses", (c) => c.json({ harnesses: [...deps.descriptors] }));

  // -------------------------------------------------------------- Home Repo
  app.get("/api/home", async (c) => c.json(await deps.homeStore.snapshot()));

  app.post("/api/projects", async (c) => {
    const parsed = await readJson(c, registerProjectInputSchema);
    if (!parsed.ok) return parsed.response;
    const { project } = await deps.homeStore.registerProject({
      name: parsed.data.name,
      path: parsed.data.path,
      ...(parsed.data.squadId !== undefined ? { squad: parsed.data.squadId } : {}),
      ...(parsed.data.agentId !== undefined ? { leader: parsed.data.agentId } : {}),
      ...(parsed.data.setupHook !== undefined ? { setupHook: parsed.data.setupHook } : {}),
    });
    return c.json(project, 201);
  });

  app.post("/api/agents", async (c) => {
    const parsed = await readJson(c, agentInputSchema);
    if (!parsed.ok) return parsed.response;
    const agent = await deps.homeStore.saveAgent(parsed.data);
    return c.json({ agent }, 201);
  });

  // The role library is editable: `main` and every specialist are human-owned.
  app.put("/api/agents/:agentId", async (c) => {
    const parsed = await readJson(c, updateAgentInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ agent: await deps.homeStore.updateAgent(c.req.param("agentId"), parsed.data) });
  });

  app.delete("/api/agents/:agentId", async (c) => {
    await deps.homeStore.deleteAgent(c.req.param("agentId"));
    return c.json({ removed: true as const });
  });

  // One-click Squad blueprint save (`~/kuro-home/squads/<id>.md`).
  app.post("/api/v2/squads/save", async (c) => {
    const parsed = await readJson(c, squadSaveInputSchema);
    if (!parsed.ok) return parsed.response;
    const { squad } = parsed.data;
    return c.json({
      squad: await deps.homeStore.saveSquadBlueprint({
        id: squad.id ?? squad.name, name: squad.name, leader: squad.leader, members: squad.members,
        description: squad.description, body: parsed.data.body ?? squad.body ?? squad.description,
      }),
    }, 201);
  });

  app.delete("/api/squads/:squadId", async (c) => {
    await deps.homeStore.deleteSquad(c.req.param("squadId"));
    return c.json({ removed: true as const });
  });

  // ------------------------------------------------------------------ Intake
  app.post("/api/v2/intakes", async (c) => {
    const parsed = await readJson(c, intakeInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ intake: await deps.intakes.startIntake(parsed.data) }, 201);
  });

  app.get("/api/v2/intakes", (c) => c.json({ intakes: deps.intakes.listIntakes() }));

  app.get("/api/v2/intakes/:intakeId", (c) => {
    const intake = deps.intakes.getIntake(c.req.param("intakeId"));
    if (intake === null) return jsonError(c, 404, "intake_not_found", "Intake not found");
    return c.json({ intake });
  });

  app.post("/api/v2/intakes/:intakeId/messages", async (c) => {
    const parsed = await readJson(c, messageInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ intake: await deps.intakes.sendMessage(c.req.param("intakeId"), parsed.data.message) });
  });

  app.patch("/api/v2/intakes/:intakeId/proposal", async (c) => {
    const parsed = await readJson(c, patchLaunchProposalInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ intake: deps.intakes.patchProposal(c.req.param("intakeId"), parsed.data) });
  });

  app.post("/api/v2/intakes/:intakeId/confirm", async (c) => c.json(await deps.intakes.confirmLaunch(c.req.param("intakeId"))));

  // ----------------------------------------------------------------- Mission
  app.get("/api/v2/missions", (c) => c.json({ missions: deps.missions.listMissionSummaries(c.req.query("projectId")) }));

  app.get("/api/v2/missions/:missionId", (c) => {
    const detail = deps.missions.getMissionDetail(c.req.param("missionId"));
    if (detail === null) return jsonError(c, 404, "mission_not_found", "Mission not found");
    return c.json(detail);
  });

  app.get("/api/v2/missions/:missionId/events", (c) => {
    const missionId = c.req.param("missionId");
    c.header("Cache-Control", "no-cache");
    c.header("Connection", "keep-alive");
    return streamSSE(c, async (stream) => {
      let closed = false;
      let chain: Promise<void> = Promise.resolve();
      const unsubscribe = deps.bus.subscribe(missionId, (event) => {
        if (closed) return;
        chain = chain.then(() => stream.writeSSE({ event: "mission-event", data: JSON.stringify(event) })).catch(() => undefined);
      });
      stream.onAbort(() => { closed = true; unsubscribe(); });
      try {
        await stream.writeSSE({ event: "mission-ready", data: JSON.stringify({ missionId, status: "ok" as const }) });
        while (!closed) await new Promise((resolve) => setTimeout(resolve, 1_000));
      } catch {
        // Client disconnected.
      } finally {
        closed = true;
        unsubscribe();
        await chain.catch(() => undefined);
      }
    });
  });

  app.post("/api/v2/missions/:missionId/messages", async (c) => {
    const parsed = await readJson(c, messageInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ mission: await deps.missions.sendHumanMessage(c.req.param("missionId"), parsed.data.message) });
  });

  app.post("/api/v2/missions/:missionId/accept", async (c) => {
    const unauthorized = requireControl(c, deps.controlToken);
    if (unauthorized !== null) return unauthorized;
    const parsed = await readJson(c, acceptMissionV2InputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ mission: await deps.missions.acceptMission(c.req.param("missionId"), parsed.data) });
  });

  app.post("/api/v2/missions/:missionId/cancel", async (c) => {
    const parsed = await readJsonOrDefault(c, cancelInputSchema, {});
    if (!parsed.ok) return parsed.response;
    return c.json({ mission: deps.missions.cancelMission(c.req.param("missionId"), parsed.data.reason) });
  });

  // ------------------------------------------------------------- Permissions
  app.get("/api/v2/permissions", (c) => {
    const missionId = c.req.query("missionId");
    const requests = deps.permissions.list(missionId);
    return c.json({ requests, pending: requests.filter((request) => request.state === "pending") });
  });

  app.post("/api/v2/permissions/:requestId/decide", async (c) => {
    const parsed = await readJson(c, permissionDecisionSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ request: deps.permissions.decide(c.req.param("requestId"), parsed.data) });
  });

  // ------------------------------------------------- Brain v2 control plane
  const requireSession = (c: Context) => deps.controlV2.auth.authorize(c.req.header("authorization") ?? null);
  const requireTool = (c: Context, tool: Parameters<typeof assertTool>[2]) => {
    const session = requireSession(c);
    if (session === null) {
      return { response: jsonError(c, 401, "unauthorized", "Control endpoints require Authorization: Bearer <session token>") } as const;
    }
    try {
      assertTool(deps.controlV2.auth, session, tool);
    } catch (error) {
      return { response: mapControlError(c, error) } as const;
    }
    return { session } as const;
  };
  const surface: ControlSurfaceDeps = { homeStore: deps.controlV2.homeStore, briefStore: deps.controlV2.briefStore };

  app.post(CONTROL_READ_CONTEXT_PATH, async (c) => {
    const authorized = requireTool(c, "read_context");
    if ("response" in authorized) return authorized.response;
    const parsed = await readJson(c, readContextInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json(await handleReadContext(authorized.session, parsed.data, surface));
  });

  app.post(CONTROL_SEARCH_MISSIONS_PATH, async (c) => {
    const authorized = requireTool(c, "search_missions");
    if ("response" in authorized) return authorized.response;
    const parsed = await readJson(c, searchMissionsInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json(handleSearchMissions(authorized.session, parsed.data, surface));
  });

  app.post(CONTROL_PROPOSE_LAUNCH_PATH, async (c) => {
    const authorized = requireTool(c, "propose_launch");
    if ("response" in authorized) return authorized.response;
    const parsed = await readJson(c, proposeLaunchInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json(await deps.controlV2.orchestration.proposeLaunch(authorized.session, parsed.data));
  });

  app.post(CONTROL_DELEGATE_PATH, async (c) => {
    const authorized = requireTool(c, "delegate");
    if ("response" in authorized) return authorized.response;
    const parsed = await readJson(c, delegateInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json(await deps.controlV2.orchestration.delegate(authorized.session, parsed.data));
  });

  app.post(CONTROL_ASK_HUMAN_PATH, async (c) => {
    const authorized = requireTool(c, "ask_human");
    if ("response" in authorized) return authorized.response;
    const parsed = await readJson(c, askHumanInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json(await deps.controlV2.orchestration.askHuman(authorized.session, parsed.data));
  });

  app.all(CONTROL_MCP_PATH, async (c) => deps.controlV2.mcp.handle(c.req.param("missionId") ?? "", c.req.raw));
  app.all(CONTEXT_MCP_PATH, async (c) => deps.controlV2.mcp.handle(c.req.param("missionId") ?? "", c.req.raw));

  // -------------------------------------------------------------- Evolution
  app.get("/api/v2/evolutions", (c) =>
    c.json({ evolutions: deps.evolution.listEvolutions(c.req.query("missionId") ?? undefined) }));

  app.get("/api/evolutions/events", async (c) => {
    c.header("Cache-Control", "no-cache");
    c.header("Connection", "keep-alive");
    return streamSSE(c, async (stream) => {
      let closed = false;
      let chain: Promise<void> = Promise.resolve();
      const unsubscribe = deps.evolutionBus.subscribe((event) => {
        if (closed) return;
        chain = chain.then(() => stream.writeSSE({ event: "evolution-event", data: JSON.stringify(event) })).catch(() => undefined);
      });
      stream.onAbort(() => { closed = true; unsubscribe(); });
      try {
        await stream.writeSSE({ event: "evolution-ready", data: JSON.stringify({ status: "ok" as const }) });
        while (!closed) await new Promise((resolve) => setTimeout(resolve, 1_000));
      } catch {
        // Client disconnected.
      } finally {
        closed = true;
        unsubscribe();
        await chain.catch(() => undefined);
      }
    });
  });

  app.post("/api/v2/evolutions/:evolutionId/revert", async (c) => {
    const unauthorized = requireControl(c, deps.controlToken);
    if (unauthorized !== null) return unauthorized;
    const parsed = await readJsonOrDefault(c, evolutionRevertInputSchema, {});
    if (!parsed.ok) return parsed.response;
    return c.json({
      evolution: await deps.evolution.revert(c.req.param("evolutionId"), {
        reason: parsed.data.reason ?? "you reverted this evolution from the Evolution Timeline",
      }),
    });
  });

  // --------------------------------------------------------------- Onboarding
  const catalogHandler = async (c: Context) => {
    const unauthorized = requireControl(c, deps.controlToken);
    if (unauthorized !== null) return unauthorized;
    const parsedSource = historySourceSchema.safeParse(c.req.query("source"));
    if (!parsedSource.success) {
      return jsonError(c, 400, "validation_error", "Query parameter `source` must be claude or codex");
    }
    return c.json({ catalog: await deps.onboarding.catalog(parsedSource.data, c.req.query("consent") === "true") });
  };
  const scanHandler = async (c: Context) => {
    const unauthorized = requireControl(c, deps.controlToken);
    if (unauthorized !== null) return unauthorized;
    const parsed = await readJson(c, historyScanInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ scan: await deps.onboarding.scan(parsed.data) });
  };
  const importHandler = async (c: Context) => {
    const unauthorized = requireControl(c, deps.controlToken);
    if (unauthorized !== null) return unauthorized;
    const parsed = await readJson(c, historyImportInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json(await deps.onboarding.import(parsed.data));
  };
  app.get("/api/onboarding/sources", catalogHandler);
  app.post("/api/onboarding/scan", scanHandler);
  app.post("/api/onboarding/import", importHandler);

  return app;
}

/** The tool guard, kept next to the routes that use it. */
function assertTool(
  auth: ControlSessionAuthV2,
  session: ControlSessionV2,
  tool: "read_context" | "search_missions" | "propose_launch" | "delegate" | "ask_human",
): void {
  if (auth.isFenced(session.token) || session.fenced) throw new ControlSessionFencedError(session.missionId);
  if (!session.allowedTools.includes(tool)) throw new ControlToolForbiddenError(tool);
}

function mapControlError(c: Context, error: unknown): Response {
  if (error instanceof ControlSessionFencedError) return jsonError(c, 409, "session_fenced", error.message);
  if (error instanceof ControlToolForbiddenError) return jsonError(c, 403, "control_tool_forbidden", error.message);
  return jsonError(c, 403, "control_forbidden", error instanceof Error ? error.message : String(error));
}

interface MappedError { status: 400 | 401 | 403 | 404 | 409 | 500 | 503; code: string }

/** Every authoritative rejection a route can raise, mapped once. */
function mapError(error: unknown): MappedError | null {
  const table: Array<[new (...args: never[]) => Error, MappedError]> = [
    [ProjectNotFoundError, { status: 404, code: "project_not_found" }],
    [AgentNotFoundError, { status: 404, code: "agent_not_found" }],
    [SquadNotFoundError, { status: 404, code: "squad_not_found" }],
    [HomeDocumentNotFoundError, { status: 404, code: "home_document_not_found" }],
    [MissionV2NotFoundError, { status: 404, code: "mission_not_found" }],
    [IntakeNotFoundError, { status: 404, code: "intake_not_found" }],
    [EvolutionNotFoundError, { status: 404, code: "evolution_not_found" }],
    [PermissionRequestNotPendingError, { status: 404, code: "permission_request_not_pending" }],
    [MissionBriefNotFoundError, { status: 404, code: "mission_brief_not_found" }],
    [HistoryRootUnavailableError, { status: 404, code: "history_root_unavailable" }],
    [MissionV2StateError, { status: 409, code: "invalid_mission_state" }],
    [PrimaryCheckoutDirtyError, { status: 409, code: "primary_checkout_dirty" }],
    [ControlSessionFencedError, { status: 409, code: "session_fenced" }],
    [DocumentConflictError, { status: 409, code: "document_conflict" }],
    [AgentExistsError, { status: 409, code: "agent_exists" }],
    [AgentInUseError, { status: 409, code: "agent_in_use" }],
    [SquadInUseError, { status: 409, code: "squad_in_use" }],
    [EvolutionNotRevertibleError, { status: 409, code: "evolution_not_revertible" }],
    [MissionBriefCasConflictError, { status: 409, code: "mission_brief_conflict" }],
    [ControlTargetNotFoundError, { status: 404, code: "context_target_not_found" }],
    [ControlScopeViolationError, { status: 403, code: "control_scope_violation" }],
    [ControlToolForbiddenError, { status: 403, code: "control_tool_forbidden" }],
    [HomeContextReadError, { status: 403, code: "home_repo_unsafe_read" }],
    [HistoryScanDisabledError, { status: 403, code: "history_scan_disabled" }],
    [HistoryConsentRequiredError, { status: 403, code: "history_consent_required" }],
    [HistoryTranscriptNotAllowedError, { status: 403, code: "history_transcript_not_allowed" }],
    [HistorySelectionRequiredError, { status: 400, code: "history_selection_required" }],
    [HistoryImportRejectedError, { status: 400, code: "history_import_rejected" }],
    [InvalidDocumentError, { status: 400, code: "invalid_document" }],
    [ProjectPathNotRepositoryError, { status: 400, code: "project_not_repository" }],
    [ProjectPathConflictError, { status: 400, code: "project_path_conflict" }],
    [ExternalSkillsPathConflictError, { status: 400, code: "external_skills_path_conflict" }],
    [HomeRepoSymlinkEscapeError, { status: 400, code: "home_repo_unsafe_write" }],
    [EvolutionTargetNotFoundError, { status: 400, code: "evolution_target_not_found" }],
    [HarnessUnavailableError, { status: 400, code: "harness_unavailable" }],
  ];
  for (const [type, mapped] of table) if (error instanceof type) return mapped;
  return null;
}

