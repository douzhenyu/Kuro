import { timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import type { ApiErrorBody } from "@kuro/core";

export function requireControl(c: Context, controlToken: string): Response | null {
  const header = c.req.header("authorization") ?? null;
  const match = header === null ? null : /^Bearer\s+(\S+)$/i.exec(header.trim());
  const presented = match?.[1];
  const expected = Buffer.from(controlToken, "utf8");
  const actual = presented === undefined ? null : Buffer.from(presented, "utf8");
  if (actual === null || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return jsonError(c, 401, "unauthorized", "Human control endpoints require Authorization: Bearer <control token>");
  }
  return null;
}

export function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "::1") return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map((octet) => Number.parseInt(octet, 10));
  return octets.every((octet) => octet >= 0 && octet <= 255) && octets[0] === 127;
}

export function isLoopbackHost(host: string | undefined): boolean {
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

export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

export async function readJson<T>(c: Context, schema: z.ZodType<T>): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return { ok: false, response: jsonError(c, 400, "invalid_json", "Request body must be valid JSON") };
  }
  return parseBody(c, schema, body);
}

export async function readJsonOrDefault<T>(c: Context, schema: z.ZodType<T>, fallback: unknown): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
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
    return { ok: false, response: jsonError(c, 400, "invalid_json", "Request body must be valid JSON") };
  }
  return parseBody(c, schema, body);
}

function parseBody<T>(c: Context, schema: z.ZodType<T>, body: unknown): { ok: true; data: T } | { ok: false; response: Response } {
  const result = schema.safeParse(body);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
    return { ok: false, response: jsonError(c, 400, "validation_error", "Request body failed validation", issues) };
  }
  return { ok: true, data: result.data };
}

export function jsonError(
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 500 | 503,
  code: string,
  message: string,
  issues?: ApiErrorBody["error"]["issues"],
): Response {
  const body: ApiErrorBody = { error: { code, message, ...(issues ? { issues } : {}) } };
  return c.json(body, status);
}
