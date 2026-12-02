import { randomUUID } from "node:crypto";
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { z } from "zod";
import {
  addMissionPinInputSchema,
  agentInputSchema,
  approveMissionPlanInputSchema,
  duplicateAgentInputSchema,
  editMissionPlanInputSchema,
  evolutionRevertInputSchema,
  EvolutionGuardrailError,
  historyImportInputSchema,
  historyScanInputSchema,
  historySourceSchema,
  InvalidMissionTransitionError,
  keepMissionBranchInputSchema,
  mergeMissionInputSchema,
  missionCompleteInputSchema,
  missionIntegrateInputSchema,
  missionPolishInputSchema,
  missionVerifyInputSchema,
  openExternalInputSchema,
  permissionDecisionInputSchema,
  prHandoffInputSchema,
  workerMessageInputSchema,
  workerRunControlInputSchema,
  rejectMissionPlanInputSchema,
  isTerminalMissionEventType,
  isTerminalMissionState,
  missionFollowUpInputSchema,
  registerProjectInputSchema,
  setAgentLockedInputSchema,
  setHabitLockedInputSchema,
  setProjectNoteLockedInputSchema,
  squadInputSchema,
  updateProjectBindingInputSchema,
  startMissionInputSchema,
  updateAgentInputSchema,
  updateMissionPinInputSchema,
  updateSquadInputSchema,
  type ApiErrorBody,
  type HarnessDescriptor,
  type MissionEvent,
} from "@kuro/core";
import { DEFAULT_ALLOWED_ORIGINS } from "./paths.ts";
import type { MissionEventBus } from "./eventBus.ts";
import {
  AgentExistsError,
  AgentInUseError,
  AgentNotFoundError,
  DocumentConflictError,
  DocumentDirtyError,
  EvolutionRevertConflictError,
  ExternalSkillsPathConflictError,
  HabitExistsError,
  HabitNotFoundError,
  HomeRepoSymlinkEscapeError,
  ProjectNotFoundError,
  ProjectNoteNotFoundError,
  ProjectPathConflictError,
  ProjectPathNotRepositoryError,
  ProjectSquadInvalidError,
  SquadExistsError,
  SquadInUseError,
  SquadNotFoundError,
  UnknownAgentError,
  UnknownSquadError,
  type HomeRepo,
} from "./homeRepo.ts";
import { InvalidDocumentError } from "./documents.ts";
import {
  COMMANDER_MCP_PATH,
  type CommanderMcpEndpoint,
} from "./commander/mcp.ts";
import {
  ChangeSetNotFoundError,
  CommanderScopeError,
  WorkerRunNotFoundError,
} from "./commander/dispatch.ts";
import type { MissionDeliveryService } from "./commander/delivery.ts";
import {
  PermissionRequestAlreadyDecidedError,
  PermissionRequestNotFoundError,
  type PermissionGateService,
} from "./commander/permissions.ts";
import {
  WorkerRunNotInterruptibleError,
  UnsupportedHarnessCapabilityError,
  type WorkerInterventionService,
} from "./commander/intervention.ts";
import {
  IntegrationUnavailableError,
  MissionBusyError,
  MissionPlanNotFoundError,
  MissionStateError,
  PlanValidationError,
  PrimaryCheckoutDirtyError,
  PrimaryMergeConflictError,
  ReviewerPermissionError,
} from "./commander/errors.ts";
import { EvolutionNotFoundError, type EvolutionService } from "./evolution.ts";
import type { DreamService } from "./dream.ts";
import {
  HistoryConsentRequiredError,
  HistoryImportRejectedError,
  HistoryRootUnavailableError,
  HistoryScanDisabledError,
  HistorySelectionRequiredError,
  HistoryTranscriptNotAllowedError,
  type HistoryScanService,
} from "./historyScan.ts";
import type { EvolutionEventBus } from "./eventBus.ts";
import type { MissionPlanService } from "./commander/plan.ts";
import type { ContinuityRunner } from "./continuityRunner.ts";
import {
  MissionInFlightError,
  MissionNotFoundError,
  MissionTurnInProgressError,
} from "./continuityRunner.ts";
import type { MissionRunner } from "./missionRunner.ts";
import {
  DaemonShuttingDownError,
  HarnessUnavailableError,
  UnsupportedSquadError,
} from "./missionRunner.ts";
import { EvolutionNotRevertibleError, type RuntimeStore } from "./store.ts";
import { ExternalLaunchError } from "./externalLauncher.ts";
import { ExternalPathUnsafeError, type WorkbenchService } from "./workbench.ts";

export interface HttpDependencies {
  homeRepo: HomeRepo;
  store: RuntimeStore;
  runner: MissionRunner;
  continuity: ContinuityRunner;
  plans: MissionPlanService;
  delivery: MissionDeliveryService;
  commander: CommanderMcpEndpoint;
  permissions: PermissionGateService;
  interventions: WorkerInterventionService;
  /** Workbench read models and safe external-open actions. */
  workbench: WorkbenchService;
  /** Post-Mission reflection, the Evolution Timeline, and its rollback. */
  evolution: EvolutionService;
  /** Live Evolution events for the Desktop micro-notice. */
  evolutionBus: EvolutionEventBus;
  /** Slow-cadence idle Dream consolidation (Issue #10). */
  dream: DreamService;
  /** Explicitly opt-in local history-scan onboarding (Issue #10). */
  onboarding: HistoryScanService;
  descriptors: readonly HarnessDescriptor[];
  bus: MissionEventBus;
  stateDbPath: string;
  /**
   * Bearer token a HUMAN caller must present on the control endpoints (permission
   * decisions and Worker Run messages). A Commander token, a permission-prompt
   * token, or a missing/malformed header is refused with `401`.
   */
  controlToken: string;
  /** Desktop origins trusted for browser-originated calls (default on ports 1420). */
  allowedOrigins?: readonly string[];
}

/**
 * Local HTTP/SSE surface (ADR-0002). Every request body is Zod-validated before
 * it can touch the Home Repo or the runtime store.
 */
