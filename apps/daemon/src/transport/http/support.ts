import type { Context } from "hono";
import { z } from "zod";
import type { ApiErrorBody, DomainErrorStatus } from "@kuro/core";
import { constantTimeEquals } from "../../kernel/auth.ts";

/**
 * Shared HTTP plumbing: JSON bodies, the one error envelope, bearer extraction,
 * and the human control-token check. Nothing here knows a domain type, so every
 * route composes the same three primitives instead of inventing its own.
 */

export function jsonError(
  c: Context,
  status: DomainErrorStatus,
  code: string,
  message: string,
  issues?: ApiErrorBody["error"]["issues"],
): Response {
  const body: ApiErrorBody = {
    error: { code, message, ...(issues !== undefined ? { issues } : {}) },
  };
  return c.json(body, status);
}

export type ParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; response: Response };

function parseBody<T>(c: Context, schema: z.ZodType<T>, body: unknown): ParseResult<T> {
  const result = schema.safeParse(body);
  if (!result.success) {
    return {
      ok: false,
      response: jsonError(
        c,
        400,
        "validation_error",
        "Request body failed validation",
        result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      ),
    };
  }
  return { ok: true, data: result.data };
}

export async function readJson<T>(
  c: Context,
  schema: z.ZodType<T>,
): Promise<ParseResult<T>> {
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

/** Reads an optional body: an empty one falls back to `fallback`. */
export async function readJsonOrDefault<T>(
  c: Context,
  schema: z.ZodType<T>,
  fallback: unknown,
): Promise<ParseResult<T>> {
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    text = "";
  }
  if (text.trim().length === 0) return parseBody(c, schema, fallback);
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

/**
 * The RAW bearer token, with the `Bearer ` scheme stripped.
 *
 * The kernel compares raw tokens, so a route that passed the whole header would
 * simply never authenticate.
 */
export function extractBearerToken(
  header: string | null | undefined,
): string | null {
  if (header === undefined || header === null) return null;
  const trimmed = header.trim();
  if (trimmed.length === 0) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  return match?.[1] ?? null;
}

/**
 * Human-only guard for the high-risk writes (worktree delivery, terminal, WS).
 * Returns a ready 401 response, or `null` when the token matches.
 */
export function requireControlToken(c: Context, controlToken: string): Response | null {
  const presented = extractBearerToken(c.req.header("authorization"));
  if (presented === null || !constantTimeEquals(controlToken, presented)) {
    return jsonError(
      c,
      401,
      "unauthorized",
      "This endpoint requires Authorization: Bearer <control token>",
    );
  }
  return null;
}
