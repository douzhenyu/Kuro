import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { z } from "zod";
import {
  isTerminalMissionEventType,
  isTerminalMissionState,
  registerProjectInputSchema,
  startMissionInputSchema,
  type ApiErrorBody,
  type HarnessDescriptor,
  type MissionEvent,
} from "@kuro/core";
import type { MissionEventBus } from "./eventBus.ts";
import {
  HomeRepoSymlinkEscapeError,
  ProjectNotFoundError,
  ProjectPathConflictError,
  ProjectPathNotRepositoryError,
  ProjectSquadInvalidError,
  UnknownAgentError,
  type HomeRepo,
} from "./homeRepo.ts";
import type { MissionRunner } from "./missionRunner.ts";
import {
  DaemonShuttingDownError,
  UnsupportedSquadError,
} from "./missionRunner.ts";
import type { RuntimeStore } from "./store.ts";

export interface HttpDependencies {
  homeRepo: HomeRepo;
  store: RuntimeStore;
  runner: MissionRunner;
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

  app.onError((error, c) => {
    if (error instanceof ProjectNotFoundError) {
      return jsonError(c, 404, "project_not_found", error.message);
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
    if (error instanceof UnsupportedSquadError) {
      return jsonError(c, 400, "unsupported_squad", error.message);
    }
    if (error instanceof DaemonShuttingDownError) {
      return jsonError(c, 503, "daemon_shutting_down", error.message);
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
  status: 400 | 404 | 409 | 500 | 503,
  code: string,
  message: string,
  issues?: ApiErrorBody["error"]["issues"],
): Response {
  const body: ApiErrorBody = { error: { code, message, ...(issues ? { issues } : {}) } };
  return c.json(body, status);
}