export function createHttpApp(deps: HttpDependencies): Hono {
  const app = new Hono();

  const allowedOrigins = new Set(
    (deps.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS).map(normalizeOrigin),
  );

  // DNS-rebinding defence: a browser page served from `evil.example` can point
  // that name at 127.0.0.1, and an "originless" simple GET then carries
  // `Host: evil.example`. Rejecting any non-loopback Host closes that hole for
  // every route, including the Commander MCP endpoint.
  app.use("*", async (c, next) => {
    if (!isLoopbackHost(c.req.header("host"))) {
      return jsonError(
        c,
        403,
        "forbidden_host",
        `Requests with non-loopback Host ${c.req.header("host") ?? "(missing)"} are rejected`,
      );
    }
    return next();
  });

  // Browser-originated calls are only trusted from the Desktop app's own
  // origins. A hostile page — including one on an unrelated loopback port —
  // could otherwise POST a `setupHook` (which runs with local developer
  // privileges) or mutate Mission state on `127.0.0.1`. Requests without an
  // `Origin` header (CLI, native desktop app, tests) are unaffected, and an
  // allowed preflight is answered with exactly that origin echoed back.
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    const allowed = origin !== undefined && allowedOrigins.has(normalizeOrigin(origin));
    if (origin !== undefined && !allowed) {
      return jsonError(
        c,
        403,
        "forbidden_origin",
        `Requests from untrusted Origin ${origin} are rejected`,
      );
    }
    if (allowed) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
      c.header(
        "Access-Control-Allow-Methods",
        "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      );
      c.header(
        "Access-Control-Allow-Headers",
        c.req.header("access-control-request-headers") ??
          "content-type, authorization, if-match",
      );
      c.header("Access-Control-Max-Age", "600");
    }
    if (c.req.method.toUpperCase() === "OPTIONS") {
      return c.body(null, 204);
    }
    return next();
  });

  app.onError((error, c) => {
    if (error instanceof ProjectNotFoundError) {
      return jsonError(c, 404, "project_not_found", error.message);
    }
    if (error instanceof AgentNotFoundError) {
      return jsonError(c, 404, "agent_not_found", error.message);
    }
    if (error instanceof SquadNotFoundError) {
      return jsonError(c, 404, "squad_not_found", error.message);
    }
    if (error instanceof HabitNotFoundError) {
      return jsonError(c, 404, "habit_not_found", error.message);
    }
    if (error instanceof EvolutionNotFoundError) {
      return jsonError(c, 404, "evolution_not_found", error.message);
    }
    if (error instanceof EvolutionGuardrailError) {
      return jsonError(c, 409, "evolution_guardrail", error.message);
    }
    if (error instanceof EvolutionRevertConflictError) {
      return jsonError(c, 409, "evolution_revert_conflict", error.message);
    }
    if (error instanceof EvolutionNotRevertibleError) {
      return jsonError(c, 409, "evolution_not_revertible", error.message);
    }
    if (error instanceof HabitExistsError) {
      return jsonError(c, 409, "habit_exists", error.message);
    }
    if (error instanceof HistoryScanDisabledError) {
      return jsonError(c, 403, "history_scan_disabled", error.message);
    }
    if (error instanceof HistoryConsentRequiredError) {
      return jsonError(c, 403, "history_consent_required", error.message);
    }
    if (error instanceof HistoryRootUnavailableError) {
      return jsonError(c, 404, "history_root_unavailable", error.message);
    }
    if (error instanceof HistorySelectionRequiredError) {
      return jsonError(c, 400, "history_selection_required", error.message);
    }
    if (error instanceof HistoryTranscriptNotAllowedError) {
      return jsonError(c, 403, "history_transcript_not_allowed", error.message);
    }
    if (error instanceof HistoryImportRejectedError) {
      return jsonError(c, 400, "history_import_rejected", error.message);
    }
    if (error instanceof ProjectNoteNotFoundError) {
      return jsonError(c, 404, "project_note_not_found", error.message);
    }
    if (error instanceof DocumentConflictError) {
      return jsonError(c, 409, "document_conflict", error.message);
    }
    if (error instanceof DocumentDirtyError) {
      return jsonError(c, 409, "document_dirty", error.message);
    }
    if (error instanceof ExternalSkillsPathConflictError) {
      return jsonError(c, 400, "external_skills_path_conflict", error.message);
    }
    if (error instanceof AgentExistsError) {
      return jsonError(c, 409, "agent_exists", error.message);
    }
    if (error instanceof SquadExistsError) {
      return jsonError(c, 409, "squad_exists", error.message);
    }
    if (error instanceof AgentInUseError) {
      return jsonError(c, 409, "agent_in_use", error.message);
    }
    if (error instanceof SquadInUseError) {
      return jsonError(c, 409, "squad_in_use", error.message);
    }
    if (error instanceof InvalidDocumentError) {
      return jsonError(c, 400, "invalid_document", error.message);
    }
    if (error instanceof ProjectPathNotRepositoryError) {
      return jsonError(c, 400, "project_not_repository", error.message);
    }
    if (error instanceof ProjectPathConflictError) {
      return jsonError(c, 400, "project_path_conflict", error.message);
    }
    if (error instanceof HomeRepoSymlinkEscapeError) {
      return jsonError(c, 400, "home_repo_unsafe_write", error.message);
    }
    if (error instanceof ProjectSquadInvalidError) {
      return jsonError(c, 400, "project_squad_invalid", error.message);
    }
    if (error instanceof UnknownAgentError) {
      return jsonError(c, 400, "unknown_agent", error.message);
    }
    if (error instanceof UnknownSquadError) {
      return jsonError(c, 400, "unknown_squad", error.message);
    }
    if (error instanceof MissionStateError) {
      return jsonError(c, 409, "invalid_mission_state", error.message);
    }
    // A state machine rejection raised by the store (never by a route) is still
    // the caller's conflict, not an internal error.
    if (error instanceof InvalidMissionTransitionError) {
      return jsonError(c, 409, "invalid_mission_transition", error.message);
    }
    if (error instanceof MissionBusyError) {
      return jsonError(c, 409, "mission_busy", error.message);
    }
    if (error instanceof MissionPlanNotFoundError) {
      return jsonError(c, 409, "plan_not_found", error.message);
    }
    if (error instanceof ReviewerPermissionError) {
      return jsonError(c, 400, "reviewer_not_read_only", error.message);
    }
    if (error instanceof PlanValidationError) {
      return jsonError(c, 400, "invalid_plan", error.message);
    }
    if (error instanceof IntegrationUnavailableError) {
      return jsonError(c, 409, "integration_unavailable", error.message);
    }
    if (error instanceof PrimaryCheckoutDirtyError) {
      return jsonError(c, 409, "primary_checkout_dirty", error.message);
    }
    if (error instanceof PrimaryMergeConflictError) {
      return jsonError(c, 409, "primary_merge_conflict", error.message);
    }
    if (error instanceof CommanderScopeError) {
      return jsonError(c, 403, "commander_scope_violation", error.message);
    }
    if (error instanceof WorkerRunNotFoundError) {
      return jsonError(c, 404, "worker_run_not_found", error.message);
    }
    if (error instanceof WorkerRunNotInterruptibleError) {
      return jsonError(c, 409, "worker_run_not_interruptible", error.message);
    }
    if (error instanceof UnsupportedHarnessCapabilityError) {
      return jsonError(
        c,
        409,
        "unsupported_harness_capability",
        error.message,
      );
    }
    if (error instanceof ExternalPathUnsafeError) {
      return jsonError(c, 403, "unsafe_external_path", error.message);
    }
    if (error instanceof ExternalLaunchError) {
      return jsonError(c, 500, "external_launch_failed", error.message);
    }
    if (error instanceof PermissionRequestNotFoundError) {
      return jsonError(c, 404, "permission_request_not_found", error.message);
    }
    if (error instanceof PermissionRequestAlreadyDecidedError) {
      return jsonError(c, 409, "permission_request_decided", error.message);
    }
    if (error instanceof ChangeSetNotFoundError) {
      return jsonError(c, 404, "changeset_not_found", error.message);
    }
    if (error instanceof UnsupportedSquadError) {
      return jsonError(c, 400, "unsupported_squad", error.message);
    }
    if (error instanceof DaemonShuttingDownError) {
      return jsonError(c, 503, "daemon_shutting_down", error.message);
    }
    if (error instanceof MissionNotFoundError) {
      return jsonError(c, 404, "mission_not_found", error.message);
    }
    if (
      error instanceof MissionInFlightError ||
      error instanceof MissionTurnInProgressError
    ) {
      return jsonError(c, 409, "mission_in_flight", error.message);
    }
    if (error instanceof HarnessUnavailableError) {
      return jsonError(c, 400, "harness_unavailable", error.message);
    }
    return jsonError(
      c,
      500,
      "internal_error",
      error instanceof Error ? error.message : String(error),
    );
  });

  app.get("/health", async (c) => {
    return c.json({
      status: "ok" as const,
      homeRepoPath: deps.homeRepo.path,
      homeHeadCommit: await deps.homeRepo.headCommit(),
      stateDbPath: deps.stateDbPath,
    });
  });

  app.get("/api/home-repo", async (c) => {
    return c.json(await deps.homeRepo.snapshot());
  });

  app.get("/api/habits", async (c) => {
    return c.json({ habits: await deps.homeRepo.listHabits() });
  });

  app.patch("/api/habits/:habitId", async (c) => {
    const parsed = await readJson(c, setHabitLockedInputSchema);
    if (!parsed.ok) return parsed.response;
    const habit = await deps.homeRepo.setHabitLocked(
      c.req.param("habitId"),
      parsed.data.locked,
      parsed.data.expectedRevision,
    );
    return c.json({ habit });
  });

  app.get("/api/agents", async (c) => {
    return c.json({ agents: await deps.homeRepo.listAgents() });
  });

  app.post("/api/agents", async (c) => {
    const parsed = await readJson(c, agentInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ agent: await deps.homeRepo.createAgent(parsed.data) }, 201);
  });

  app.get("/api/agents/:agentId", async (c) => {
    const agent = await deps.homeRepo.findAgent(c.req.param("agentId"));
    if (!agent) {
      return jsonError(
        c,
        404,
        "agent_not_found",
        `Agent not found in Home Repo: ${c.req.param("agentId")}`,
      );
    }
    return c.json({ agent });
  });

  app.put("/api/agents/:agentId", async (c) => {
    const parsed = await readJson(c, updateAgentInputSchema);
    if (!parsed.ok) return parsed.response;
    const agent = await deps.homeRepo.updateAgent(
      c.req.param("agentId"),
      parsed.data,
    );
    return c.json({ agent });
  });

  app.delete("/api/agents/:agentId", async (c) => {
    await deps.homeRepo.deleteAgent(
      c.req.param("agentId"),
      expectedRevisionFromRequest(c),
    );
    return c.json({ removed: true as const });
  });

  app.post("/api/agents/:agentId/duplicate", async (c) => {
    const parsed = await readJsonOrDefault(c, duplicateAgentInputSchema, {});
    if (!parsed.ok) return parsed.response;
    const agent = await deps.homeRepo.duplicateAgent(
      c.req.param("agentId"),
      parsed.data,
    );
    return c.json({ agent }, 201);
  });

  // A lock toggle is a KNOWLEDGE-document mutation, exactly like
  // `PATCH /api/habits/:habitId`: it needs no human control token, because it
  // changes no execution authority. Keeping the two consistent means the
  // Desktop can offer both from the same session state.
  app.patch("/api/agents/:agentId/lock", async (c) => {
    const parsed = await readJson(c, setAgentLockedInputSchema);
    if (!parsed.ok) return parsed.response;
    const agent = await deps.homeRepo.setAgentLocked(
      c.req.param("agentId"),
      parsed.data.locked,
      parsed.data.expectedRevision,
    );
    return c.json({ agent });
  });

  app.get("/api/squads", async (c) => {
    return c.json({ squads: await deps.homeRepo.listSquads() });
  });

  app.post("/api/squads", async (c) => {
    const parsed = await readJson(c, squadInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ squad: await deps.homeRepo.createSquad(parsed.data) }, 201);
  });

  app.get("/api/squads/:squadId", async (c) => {
    const squad = await deps.homeRepo.findSquad(c.req.param("squadId"));
    if (!squad) {
      return jsonError(
        c,
        404,
        "squad_not_found",
        `Squad not found in Home Repo: ${c.req.param("squadId")}`,
      );
    }
    return c.json({ squad });
  });

  app.put("/api/squads/:squadId", async (c) => {
    const parsed = await readJson(c, updateSquadInputSchema);
    if (!parsed.ok) return parsed.response;
    const squad = await deps.homeRepo.updateSquad(
      c.req.param("squadId"),
      parsed.data,
    );
    return c.json({ squad });
  });

  app.delete("/api/squads/:squadId", async (c) => {
    await deps.homeRepo.deleteSquad(
      c.req.param("squadId"),
      expectedRevisionFromRequest(c),
    );
    return c.json({ removed: true as const });
  });

  app.get("/api/skills", async (c) => {
    const discovery = await deps.homeRepo.discoverSkills();
    return c.json({
      skills: discovery.skills,
      externalSkillsDirs: [...deps.homeRepo.externalSkillsDirs],
      externalSkillCount: discovery.externalSkillCount,
    });
  });

  app.get("/api/projects/:projectId/notes", async (c) => {
    const project = await deps.homeRepo.findProject(c.req.param("projectId"));
    if (!project) {
      return jsonError(
        c,
        404,
        "project_not_found",
        `Project not found: ${c.req.param("projectId")}`,
      );
    }
    return c.json({ notes: await deps.homeRepo.listProjectNotes(project) });
  });

  app.patch("/api/projects/:projectId/notes/:noteId{.+}", async (c) => {
    const parsed = await readJson(c, setProjectNoteLockedInputSchema);
    if (!parsed.ok) return parsed.response;
    // The note id is a POSIX relative path that keeps its `.md` extension
    // (`notes/arch.md`, `.md`, `..md`), encoded segment-by-segment by the
    // Desktop client. Hono decodes the path parameter once, so the value matched
    // here is exactly the discovered `ProjectNoteDocument.id`.
    const note = await deps.homeRepo.setProjectNoteLocked(
      c.req.param("projectId"),
      c.req.param("noteId"),
      parsed.data.locked,
      parsed.data.expectedRevision,
    );
    return c.json({ note });
  });

  app.patch("/api/projects/:projectId", async (c) => {
    const parsed = await readJson(c, updateProjectBindingInputSchema);
    if (!parsed.ok) return parsed.response;
    const project = await deps.homeRepo.updateProjectBinding(
      c.req.param("projectId"),
      parsed.data,
    );
    return c.json(project);
  });

  app.get("/api/harnesses", (c) => {
    return c.json({ harnesses: [...deps.descriptors] });
  });

  app.get("/api/projects", async (c) => {
    return c.json({ projects: await deps.homeRepo.listProjects() });
  });

  app.post("/api/projects", async (c) => {
    const parsed = await readJson(c, registerProjectInputSchema);
    if (!parsed.ok) return parsed.response;
    const { project } = await deps.homeRepo.registerProject(parsed.data);
    return c.json(project, 201);
  });

  app.get("/api/projects/:projectId", async (c) => {
    const project = await deps.homeRepo.findProject(c.req.param("projectId"));
    if (!project) {
      return jsonError(
        c,
        404,
        "project_not_found",
        `Project not found: ${c.req.param("projectId")}`,
      );
    }
    return c.json(project);
  });

  app.get("/api/missions", (c) => {
    return c.json({ missions: deps.store.listMissions(c.req.query("projectId")) });
  });

  app.post("/api/missions", async (c) => {
    const parsed = await readJson(c, startMissionInputSchema);
    if (!parsed.ok) return parsed.response;
    const mission = await deps.runner.start(parsed.data);
    return c.json({ mission }, 202);
  });

  app.get("/api/missions/:missionId", (c) => {
    const missionId = c.req.param("missionId");
    const detail = deps.store.getMissionDetail(missionId);
    if (!detail) {
      return jsonError(c, 404, "mission_not_found", `Mission not found: ${missionId}`);
    }
    return c.json(detail);
  });

  const withMission = (
    c: Context,
    handler: (missionId: string) => Response | Promise<Response>,
  ): Response | Promise<Response> => {
    const missionId = c.req.param("missionId") ?? "";
    if (!missionId || !deps.store.getMission(missionId)) {
      return jsonError(
        c,
        404,
        "mission_not_found",
        `Mission not found: ${missionId}`,
      );
    }
    return handler(missionId);
  };

  /**
   * Authenticates a human control call. Only the Daemon's own control token is
   * accepted, compared in constant time; a Harness-held Commander or permission
   * -prompt token can never decide an authorization or message a Worker Run.
   */
  const requireControl = (c: Context): Response | null => {
    const header = c.req.header("authorization") ?? null;
    const match = header === null ? null : /^Bearer\s+(\S+)$/i.exec(header.trim());
    const presented = match?.[1];
    const expected = Buffer.from(deps.controlToken, "utf8");
    const actual =
      presented === undefined ? null : Buffer.from(presented, "utf8");
    if (
      actual === null ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      return jsonError(
        c,
        401,
        "unauthorized",
        "Human control endpoints require Authorization: Bearer <control token>",
      );
    }
    return null;
  };

  // The Mission-scoped Commander MCP endpoint (ADR-0007). A Leader Session is
  // wired to exactly this path, so every tool call is scoped by the URL.
  app.all(COMMANDER_MCP_PATH, async (c) => {
    return deps.commander.handle(c.req.param("missionId"), c.req.raw);
  });

  // The per-Worker-Run permission-prompt MCP endpoint. The path token is minted
  // for exactly one run and released when that run settles.
  app.all("/mcp/permission-prompts/:token", async (c) => {
    return deps.permissions.handlePromptRequest(
      c.req.param("token"),
      c.req.raw,
    );
  });

  app.get("/api/projects/:projectId/file-overlaps", async (c) => {
    const projectId = c.req.param("projectId");
    const project = await deps.homeRepo.findProject(projectId);
    if (!project) {
      return jsonError(
        c,
        404,
        "project_not_found",
        `Project not found: ${projectId}`,
      );
    }
    return c.json({
      projectId,
      overlaps: deps.workbench.projectFileOverlaps(projectId),
    });
  });

  /**
   * The Leader-turn settlement boundary. A Commander tool call can move the
   * Mission into a terminal state mid-turn, so a client must wait for
   * `active: false` before reading the final assistant turn or Token usage.
   */
  app.get("/api/missions/:missionId/leader", (c) =>
    withMission(c, (missionId) =>
      c.json({
        missionId,
        active:
          deps.runner.isTurnInFlight(missionId) ||
          deps.continuity.isTurnInFlight(missionId),
      }),
    ),
  );

  app.get("/api/missions/:missionId/token-usage", (c) =>
    withMission(c, (missionId) =>
      c.json(deps.workbench.missionTokenUsage(missionId)),
    ),
  );

  app.get("/api/missions/:missionId/integration/diff", (c) =>
    withMission(c, async (missionId) =>
      c.json(await deps.workbench.integrationDiff(missionId)),
    ),
  );

  // The Acceptance Boundary may hand the Integration worktree to a local editor
  // or terminal. The body names only the target: the path is the Daemon's own.
  app.post("/api/missions/:missionId/open", (c) => {
    const unauthorized = requireControl(c);
    if (unauthorized !== null) return unauthorized;
    return withMission(c, async (missionId) => {
      const parsed = await readJson(c, openExternalInputSchema);
      if (!parsed.ok) return parsed.response;
      return c.json(
        await deps.workbench.openExternal(missionId, parsed.data.target),
      );
    });
  });

  // Human pause/cancel of one in-flight Worker Run. Both are control actions:
  // a Harness-held token can never stop another Agent's attempt.
  app.post(
    "/api/missions/:missionId/worker-runs/:workerRunId/control",
    (c) => {
      const unauthorized = requireControl(c);
      if (unauthorized !== null) return unauthorized;
      return withMission(c, async (missionId) => {
        const parsed = await readJson(c, workerRunControlInputSchema);
        if (!parsed.ok) return parsed.response;
        return c.json(
          await deps.interventions.control(
            missionId,
            c.req.param("workerRunId"),
            parsed.data,
          ),
        );
      });
    },
  );

  app.get("/api/missions/:missionId/worker-runs", (c) =>
    withMission(c, (missionId) =>
      c.json({ workerRuns: deps.store.listWorkerRuns(missionId) }),
    ),
  );

  app.get("/api/missions/:missionId/changesets", (c) =>
    withMission(c, (missionId) =>
      c.json({ changeSets: deps.store.listChangeSets(missionId) }),
    ),
  );

  app.get("/api/missions/:missionId/changesets/:changeSetId", (c) =>
    withMission(c, (missionId) => {
      const changeSet = deps.store.getChangeSet(
        missionId,
        c.req.param("changeSetId"),
      );
      if (!changeSet) {
        return jsonError(c, 404, "changeset_not_found", "ChangeSet not found");
      }
      return c.json({ changeSet });
    }),
  );

  app.get("/api/missions/:missionId/worker-runs/:workerRunId/diff", (c) =>
    withMission(c, async (missionId) =>
      c.json(
        await deps.workbench.workerRunDiff(
          missionId,
          c.req.param("workerRunId"),
        ),
      ),
    ),
  );

  app.get("/api/missions/:missionId/worker-runs/:workerRunId/changeset", (c) =>
    withMission(c, (missionId) => {
      const workerRun = deps.store.getWorkerRun(c.req.param("workerRunId"));
      if (!workerRun || workerRun.missionId !== missionId) {
        return jsonError(c, 404, "worker_run_not_found", "Worker Run not found");
      }
      const changeSet = deps.store.getChangeSetByWorkerRun(workerRun.id);
      if (!changeSet) {
        return jsonError(c, 404, "changeset_not_found", "ChangeSet not found");
      }
      return c.json({ changeSet });
    }),
  );

  app.post("/api/missions/:missionId/worker-runs/:workerRunId/message", (c) => {
    const unauthorized = requireControl(c);
    if (unauthorized !== null) return unauthorized;
    return withMission(c, async (missionId) => {
      const parsed = await readJson(c, workerMessageInputSchema);
      if (!parsed.ok) return parsed.response;
      if (parsed.data.workerRunId !== c.req.param("workerRunId")) {
        return jsonError(
          c,
          400,
          "validation_error",
          "The Worker Run in the body must match the one in the path",
        );
      }
      const result = await deps.interventions.interject(
        missionId,
        parsed.data.workerRunId,
        parsed.data.message,
      );
      return c.json(result, 202);
    });
  });

  app.get("/api/missions/:missionId/interventions", (c) =>
    withMission(c, (missionId) =>
      c.json({
        interventions: deps.store.listHumanInterventions(missionId),
      }),
    ),
  );

  app.get("/api/missions/:missionId/permission-requests", (c) =>
    withMission(c, (missionId) => {
      const workerRunId = c.req.query("workerRunId");
      return c.json({
        requests: deps.permissions.list(missionId, workerRunId),
      });
    }),
  );

  app.post(
    "/api/missions/:missionId/permission-requests/:requestId/decision",
    (c) => {
      const unauthorized = requireControl(c);
      if (unauthorized !== null) return unauthorized;
      return withMission(c, async (missionId) => {
        const parsed = await readJson(c, permissionDecisionInputSchema);
        if (!parsed.ok) return parsed.response;
        const request = deps.permissions.decide(
          missionId,
          c.req.param("requestId"),
          parsed.data.decision,
          parsed.data.note ?? null,
        );
        return c.json({ request });
      });
    },
  );

  app.get("/api/missions/:missionId/friction", (c) =>
    withMission(c, (missionId) =>
      c.json({ friction: deps.store.listFriction(missionId) }),
    ),
  );

  app.get("/api/missions/:missionId/turns", (c) =>
    withMission(c, (missionId) =>
      c.json({ turns: deps.store.listMissionTurns(missionId) }),
    ),
  );

  app.post("/api/missions/:missionId/turns", async (c) => {
    const parsed = await readJson(c, missionFollowUpInputSchema);
    if (!parsed.ok) return parsed.response;
    const result = await deps.continuity.followUp(
      c.req.param("missionId"),
      parsed.data,
    );
    return c.json(result);
  });

  app.get("/api/missions/:missionId/brief", (c) =>
    withMission(c, (missionId) =>
      c.json({ brief: deps.store.getMissionBrief(missionId) }),
    ),
  );

  app.get("/api/missions/:missionId/pins", (c) =>
    withMission(c, (missionId) =>
      c.json({ pins: deps.store.listMissionPins(missionId) }),
    ),
  );

  app.post("/api/missions/:missionId/pins", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJson(c, addMissionPinInputSchema);
      if (!parsed.ok) return parsed.response;
      const pin = deps.store.addMissionPin({
        id: randomUUID(),
        missionId,
        text: parsed.data.text,
        origin: "manual",
        locked: parsed.data.locked ?? false,
      });
      return c.json({ pin }, 201);
    }),
  );

  app.patch("/api/missions/:missionId/pins/:pinId", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJson(c, updateMissionPinInputSchema);
      if (!parsed.ok) return parsed.response;
      const pin = deps.store.setMissionPinLocked(
        missionId,
        c.req.param("pinId"),
        parsed.data.locked,
      );
      if (!pin) {
        return jsonError(c, 404, "pin_not_found", "Mission Pin not found");
      }
      return c.json({ pin });
    }),
  );

  app.delete("/api/missions/:missionId/pins/:pinId", (c) =>
    withMission(c, (missionId) => {
      const removed = deps.store.removeMissionPin(
        missionId,
        c.req.param("pinId"),
      );
      if (!removed) {
        return jsonError(c, 404, "pin_not_found", "Mission Pin not found");
      }
      return c.json({ removed: true });
    }),
  );

  app.get("/api/missions/:missionId/handoff-packets", (c) =>
    withMission(c, (missionId) =>
      c.json({
        handoffPackets: deps.store.listHandoffPackets(missionId),
      }),
    ),
  );

  app.get("/api/missions/:missionId/context-snapshots", (c) =>
    withMission(c, (missionId) =>
      c.json({ snapshots: deps.store.listContextSnapshots(missionId) }),
    ),
  );

  app.get("/api/missions/:missionId/context-snapshots/:snapshotId", (c) =>
    withMission(c, (missionId) => {
      const snapshot = deps.store.getContextSnapshot(
        missionId,
        c.req.param("snapshotId"),
      );
      if (!snapshot) {
        return jsonError(
          c,
          404,
          "context_snapshot_not_found",
          "Context Snapshot not found",
        );
      }
      return c.json({ snapshot });
    }),
  );

  // ---------------------------------------------------------------------------
  // Plan approval boundary. The Leader proposes; the user decides.
  // ---------------------------------------------------------------------------

  app.get("/api/missions/:missionId/plans", (c) =>
    withMission(c, (missionId) =>
      c.json({
        plan: deps.store.latestMissionPlan(missionId),
        plans: deps.store.listMissionPlans(missionId),
      }),
    ),
  );

  // Singular alias for clients that address the pending plan directly.
  app.get("/api/missions/:missionId/plan", (c) =>
    withMission(c, (missionId) =>
      c.json({
        plan: deps.store.latestMissionPlan(missionId),
        plans: deps.store.listMissionPlans(missionId),
      }),
    ),
  );

  app.post("/api/missions/:missionId/plan/approve", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJsonOrDefault(c, approveMissionPlanInputSchema, {});
      if (!parsed.ok) return parsed.response;
      const result = deps.plans.approve(missionId, parsed.data.note);
      // A plan approved after its blocking plan_submit call timed out has no
      // waiting Leader, so the Daemon resumes the Leader Session itself.
      const resumed = result.decided
        ? false
        : deps.runner.resumePlanDecision(missionId);
      return c.json({
        mission: result.mission,
        plan: result.plan,
        decided: result.decided,
        resumed,
      });
    }),
  );

  app.post("/api/missions/:missionId/plan/reject", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJsonOrDefault(c, rejectMissionPlanInputSchema, {});
      if (!parsed.ok) return parsed.response;
      const result = deps.plans.reject(missionId, parsed.data.reason);
      // A rejection that arrives after plan_submit timed out still has to reach
      // the Leader, which must revise and resubmit through plan_submit.
      const resumed = result.decided
        ? false
        : deps.runner.resumePlanDecision(missionId);
      return c.json({
        mission: result.mission,
        plan: result.plan,
        decided: result.decided,
        resumed,
      });
    }),
  );

  const editPlan = (c: Context) =>
    withMission(c, async (missionId) => {
      const parsed = await readJson(c, editMissionPlanInputSchema);
      if (!parsed.ok) return parsed.response;
      const result = await deps.plans.edit(missionId, parsed.data);
      // An edit that arrives after plan_submit timed out still has to reach the
      // Leader, which reviews the revision and resubmits it.
      const resumed = result.decided
        ? false
        : deps.runner.resumePlanDecision(missionId);
      return c.json({
        mission: result.mission,
        plan: result.plan,
        decided: result.decided,
        resumed,
      });
    });
  app.put("/api/missions/:missionId/plan", editPlan);
  // POST is accepted too, so a simple form client can edit without PUT.
  app.post("/api/missions/:missionId/plan", editPlan);

  // ---------------------------------------------------------------------------
  // Review, integration, and the final acceptance boundary.
  // ---------------------------------------------------------------------------

  app.get("/api/missions/:missionId/reviews", (c) =>
    withMission(c, (missionId) =>
      c.json({ reviews: deps.store.listMissionReviews(missionId) }),
    ),
  );

  app.post("/api/missions/:missionId/verify", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJson(c, missionVerifyInputSchema);
      if (!parsed.ok) return parsed.response;
      return c.json(await deps.delivery.verify(missionId, parsed.data));
    }),
  );

  app.get("/api/missions/:missionId/integration", (c) =>
    withMission(c, (missionId) =>
      c.json({ integration: deps.store.getMissionIntegration(missionId) }),
    ),
  );

  app.post("/api/missions/:missionId/integrate", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJsonOrDefault(c, missionIntegrateInputSchema, {});
      if (!parsed.ok) return parsed.response;
      return c.json(await deps.delivery.integrate(missionId, parsed.data));
    }),
  );

  app.post("/api/missions/:missionId/complete", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJsonOrDefault(c, missionCompleteInputSchema, {});
      if (!parsed.ok) return parsed.response;
      return c.json(await deps.delivery.complete(missionId, parsed.data));
    }),
  );

  app.get("/api/missions/:missionId/acceptance", (c) =>
    withMission(c, async (missionId) =>
      c.json(await deps.delivery.acceptance(missionId)),
    ),
  );

  app.post("/api/missions/:missionId/acceptance/merge", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJsonOrDefault(c, mergeMissionInputSchema, {});
      if (!parsed.ok) return parsed.response;
      return c.json(
        await deps.delivery.accept(missionId, "merge", {
          ...(parsed.data.message ? { message: parsed.data.message } : {}),
          ...(parsed.data.expectedHeadCommit
            ? { expectedHeadCommit: parsed.data.expectedHeadCommit }
            : {}),
        }),
      );
    }),
  );

  app.post("/api/missions/:missionId/acceptance/keep-branch", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJsonOrDefault(c, keepMissionBranchInputSchema, {});
      if (!parsed.ok) return parsed.response;
      return c.json(
        await deps.delivery.accept(missionId, "keep_branch", {
          ...(parsed.data.note ? { note: parsed.data.note } : {}),
          ...(parsed.data.expectedHeadCommit
            ? { expectedHeadCommit: parsed.data.expectedHeadCommit }
            : {}),
        }),
      );
    }),
  );

  app.post("/api/missions/:missionId/acceptance/pr-handoff", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJsonOrDefault(c, prHandoffInputSchema, {});
      if (!parsed.ok) return parsed.response;
      return c.json(
        await deps.delivery.accept(missionId, "pr_handoff", {
          ...(parsed.data.title ? { title: parsed.data.title } : {}),
          ...(parsed.data.body ? { body: parsed.data.body } : {}),
          ...(parsed.data.expectedHeadCommit
            ? { expectedHeadCommit: parsed.data.expectedHeadCommit }
            : {}),
        }),
      );
    }),
  );

  app.post("/api/missions/:missionId/acceptance/polish", (c) =>
    withMission(c, async (missionId) => {
      const parsed = await readJson(c, missionPolishInputSchema);
      if (!parsed.ok) return parsed.response;
      const result = await deps.delivery.polish(missionId, parsed.data);
      return c.json(result, 202);
    }),
  );

  // ---------------------------------------------------------------------------
  // Evolution Timeline (ADR-0005)
  // ---------------------------------------------------------------------------

  app.get("/api/evolutions", (c) => {
    return c.json({
      evolutions: deps.evolution.listEvolutions(
        c.req.query("missionId") ?? undefined,
      ),
    });
  });

  app.get("/api/evolutions/events", async (c) => {
    c.header("Cache-Control", "no-cache");
    c.header("Connection", "keep-alive");
    return streamSSE(c, async (stream) => {
      let closed = false;
      let chain: Promise<void> = Promise.resolve();
      const unsubscribe = deps.evolutionBus.subscribe((event) => {
        if (closed) return;
        // Serialize live writes so the client observes one evolution at a time.
        chain = chain
          .then(() =>
            stream.writeSSE({
              event: "evolution-event",
              data: JSON.stringify(event),
            }),
          )
          .catch(() => undefined);
      });
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
      });
      try {
        await stream.writeSSE({
          event: "evolution-ready",
          data: JSON.stringify({ status: "ok" as const }),
        });
        while (!closed) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      } catch {
        // Client disconnected.
      } finally {
        closed = true;
        unsubscribe();
        await chain.catch(() => undefined);
      }
    });
  });

  app.get("/api/evolutions/:evolutionId", async (c) => {
    return c.json({
      inspection: await deps.evolution.inspectEvolution(
        c.req.param("evolutionId"),
      ),
    });
  });

  // A human decision: one-click `git revert` from the Timeline or the quiet
  // micro-notice. Rewriting Home Repo history is human authority (ADR-0012), so
  // a Commander or permission-prompt token can never trigger it.
  app.post("/api/evolutions/:evolutionId/revert", async (c) => {
    const unauthorized = requireControl(c);
    if (unauthorized !== null) return unauthorized;
    const parsed = await readJsonOrDefault(c, evolutionRevertInputSchema, {});
    if (!parsed.ok) return parsed.response;
    const evolution = await deps.evolution.revert(
      c.req.param("evolutionId"),
      {
        reason:
          parsed.data.reason ??
          "you reverted this evolution from the Evolution Timeline",
      },
    );
    return c.json({ evolution });
  });

  // ---------------------------------------------------------------------------
  // Idle Dream consolidation (slow cadence, Issue #10)
  // ---------------------------------------------------------------------------

  app.get("/api/dream", (c) => c.json({ dream: deps.dream.status() }));

  // An explicit human invocation. It still writes only the Home Repo, so it can
  // never block an active Mission; the control token makes it a human action.
  app.post("/api/dream/run", async (c) => {
    const unauthorized = requireControl(c);
    if (unauthorized !== null) return unauthorized;
    const result = await deps.dream.run({ force: true, triggeredBy: "manual" });
    return c.json({ dream: deps.dream.status(), result });
  });

  // ---------------------------------------------------------------------------
  // Opt-in local history-scan onboarding (Issue #10)
  // ---------------------------------------------------------------------------

  // METADATA ONLY. Discovery never reads a transcript, and it only runs because
  // the user opened the onboarding view and asked for this source.
  app.get("/api/onboarding/history", async (c) => {
    const unauthorized = requireControl(c);
    if (unauthorized !== null) return unauthorized;
    const parsedSource = historySourceSchema.safeParse(c.req.query("source"));
    if (!parsedSource.success) {
      return jsonError(
        c,
        400,
        "validation_error",
        "Query parameter `source` must be claude or codex",
      );
    }
    // Consent is a first-class query parameter, not merely a UI checkbox.
    const consent = c.req.query("consent") === "true";
    return c.json({
      catalog: await deps.onboarding.catalog(parsedSource.data, consent),
    });
  });

  // Reads and redacts ONLY the transcripts named in the body.
  app.post("/api/onboarding/history/scan", async (c) => {
    const unauthorized = requireControl(c);
    if (unauthorized !== null) return unauthorized;
    const parsed = await readJson(c, historyScanInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json({ scan: await deps.onboarding.scan(parsed.data) });
  });

  // A Home Repo write is human authority: the same control token as a revert.
  app.post("/api/onboarding/history/import", async (c) => {
    const unauthorized = requireControl(c);
    if (unauthorized !== null) return unauthorized;
    const parsed = await readJson(c, historyImportInputSchema);
    if (!parsed.ok) return parsed.response;
    return c.json(await deps.onboarding.import(parsed.data));
  });

  app.get("/api/missions/:missionId/events", async (c) => {
    const missionId = c.req.param("missionId");
    const mission = deps.store.getMission(missionId);
    if (!mission) {
      return jsonError(c, 404, "mission_not_found", `Mission not found: ${missionId}`);
    }

    const after = eventCursor(c.req.query("after"), c.req.header("Last-Event-ID"));
    c.header("Cache-Control", "no-cache");
    c.header("Connection", "keep-alive");

    return streamSSE(c, async (stream) => {
      let closed = false;
      let replaying = true;
      let unsubscribed = false;
      let buffered: MissionEvent[] = [];
      const seen = new Set<number>();

      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });

      const write = async (event: MissionEvent): Promise<void> => {
        if (seen.has(event.sequence)) return;
        seen.add(event.sequence);
        await stream.writeSSE({
          id: String(event.sequence),
          event: "mission-event",
          data: JSON.stringify(event),
        });
        if (isTerminalMissionEventType(event.type)) finish();
      };

      let liveChain: Promise<void> = Promise.resolve();
      const unsubscribe = deps.bus.subscribe(missionId, (event) => {
        if (closed) return;
        if (replaying) {
          buffered.push(event);
          return;
        }
        // Serialize live writes so SSE preserves the persisted event order.
        liveChain = liveChain
          .then(() => write(event))
          .catch(() => finish());
      });

      const unsubscribeOnce = (): void => {
        if (unsubscribed) return;
        unsubscribed = true;
        unsubscribe();
      };

      stream.onAbort(() => {
        closed = true;
        unsubscribeOnce();
        finish();
      });

      try {
        for (const event of deps.store.listEvents(missionId, after)) {
          await write(event);
        }

        // Stay in replay mode while draining: live events that arrive during an
        // `await write(...)` are appended to `buffered` and drained here in
        // sequence order instead of overtaking the replay. Only flip the flag
        // once the buffer is synchronously empty.
        while (buffered.length > 0) {
          const pending = buffered.sort((a, b) => a.sequence - b.sequence);
          buffered = [];
          for (const event of pending) {
            await write(event);
          }
        }
        replaying = false;

        // Re-read authoritative state after replay; the earlier snapshot may
        // have become terminal while events were being delivered.
        const latest = deps.store.getMission(missionId);
        if (
          latest !== null &&
          isTerminalMissionState(latest.state) &&
          deps.continuity.isTurnInFlight(missionId)
        ) {
          // A follow-up turn on an already-terminal Mission still streams its
          // Leader deltas. Keep the stream open until that turn settles instead
          // of closing on the Mission's pre-existing terminal state.
          while (!closed && deps.continuity.isTurnInFlight(missionId)) {
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
        }
        if (!latest || isTerminalMissionState(latest.state)) {
          finish();
        }
        await finished;
        // Stop accepting live events first, then drain everything already queued
        // so the end marker can never overtake a live Mission event.
        unsubscribeOnce();
        await liveChain.catch(() => {
          // A failed write means the client is gone; the marker below is skipped.
        });
        // A clean close is explicit: the client can distinguish "the Mission
        // settled" from "the transport dropped and must be resumed".
        if (!closed) {
          try {
            await stream.writeSSE({
              event: "mission-stream-end",
              data: JSON.stringify({ reason: "terminal" }),
            });
          } catch {
            // The client disconnected between finish() and this marker.
          }
        }
      } catch {
        // Client disconnected mid-stream; persistence already captured the events.
      } finally {
        closed = true;
        unsubscribeOnce();
      }
    });
  });

  return app;
}

