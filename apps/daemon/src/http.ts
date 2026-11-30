import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { z } from "zod";
import {
  addMissionPinInputSchema,
  agentInputSchema,
  duplicateAgentInputSchema,
  isTerminalMissionEventType,
  isTerminalMissionState,
  missionFollowUpInputSchema,
  registerProjectInputSchema,
  setHabitLockedInputSchema,
  squadInputSchema,
  startMissionInputSchema,
  updateAgentInputSchema,
  updateMissionPinInputSchema,
  updateSquadInputSchema,
  type ApiErrorBody,
  type HarnessDescriptor,
  type MissionEvent,
} from "@kuro/core";
import type { MissionEventBus } from "./eventBus.ts";
import {
  AgentExistsError,
  AgentInUseError,
  AgentNotFoundError,
  HabitNotFoundError,
  HomeRepoSymlinkEscapeError,
  ProjectNotFoundError,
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
  isLoopbackOrigin,
  type CommanderMcpEndpoint,
} from "./commander/mcp.ts";
import {
  ChangeSetNotFoundError,
  CommanderScopeError,
  WorkerRunNotFoundError,
} from "./commander/dispatch.ts";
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
import type { RuntimeStore } from "./store.ts";

export interface HttpDependencies {
  homeRepo: HomeRepo;
  store: RuntimeStore;
  runner: MissionRunner;
  continuity: ContinuityRunner;
  commander: CommanderMcpEndpoint;
  descriptors: readonly HarnessDescriptor[];
  bus: MissionEventBus;
  stateDbPath: string;
}

/**
 * Local HTTP/SSE surface (ADR-0002). Every request body is Zod-validated before
 * it can touch the Home Repo or the runtime store.
 */
export function createHttpApp(deps: HttpDependencies): Hono {
  const app = new Hono();

  // Browser-originated mutations are only trusted from the local machine. A
  // hostile page on a non-loopback origin could otherwise POST a `setupHook`
  // (which runs with local developer privileges) or mutate Mission state on
  // `127.0.0.1`. Requests without an `Origin` header (CLI, desktop app, tests)
  // are unaffected. The Vite dev server is a legitimate loopback caller, so its
  // preflight is answered and exactly that origin is echoed back.
  app.use("/api/*", async (c, next) => {
    const origin = c.req.header("origin");
    const isLoopback = origin !== undefined && isLoopbackOrigin(origin);
    if (origin !== undefined && !isLoopback) {
      return jsonError(
        c,
        403,
        "forbidden_origin",
        `Requests from non-loopback Origin ${origin} are rejected`,
      );
    }
    if (isLoopback) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
      c.header(
        "Access-Control-Allow-Methods",
        "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      );
      c.header(
        "Access-Control-Allow-Headers",
        c.req.header("access-control-request-headers") ??
          "content-type, authorization",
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
    if (error instanceof CommanderScopeError) {
      return jsonError(c, 403, "commander_scope_violation", error.message);
    }
    if (error instanceof WorkerRunNotFoundError) {
      return jsonError(c, 404, "worker_run_not_found", error.message);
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
    await deps.homeRepo.deleteAgent(c.req.param("agentId"));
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
    await deps.homeRepo.deleteSquad(c.req.param("squadId"));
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

  // The Mission-scoped Commander MCP endpoint (ADR-0007). A Leader Session is
  // wired to exactly this path, so every tool call is scoped by the URL.
  app.all(COMMANDER_MCP_PATH, async (c) => {
    return deps.commander.handle(c.req.param("missionId"), c.req.raw);
  });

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

      stream.onAbort(() => {
        closed = true;
        unsubscribe();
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
        if (!latest || isTerminalMissionState(latest.state)) {
          finish();
        }
        await finished;
      } catch {
        // Client disconnected mid-stream; persistence already captured the events.
      } finally {
        closed = true;
        unsubscribe();
      }
    });
  });

  return app;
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
  status: 400 | 403 | 404 | 409 | 500 | 503,
  code: string,
  message: string,
  issues?: ApiErrorBody["error"]["issues"],
): Response {
  const body: ApiErrorBody = { error: { code, message, ...(issues ? { issues } : {}) } };
  return c.json(body, status);
}
