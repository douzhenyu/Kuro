#!/usr/bin/env node
/**
 * A stand-in for a real non-interactive CLI (`claude -p`) used by
 * `test/cliAdapter.test.ts` to exercise the REAL permission-prompt seam:
 *
 * 1. It proves stdin is closed/EOF immediately — a real CLI blocks at startup
 *    when stdin is an open pipe.
 * 2. It reads the Daemon's `--mcp-config`, then calls the real
 *    `kuro-permission-gate` `permission_prompt` MCP tool over loopback HTTP.
 * 3. It reports the answer: `allow` writes a worker file and exits 0, `deny`
 *    exits non-zero (the Daemon terminates it anyway).
 *
 * Everything it observes is written into `KURO_TEST_MARKER_DIR` so the test can
 * assert on it without touching the delivered worktree contents.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const markerDir = process.env.KURO_TEST_MARKER_DIR;
const mark = (name, text) => {
  if (markerDir) writeFileSync(path.join(markerDir, name), `${text}`, "utf8");
};

const stdinEof = await new Promise((resolve) => {
  let settled = false;
  const finish = (value) => {
    if (settled) return;
    settled = true;
    resolve(value);
  };
  process.stdin.on("end", () => finish(true));
  process.stdin.on("data", () => {});
  process.stdin.resume();
  setTimeout(() => finish(false), 2000).unref?.();
});
mark("stdin-eof.txt", stdinEof ? "eof" : "open");
if (!stdinEof) {
  // A CLI must never wait for a stdin that nobody will close for it.
  process.stderr.write("stdin was not closed\n");
  process.exit(3);
}

const args = process.argv.slice(2);
const promptToolIndex = args.indexOf("--permission-prompt-tool");
mark("prompt-tool.txt", args[promptToolIndex + 1] ?? "missing");
if (args[promptToolIndex + 1] !== "mcp__kuro-permission-gate__permission_prompt") {
  process.stderr.write("no permission prompt tool was configured\n");
  process.exit(4);
}

const configIndex = args.indexOf("--mcp-config");
let config = {};
try {
  config = JSON.parse(args[configIndex + 1] ?? "{}");
} catch {
  config = {};
}
const server = config.mcpServers?.["kuro-permission-gate"];
if (!server) {
  process.stderr.write("no kuro-permission-gate MCP server was configured\n");
  process.exit(5);
}
mark("prompt-url.txt", server.url);

const client = new Client({ name: "fake-claude-cli", version: "0.0.0" });
const transport = new StreamableHTTPClientTransport(new URL(server.url), {
  requestInit: { headers: server.headers ?? {} },
});
await client.connect(transport);
const result = await client.callTool({
  name: "permission_prompt",
  arguments: {
    tool_name: "Bash",
    input: { command: process.env.KURO_TEST_COMMAND ?? "git push origin main" },
  },
});
await client.close();

const text =
  result.content?.find((entry) => entry.type === "text")?.text ?? "{}";
mark("decision.txt", text);
let decision = {};
try {
  decision = JSON.parse(text);
} catch {
  decision = {};
}

if (decision.behavior === "allow") {
  writeFileSync(path.join(process.cwd(), "allow-received.txt"), "approved\n");
  process.stdout.write(
    `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "allowed-and-done" })}\n`,
  );
  process.exit(0);
}

mark("denied.txt", "denied");
process.exit(9);