/**
 * An `If-Match` header or `expectedRevision` query parameter names the revision
 * the caller read. Quoted ETag syntax is accepted so a standard HTTP client
 * works, but the value is compared to the raw sha256 revision.
 */
function expectedRevisionFromRequest(c: Context): string | undefined {
  const header = c.req.header("if-match")?.trim();
  const raw =
    header && header !== "*"
      ? header
      : c.req.query("expectedRevision")?.trim();
  if (!raw) return undefined;
  const unquoted = raw.replace(/^W\//i, "").replace(/^"(.*)"$/, "$1").trim();
  return unquoted.length > 0 && unquoted !== "*" ? unquoted : undefined;
}

/** True when `hostname` names this machine's loopback interface. */
function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "::1") return true;
  // The whole `127.0.0.0/8` block is loopback (RFC 6890), not only `127.0.0.1`:
  // a Daemon deliberately bound to `127.0.0.2` is still reachable only from
  // this machine, and its own `Host` header names that address.
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map((octet) => Number.parseInt(octet, 10));
  return octets.every((octet) => octet >= 0 && octet <= 255) && octets[0] === 127;
}

/** A `Host` header is trusted only when it names this machine's loopback. */
function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const value = host.trim().toLowerCase();
  if (value.length === 0) return false;
  let hostname: string;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return false;
    hostname = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (rest !== "" && !/^:\d+$/.test(rest)) return false;
  } else {
    const colon = value.lastIndexOf(":");
    if (colon === -1) {
      hostname = value;
    } else {
      if (!/^\d+$/.test(value.slice(colon + 1))) return false;
      hostname = value.slice(0, colon);
    }
  }
  return isLoopbackHostname(hostname);
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

