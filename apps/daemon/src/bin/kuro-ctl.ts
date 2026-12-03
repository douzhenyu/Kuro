#!/usr/bin/env node
/**
 * `kuro-ctl` — the thin CLI projection of Kuro's read-only control plane.
 *
 * A Harness that has a Shell but no MCP (Codex, OpenCode, Pi) receives
 * `KURO_API_URL` and `KURO_SESSION_TOKEN` in its environment and calls this
 * script for the control-plane tools. It holds no authority of its own: every
 * subcommand posts to the Daemon, which re-derives the scope AND the tool grant
 * from the session token.
 */
import process from "node:process";

const USAGE = `kuro-ctl — Kuro control plane

Usage:
  kuro-ctl read <target>
  kuro-ctl search <query> [--file <path>]... [--limit <n>]
  kuro-ctl propose --json <json> | --stdin
  kuro-ctl delegate --json <json> | --stdin
  kuro-ctl ask <question>

Every call is a SHORT call: \`delegate\` and \`ask\` fence this turn and return
immediately, and the Daemon wakes a new turn when the work is done.

Targets for \`read\`:
  rules/<id>.md            global rule
  projects/<dir>/notes/x.md  project note
  skills/<name>.md         skill
  mission:<missionId>      this Mission's shared brief

Environment:
  KURO_API_URL        Local Daemon base URL (for example http://127.0.0.1:4317)
  KURO_SESSION_TOKEN  Single-scope control-plane session token
`;

interface SearchOptions {
  query: string;
  files: string[];
  limit?: number;
}

function fail(message: string): never {
  process.stderr.write(`kuro-ctl: ${message}\n`);
  process.exit(1);
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    fail(`${name} is not set; it must be injected by the Kuro Daemon`);
  }
  return value;
}

function parseSearchArgs(args: string[]): SearchOptions {
  const words: string[] = [];
  const files: string[] = [];
  let limit: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--file" || arg === "-f") {
      const value = args[index + 1];
      if (value === undefined) fail("--file requires a path");
      files.push(value);
      index += 1;
      continue;
    }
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
  if (!query) fail("search requires a query");
  return {
    query,
    files,
    ...(limit !== undefined ? { limit } : {}),
  };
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
    parsed = text.trim() === "" ? null : JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const error = (parsed as { error?: { code?: string; message?: string } } | null)
      ?.error;
    fail(
      `${response.status} ${error?.code ?? "request_failed"}: ${
        error?.message ?? text.trim() ?? response.statusText
      }`,
    );
  }
  return parsed;
}

/** Reads a JSON payload from `--json <json>` or from standard input. */
async function jsonArgument(args: string[]): Promise<unknown> {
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
  if (!text) fail("--stdin received no JSON");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail("--stdin must carry valid JSON");
  }
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (command === "read") {
    const target = rest.join(" ").trim();
    if (!target) fail("read requires a target (for example mission:<id>)");
    const result = (await post("/control/v2/read-context", { target })) as {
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
    const result = (await post("/control/v2/search-missions", {
      query: options.query,
      ...(options.files.length > 0 ? { files: options.files } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    })) as { hits?: unknown[] } | null;
    process.stdout.write(`${JSON.stringify(result?.hits ?? [], null, 2)}\n`);
    return;
  }
  if (command === "propose") {
    process.stdout.write(`${JSON.stringify(await post("/control/v2/propose-launch", await jsonArgument(rest)), null, 2)}\n`);
    return;
  }
  if (command === "delegate") {
    process.stdout.write(`${JSON.stringify(await post("/control/v2/delegate", await jsonArgument(rest)), null, 2)}\n`);
    return;
  }
  if (command === "ask") {
    const question = rest.join(" ").trim();
    if (!question) fail("ask requires a question");
    process.stdout.write(`${JSON.stringify(await post("/control/v2/ask-human", { question }), null, 2)}\n`);
    return;
  }
  if (command === undefined) fail(`a subcommand is required\n\n${USAGE}`);
  fail(`unknown subcommand: ${command}\n\n${USAGE}`);
}

await main(process.argv.slice(2));
