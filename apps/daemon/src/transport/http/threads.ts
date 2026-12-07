import type { Hono } from "hono";
import {
  acceptThreadInputSchema,
  createThreadInputSchema,
  sendMessageInputSchema,
  updateThreadConfigInputSchema,
} from "@kuro/core";
import type { TransportDeps } from "../deps.ts";
import { jsonError, readJson, requireControlToken } from "./support.ts";

/**
 * Thread and Turn routes (`control-plane.md` §6.1).
 *
 * Every response is a projection of a runtime record. Delivery (`accept`) is the
 * one high-risk write here: it commits into the user's primary checkout, so it
 * requires the human control token.
 */
export function registerThreadRoutes(app: Hono, deps: TransportDeps): void {
  app.get("/api/threads", (c) =>
    c.json({ threads: deps.turnRunner.listThreads(c.req.query("projectId")) }),
  );

  app.post("/api/threads", async (c) => {
    const parsed = await readJson(c, createThreadInputSchema);
    if (!parsed.ok) return parsed.response;
    const thread = await deps.turnRunner.createThread(parsed.data);
    return c.json({ thread }, 201);
  });

  app.get("/api/threads/:threadId", (c) => {
    const threadId = c.req.param("threadId");
    const detail = deps.turnRunner.getThreadDetail(threadId);
    if (detail === null) {
      return jsonError(c, 404, "thread_not_found", `Thread not found: ${threadId}`);
    }
    return c.json(detail);
  });

  app.patch("/api/threads/:threadId/config", async (c) => {
    const parsed = await readJson(c, updateThreadConfigInputSchema);
    if (!parsed.ok) return parsed.response;
    const thread = deps.turnRunner.updateThreadConfig(
      c.req.param("threadId"),
      parsed.data,
    );
    return c.json({ thread });
  });

  app.delete("/api/threads/:threadId", async (c) => {
    await deps.turnRunner.deleteThread(c.req.param("threadId"));
    return c.body(null, 204);
  });

  app.post("/api/threads/:threadId/messages", async (c) => {
    const parsed = await readJson(c, sendMessageInputSchema);
    if (!parsed.ok) return parsed.response;
    const thread = await deps.turnRunner.sendMessage(c.req.param("threadId"), {
      message: parsed.data.message,
      mode: parsed.data.mode,
    });
    return c.json({ thread });
  });

  app.post("/api/threads/:threadId/interrupt", (c) => {
    const thread = deps.turnRunner.interruptThread(c.req.param("threadId"));
    return c.json({ thread });
  });

  // Cancels ONE `delegate` sub-task without touching the rest of its batch.
  app.post("/api/threads/:threadId/subtasks/:subtaskId/cancel", (c) => {
    const subtask = deps.turnRunner.cancelSubtask(
      c.req.param("threadId"),
      c.req.param("subtaskId"),
    );
    return c.json({ subtask });
  });

  app.post("/api/threads/:threadId/accept", async (c) => {
    const unauthorized = requireControlToken(c, deps.controlToken);
    if (unauthorized !== null) return unauthorized;
    const parsed = await readJson(c, acceptThreadInputSchema);
    if (!parsed.ok) return parsed.response;
    const thread = await deps.turnRunner.acceptThread(
      c.req.param("threadId"),
      parsed.data,
    );
    return c.json({ thread });
  });
}