async function readJson<T>(
  c: Context,
  schema: z.ZodType<T>,
): Promise<
  | { ok: true; data: T }
  | { ok: false; response: Response }
> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return {
      ok: false,
      response: jsonError(c, 400, "invalid_json", "Request body must be valid JSON"),
    };
  }
  return parseBody(c, schema, body);
}

/** A create-style POST may omit its body entirely and fall back to defaults. */
async function readJsonOrDefault<T>(
  c: Context,
  schema: z.ZodType<T>,
  fallback: unknown,
): Promise<
  | { ok: true; data: T }
  | { ok: false; response: Response }
> {
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    text = "";
  }
  if (text.trim() === "") return parseBody(c, schema, fallback);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return {
      ok: false,
      response: jsonError(c, 400, "invalid_json", "Request body must be valid JSON"),
    };
  }
  return parseBody(c, schema, body);
}

function parseBody<T>(
  c: Context,
  schema: z.ZodType<T>,
  body: unknown,
):
  | { ok: true; data: T }
  | { ok: false; response: Response } {
  const result = schema.safeParse(body);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    return {
      ok: false,
      response: jsonError(
        c,
        400,
        "validation_error",
        "Request body failed validation",
        issues,
      ),
    };
  }
  return { ok: true, data: result.data };
}

function eventCursor(after: string | undefined, header: string | undefined): number {
  const raw = after ?? header ?? "0";
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function jsonError(
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 500 | 503,
  code: string,
  message: string,
  issues?: ApiErrorBody["error"]["issues"],
): Response {
  const body: ApiErrorBody = { error: { code, message, ...(issues ? { issues } : {}) } };
  return c.json(body, status);
}
