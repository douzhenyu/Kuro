#!/usr/bin/env node
/**
 * `kuro-ctl` — the thin CLI projection of Kuro's control plane.
 *
 * A Harness with a shell but no MCP host (Codex, OpenCode, Pi) receives
 * `KURO_API_URL` and `KURO_SESSION_TOKEN` in its environment and calls this
 * script. It holds no authority of its own: every subcommand posts to the
 * Daemon, which re-derives the Thread, Project, and tool grant from the token.
 */
import process from "node:process";
import {
  CONTROL_ASK_HUMAN_PATH,
  CONTROL_DELEGATE_PATH,
  CONTROL_READ_CONTEXT_PATH,
  CONTROL_SEARCH_THREADS_PATH,
} from "../../kernel/auth.ts";

const USAGE = `kuro-ctl — Kuro control plane

Usage:
  kuro-ctl read <target>
  kuro-ctl search <query> [--limit <n>]
  kuro-ctl delegate --json <json> | --stdin
  kuro-ctl ask <question>

Every call is a SHORT call: \`delegate\` and \`ask\` fence this turn and return
immediately, and the Daemon wakes a new turn when the work is done.

Targets for \`read\`:
  thread:<threadId>   this Thread's transcript (its own session only)
  <relative/path>     one file from the Thread's checkout

Environment:
  KURO_API_URL        Local Daemon base URL (for example http://127.0.0.1:4317)
  KURO_SESSION_TOKEN  Single-scope control-plane session token
`;

function fail(message: string): never {
  process.stderr.write(`kuro-ctl: ${message}\n`);
  process.exit(1);
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) fail(`${name} is not set; it must be injected by the Kuro Daemon`);
  return value;
}

interface SearchOptions {
  query: string;
  limit?: number;
}

function parseSearchArgs(args: readonly string[]): SearchOptions {
  const words: string[] = [];
  let limit: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--limit" || arg === "-l") {
      const value = args[index + 1];
      if (value === undefined) fail("--limit requires a number");
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
        fail("--limit must be an integer between 1 and 20");
      }
      limit = parsed;
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) fail(`unknown option: ${arg}`);
    words.push(arg);
  }
  const query = words.join(" ").trim();
  if (query.length === 0) fail("search requires a query");
  return { query, ...(limit !== undefined ? { limit } : {}) };
}

async function post(path: string, body: unknown): Promise<unknown> {
  const baseUrl = requireEnv("KURO_API_URL").replace(/\/+$/, "");
  const token = requireEnv("KURO_SESSION_TOKEN");
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    fail(
      `cannot reach the Kuro Daemon at ${baseUrl}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text.trim().length === 0 ? null : JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const error = (parsed as { error?: { code?: string; message?: string } } | null)
      ?.error;
    fail(
      `${response.status} ${error?.code ?? "request_failed"}: ${
        error?.message ?? (text.trim() || response.statusText)
      }`,
    );
  }
  return parsed;
}

/** Reads a JSON payload from `--json <json>` or from standard input. */
async function jsonArgument(args: readonly string[]): Promise<unknown> {
  const index = args.findIndex((arg) => arg === "--json" || arg === "--payload");
  if (index >= 0) {
    const raw = args[index + 1];
    if (raw === undefined) fail("--json requires a JSON value");
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      fail("--json must be valid JSON");
    }
  }
  if (!args.includes("--stdin")) {
    fail("a JSON payload is required (--json <json> or --stdin)");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) fail("--stdin received no JSON");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail("--stdin must carry valid JSON");
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (command === "read") {
    const target = rest.join(" ").trim();
    if (target.length === 0) fail("read requires a target");
    const result = (await post(CONTROL_READ_CONTEXT_PATH, { target })) as {
      content?: string;
      truncated?: boolean;
    } | null;
    process.stdout.write(`${result?.content ?? ""}\n`);
    if (result?.truncated === true) {
      process.stderr.write(
        `kuro-ctl: ${target} was truncated at the control-plane byte cap\n`,
      );
    }
    return;
  }
  if (command === "search") {
    const options = parseSearchArgs(rest);
    const result = (await post(CONTROL_SEARCH_THREADS_PATH, {
      query: options.query,
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    })) as { hits?: unknown[] } | null;
    process.stdout.write(`${JSON.stringify(result?.hits ?? [], null, 2)}\n`);
    return;
  }
  if (command === "delegate") {
    const payload = await jsonArgument(rest);
    process.stdout.write(
      `${JSON.stringify(await post(CONTROL_DELEGATE_PATH, payload), null, 2)}\n`,
    );
    return;
  }
  if (command === "ask") {
    const question = rest.join(" ").trim();
    if (question.length === 0) fail("ask requires a question");
    process.stdout.write(
      `${JSON.stringify(await post(CONTROL_ASK_HUMAN_PATH, { question }), null, 2)}\n`,
    );
    return;
  }
  if (command === undefined) fail(`a subcommand is required\n\n${USAGE}`);
  fail(`unknown subcommand: ${command}\n\n${USAGE}`);
}

await main(process.argv.slice(2));
