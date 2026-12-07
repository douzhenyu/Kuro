import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import type {
  HarnessId,
  HarnessRunRequest,
  HarnessStreamEvent,
} from "@kuro/core";
import { CONTROL_TOOL_NAMES } from "@kuro/core";
import { CliHarnessAdapter } from "../src/harness/cliAdapter.ts";
import { descriptorFor, specFor } from "../src/harness/specs/index.ts";
import {
  PI_SANDBOX_EXEC,
  buildPiSeatbeltProfile,
  piInvocation,
  piSandboxProfile,
} from "../src/harness/specs/pi.ts";

const INSTRUCTIONS =
  "You are a pragmatic senior engineer. Never modify the target repository.";
const OBJECTIVE = "Add a health check endpoint";
const PROJECT_PATH = "/tmp/kuro-project";

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    detached?: boolean;
    stdio?: readonly string[];
  };
}

interface FakeSpawnOptions {
  stdout?: string | Buffer | (string | Buffer)[];
  stderr?: string;
  code?: number | null;
  exitSignal?: NodeJS.Signals | null;
  error?: Error;
  closeOnStdoutEnd?: boolean;
  pendingStdout?: boolean;
}

interface FakeChild extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  killedSignals: (NodeJS.Signals | number)[];
  closed: boolean;
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

function toChunks(
  value: string | Buffer | (string | Buffer)[] | undefined,
): (string | Buffer)[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function fakeSpawn(options: FakeSpawnOptions = {}) {
  const calls: SpawnCall[] = [];
  const children: FakeChild[] = [];

  const spawnImpl = (
    command: string,
    args: readonly string[],
    spawnOptions: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      detached?: boolean;
      stdio?: readonly string[];
    },
  ): ChildProcess => {
    const child = new EventEmitter() as FakeChild;
    child.killedSignals = [];
    child.closed = false;
    child.stdout = options.pendingStdout
      ? new PassThrough()
      : Readable.from(toChunks(options.stdout));
    child.stderr = Readable.from(options.stderr ? [options.stderr] : []);
    // Node emits `exit` as soon as the process ends and `close` once its stdio
    // pipes are drained, so a faithful fake must emit both, in that order.
    const finish = (
      code: number | null,
      exitSignal: NodeJS.Signals | null,
    ): void => {
      if (child.closed) return;
      child.closed = true;
      child.emit("exit", code, exitSignal);
      child.emit("close", code, exitSignal);
    };
    child.kill = (signal) => {
      const normalized = signal ?? "SIGTERM";
      child.killedSignals.push(normalized);
      const exitSignal =
        typeof normalized === "string" ? normalized : "SIGTERM";
      if (!child.closed) {
        child.closed = true;
        child.stdout.destroy();
        child.stderr.destroy();
        child.emit("exit", null, exitSignal);
        child.emit("close", null, exitSignal);
      }
      return true;
    };

    calls.push({ command, args, options: spawnOptions });

    if (options.error) {
      setImmediate(() => {
        if (child.closed) return;
        child.closed = true;
        child.emit("error", options.error);
      });
    } else if (!options.pendingStdout && (options.closeOnStdoutEnd ?? true)) {
      child.stdout.on("end", () => {
        setImmediate(() => {
          finish(options.code ?? 0, options.exitSignal ?? null);
        });
      });
    }

    children.push(child);
    return child as unknown as ChildProcess;
  };

  return { spawnImpl: spawnImpl as unknown as typeof spawn, calls, children };
}

function adapterFor(
  id: HarnessId,
  spawnImpl: typeof spawn,
): CliHarnessAdapter {
  return new CliHarnessAdapter(
    descriptorFor(specFor(id), {
      installed: true,
      version: "1.0.0",
      binaryPath: `/fake/${id}`,
    }),
    {
      spawn: spawnImpl,
      env: {
        PATH: "/fake/bin",
        KURO_TEST_ENV: "inherited",
        OPENCODE_PERMISSION: '{"read":"allow"}',
      },
    },
  );
}

function requestFor(id: HarnessId): HarnessRunRequest {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    subtaskId: "subtask-1",
    projectId: "project-1",
    projectPath: PROJECT_PATH,
    agentId: "solo-engineer",
    agentRole: "Solo Engineer",
    agentInstructions: INSTRUCTIONS,
    harnessId: id,
    objective: OBJECTIVE,
  };
}

async function collect(
  adapter: CliHarnessAdapter,
  request: HarnessRunRequest,
  signal?: AbortSignal,
): Promise<HarnessStreamEvent[]> {
  const events: HarnessStreamEvent[] = [];
  for await (const event of adapter.run(request, signal)) events.push(event);
  return events;
}

function lines(...records: unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

test("Claude Code runs read-only stream-json with Agent instructions and parses split JSONL chunks", async () => {
  const payload = lines(
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Inspecting 世界" },
          {
            type: "tool_use",
            id: "tool-1",
            name: "Read",
            input: { file_path: "src/app.ts" },
          },
        ],
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Mission complete",
      usage: { input_tokens: 12, output_tokens: 34 },
    },
  );
  const bytes = Buffer.from(payload, "utf8");
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < bytes.length; offset += 5) {
    chunks.push(bytes.subarray(offset, offset + 5));
  }

  const fake = fakeSpawn({ stdout: chunks });
  const events = await collect(
    adapterFor("claude", fake.spawnImpl),
    requestFor("claude"),
  );

  assert.deepEqual(events, [
    { type: "output", text: "Inspecting 世界" },
    {
      type: "tool",
      tool: "Read",
      label: "src/app.ts",
      status: "running",
    },
    { type: "token_usage", inputTokens: 12, outputTokens: 34 },
    { type: "completed", summary: "Mission complete" },
  ]);

  const call = fake.calls[0];
  assert.ok(call);
  assert.equal(call.command, "/fake/claude");
  assert.deepEqual(call.args.slice(0, 6), [
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--permission-mode",
    "plan",
  ]);
  // Ticket #2 must not persist sessions or run project-local slash commands and
  // skills during a read-only Solo run. `--strict-mcp-config` is deliberately
  // absent: Claude exits at startup with an enterprise `managed-mcp.json`.
  // `--safe-mode` disables every user customization (including MCP servers)
  // without that startup failure, and the denied-tool pattern keeps MCP tools
  // unreachable even when a policy setting re-enables a server.
  assert.ok(call.args.includes("--safe-mode"));
  const disallowedIndex = call.args.indexOf("--disallowedTools");
  assert.ok(disallowedIndex > 0, "MCP tools must be denied explicitly");
  assert.deepEqual(
    (call.args[disallowedIndex + 1] ?? "")
      .split(",")
      .map((tool) => tool.trim())
      .filter((tool) => tool.length > 0),
    ["mcp__*"],
  );
  // Claude declares `sessionResume`, so its own session files are kept for the
  // next turn's native resume. The Daemon's SQLite transcript stays canonical.
  assert.ok(
    !call.args.includes("--no-session-persistence"),
    "a resume-capable Harness keeps its session handle",
  );
  assert.ok(
    !call.args.includes("--strict-mcp-config"),
    "--strict-mcp-config must not be passed so enterprise managed MCP config cannot abort startup",
  );
  assert.ok(call.args.includes("--disable-slash-commands"));
  // NO setting source may load. Claude merges LISTS across sources instead of
  // overriding them, so `user` would let `~/.claude/settings.json` inject
  // permissions or sandbox allowlists; Kuro's `--settings` is the only source.
  const settingSourcesIndex = call.args.indexOf("--setting-sources");
  assert.ok(settingSourcesIndex > 0);
  assert.equal(call.args[settingSourcesIndex + 1], "");
  // Plan mode is not enough on its own: restrict Claude to read-only tools so
  // no Write/Edit/NotebookEdit/Bash (or plan-file writer) can reach the target
  // business repository.
  const toolsIndex = call.args.indexOf("--tools");
  assert.ok(toolsIndex > 0);
  const tools = (call.args[toolsIndex + 1] ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter((tool) => tool.length > 0);
  assert.deepEqual([...tools].sort(), ["Glob", "Grep", "Read"]);
  for (const forbidden of ["Write", "Edit", "NotebookEdit", "Bash"]) {
    assert.ok(
      !tools.includes(forbidden),
      `Claude must not be able to run ${forbidden} during a read-only run`,
    );
  }
  // A user-level `plansDirectory` setting can redirect plan-mode file writes
  // into the target business repository, so the Daemon pins it to its own
  // directory outside any repository and disables all hooks.
  const settingsIndex = call.args.indexOf("--settings");
  assert.ok(settingsIndex > 0);
  const settings = JSON.parse(call.args[settingsIndex + 1] ?? "{}") as {
    disableAllHooks?: unknown;
    plansDirectory?: unknown;
  };
  assert.equal(settings.disableAllHooks, true);
  assert.equal(typeof settings.plansDirectory, "string");
  const plansDirectory = settings.plansDirectory as string;
  assert.ok(path.isAbsolute(plansDirectory), "plansDirectory must be absolute");
  assert.equal(
    plansDirectory === PROJECT_PATH ||
      plansDirectory.startsWith(`${PROJECT_PATH}${path.sep}`),
    false,
    "plansDirectory must never point inside the target business repository",
  );
  assert.match(plansDirectory, /kuro-claude-plans$/);
  const systemPromptIndex = call.args.indexOf("--append-system-prompt");
  assert.ok(systemPromptIndex > 0);
  assert.equal(call.args[systemPromptIndex + 1], INSTRUCTIONS);
  assert.equal(call.args.at(-1), OBJECTIVE);
  assert.equal(call.options.cwd, PROJECT_PATH);
  assert.equal(call.options.env?.KURO_TEST_ENV, "inherited");
});

test("Claude Code resumes a native session by id while a non-resumable Harness never gets a resume flag", async () => {
  const fake = fakeSpawn({
    stdout: lines({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "continued",
    }),
  });
  const request: HarnessRunRequest = {
    ...requestFor("claude"),
    contextPrompt: "compiled static prefix\n\nvolatile request",
    continuity: {
      mode: "native_resume",
      nativeSessionId: "session-abc",
      handoffPacketId: null,
      turnIndex: 2,
      reason: null,
    },
  };
  const events = await collect(
    adapterFor("claude", fake.spawnImpl),
    request,
  );
  assert.deepEqual(events, [{ type: "completed", summary: "continued" }]);

  const call = fake.calls[0];
  assert.ok(call);
  const resumeIndex = call.args.indexOf("--resume");
  assert.ok(resumeIndex > 0, "native resume must be requested");
  assert.equal(call.args[resumeIndex + 1], "session-abc");
  assert.equal(call.args.at(-1), request.contextPrompt);
  assert.ok(!call.args.includes("--no-session-persistence"));

  // Codex has no declared sessionResume capability, so it keeps the read-only
  // no-session flag and never receives a resume argument.
  const codex = fakeSpawn({
    stdout: lines({ type: "turn.completed" }),
  });
  await collect(adapterFor("codex", codex.spawnImpl), {
    ...requestFor("codex"),
    continuity: {
      mode: "handoff",
      nativeSessionId: null,
      handoffPacketId: "packet-1",
      turnIndex: 2,
      reason: "harness_switch",
    },
  });
  const codexCall = codex.calls[0];
  assert.ok(codexCall);
  assert.ok(!codexCall.args.includes("--resume"));
});

test("Codex runs exec with a read-only sandbox and parses items, usage, and completion", async () => {
  const payload = lines(
    {
      type: "item.completed",
      item: { id: "item-1", type: "agent_message", text: "Reviewed the code" },
    },
    {
      type: "item.completed",
      item: {
        id: "item-2",
        type: "command_execution",
        command: "pnpm test",
        status: "completed",
      },
    },
    {
      type: "turn.completed",
      usage: { input_tokens: 7, output_tokens: 9 },
    },
  );

  const fake = fakeSpawn({ stdout: payload });
  const events = await collect(
    adapterFor("codex", fake.spawnImpl),
    requestFor("codex"),
  );

  assert.deepEqual(events, [
    { type: "output", text: "Reviewed the code" },
    { type: "tool", tool: "shell", label: "pnpm test", status: "done" },
    { type: "token_usage", inputTokens: 7, outputTokens: 9 },
    { type: "completed" },
  ]);

  const call = fake.calls[0];
  assert.ok(call);
  assert.equal(call.args[0], "exec");
  assert.equal(call.args[1], "--sandbox");
  assert.equal(call.args[2], "read-only");
  assert.equal(call.args[3], "--json");
  const prompt = call.args[4] ?? "";
  assert.match(prompt, /Solo Engineer/);
  assert.match(prompt, /pragmatic senior engineer/);
  assert.match(prompt, /Add a health check endpoint/);
});

test("OpenCode runs in plan mode with a read-only permission env and parses JSON events", async () => {
  const payload = lines(
    { type: "text", part: { type: "text", text: "Searching" } },
    {
      type: "tool_use",
      part: {
        type: "tool",
        tool: "grep",
        state: {
          status: "completed",
          title: "Grep repository",
          input: { pattern: "foo" },
        },
      },
    },
    {
      type: "step_finish",
      part: { type: "step-finish", tokens: { input: 11, output: 22 } },
    },
  );

  const fake = fakeSpawn({ stdout: payload });
  const events = await collect(
    adapterFor("opencode", fake.spawnImpl),
    requestFor("opencode"),
  );

  assert.deepEqual(events, [
    { type: "output", text: "Searching" },
    { type: "tool", tool: "grep", label: "Grep repository", status: "done" },
    { type: "token_usage", inputTokens: 11, outputTokens: 22 },
    { type: "completed", summary: "Searching" },
  ]);

  const call = fake.calls[0];
  assert.ok(call);
  assert.deepEqual(call.args.slice(0, 6), [
    "run",
    "--pure",
    "--format",
    "json",
    "--agent",
    "plan",
  ]);
  assert.equal(
    call.args[1],
    "--pure",
    "OpenCode must not load project-local plugins during a read-only run",
  );
  const prompt = call.args[6] ?? "";
  assert.match(prompt, /pragmatic senior engineer/);

  const permission = JSON.parse(
    call.options.env?.OPENCODE_PERMISSION ?? "{}",
  ) as Record<string, unknown>;
  assert.equal(permission.read, "allow");
  assert.equal(permission.edit, "deny");
  assert.equal(permission.bash, "deny");
  assert.equal(permission.webfetch, "deny");
  assert.equal(permission.todowrite, "deny");
});

test("Pi runs print JSON without sessions or MCP and parses deltas, tools, usage, and settlement", async () => {
  const payload = lines(
    {
      type: "message_update",
      usage: { input: 1, output: 2 },
      assistantMessageEvent: { type: "text_delta", delta: "Planning" },
    },
    {
      type: "tool_execution_start",
      toolCallId: "tool-1",
      toolName: "read",
      args: { path: "src/app.ts" },
    },
    {
      type: "tool_execution_end",
      toolCallId: "tool-1",
      toolName: "read",
      args: { path: "src/app.ts" },
      isError: false,
    },
    {
      type: "message_end",
      message: { role: "assistant", usage: { input: 3, output: 4 } },
    },
    { type: "agent_settled", aborted: false },
  );

  const fake = fakeSpawn({ stdout: payload });
  const events = await collect(
    adapterFor("pi", fake.spawnImpl),
    requestFor("pi"),
  );

  assert.deepEqual(events, [
    { type: "output", text: "Planning" },
    { type: "tool", tool: "read", label: "src/app.ts", status: "running" },
    { type: "tool", tool: "read", label: "src/app.ts", status: "done" },
    { type: "token_usage", inputTokens: 3, outputTokens: 4 },
    { type: "completed" },
  ]);

  const call = fake.calls[0];
  assert.ok(call);
  assert.deepEqual(call.args.slice(0, 10), [
    "-p",
    "--mode",
    "json",
    "--no-session",
    "--no-mcp",
    "--no-extensions",
    "--no-skills",
    "--tools",
    "read,grep,find,ls",
    "--append-system-prompt",
  ]);
  assert.ok(
    call.args.includes("--no-skills"),
    "Pi must not load project-local skills during a read-only run",
  );
  assert.equal(call.args[10], INSTRUCTIONS);
  assert.equal(call.args.at(-1), OBJECTIVE);
});

test("plain text lines fall back to output and a nonzero exit fails with stderr evidence", async () => {
  const fake = fakeSpawn({
    stdout: "not json\n",
    stderr: "compile error in src.ts\n",
    code: 1,
  });

  const events = await collect(
    adapterFor("codex", fake.spawnImpl),
    requestFor("codex"),
  );

  assert.deepEqual(events, [
    { type: "output", text: "not json\n" },
    { type: "failed", reason: "compile error in src.ts" },
  ]);
});

test("a structured error event becomes a failed Harness event without synthesizing completion", async () => {
  const fake = fakeSpawn({
    stdout: lines(
      { type: "output", text: "ignored" },
      { type: "turn.failed", error: { message: "sandbox denied write" } },
    ),
  });

  const events = await collect(
    adapterFor("codex", fake.spawnImpl),
    requestFor("codex"),
  );

  assert.deepEqual(events, [
    { type: "failed", reason: "sandbox denied write" },
  ]);
});

test("a spawn error fails the run with the underlying message", async () => {
  const error = Object.assign(new Error("spawn /fake/codex ENOENT"), {
    code: "ENOENT",
  });
  const fake = fakeSpawn({ error, closeOnStdoutEnd: false });

  const events = await collect(
    adapterFor("codex", fake.spawnImpl),
    requestFor("codex"),
  );

  assert.equal(events.length, 1);
  const event = events[0];
  assert.ok(event?.type === "failed");
  assert.match(event.reason, /ENOENT/);
});

test("a terminal event is yielded only after the CLI process has actually exited", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "kuro-cli-terminal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pidFile = path.join(directory, "child.pid");
  const script = path.join(directory, "claude");
  await writeFile(
    script,
    [
      "#!/bin/sh",
      `echo $$ > ${JSON.stringify(pidFile)}`,
      `printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"done"}'`,
      "exec sleep 30",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(script, 0o755);

  const adapter = new CliHarnessAdapter(
    descriptorFor(specFor("claude"), {
      installed: true,
      version: "1.0.0",
      binaryPath: script,
    }),
    { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );

  const events = await collect(adapter, {
    ...requestFor("claude"),
    projectPath: directory,
  });
  assert.deepEqual(events, [{ type: "completed", summary: "done" }]);

  const childPid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  assert.throws(
    () => process.kill(childPid, 0),
    (error: unknown) =>
      (error as NodeJS.ErrnoException).code === "ESRCH",
    "the CLI process must already be dead when the terminal event is yielded",
  );
});

test("a completed event followed by a voluntary non-zero exit fails the run", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "kuro-cli-exit-code-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, "claude");
  await writeFile(
    script,
    [
      "#!/bin/sh",
      `printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"done"}'`,
      "exit 1",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(script, 0o755);

  const adapter = new CliHarnessAdapter(
    descriptorFor(specFor("claude"), {
      installed: true,
      version: "1.0.0",
      binaryPath: script,
    }),
    { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );

  const events = await collect(adapter, {
    ...requestFor("claude"),
    projectPath: directory,
  });

  assert.equal(events.length, 1);
  const event = events[0];
  assert.ok(event?.type === "failed", "a voluntary non-zero exit must win over `completed`");
  assert.match(event.reason, /exited with code 1/);
});

test("a voluntary non-zero exit is honoured while a descendant keeps stderr open", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "kuro-cli-descendant-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, "claude");
  await writeFile(
    script,
    [
      "#!/bin/sh",
      `printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"done"}'`,
      "# A descendant inherits stderr, so Node's `close` is delayed long after the",
      "# CLI itself exited voluntarily with code 1.",
      "( sleep 2 ) >&2 &",
      "exit 1",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(script, 0o755);

  const adapter = new CliHarnessAdapter(
    descriptorFor(specFor("claude"), {
      installed: true,
      version: "1.0.0",
      binaryPath: script,
    }),
    { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );

  const startedAt = Date.now();
  const events = await collect(adapter, {
    ...requestFor("claude"),
    projectPath: directory,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(events.length, 1);
  const event = events[0];
  assert.ok(
    event?.type === "failed",
    "a voluntary non-zero exit must win over `completed` even when a descendant holds stderr open",
  );
  assert.match(event.reason, /exited with code 1/);
  assert.ok(
    elapsedMs < 1500,
    `the run must not wait for the descendant to release the pipes (took ${elapsedMs}ms)`,
  );
});

test("an exit without a terminal event releases stdout held open by a descendant", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "kuro-cli-stdout-descendant-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, "claude");
  await writeFile(
    script,
    [
      "#!/bin/sh",
      "# A descendant inherits stdout, so Node's `close` (and a naive stdout read)",
      "# would wait 5s even though the CLI itself exited immediately.",
      "( sleep 5 ) &",
      "exit 7",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(script, 0o755);

  const adapter = new CliHarnessAdapter(
    descriptorFor(specFor("claude"), {
      installed: true,
      version: "1.0.0",
      binaryPath: script,
    }),
    { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );

  const startedAt = Date.now();
  const events = await collect(adapter, {
    ...requestFor("claude"),
    projectPath: directory,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(events.length, 1);
  const event = events[0];
  assert.ok(
    event?.type === "failed",
    "an exit without a terminal event must be reported as a failure",
  );
  assert.match(event.reason, /exited with code 7/);
  // The descendant holds stdout for 5s; a run that waits for it is obvious.
  // The bound stays generous so a loaded parallel suite cannot flake while a
  // 5s leak is still unambiguously caught.
  assert.ok(
    elapsedMs < 2_000,
    `the run must not wait for the descendant to release stdout (took ${elapsedMs}ms)`,
  );
});

test("aborting a run terminates the CLI and reports an aborted failure", async () => {
  const fake = fakeSpawn({ pendingStdout: true });
  const controller = new AbortController();
  const adapter = adapterFor("claude", fake.spawnImpl);
  const iterator = adapter
    .run(requestFor("claude"), controller.signal)
    [Symbol.asyncIterator]();

  const pending = iterator.next();
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();

  const result = await pending;
  assert.equal(result.done, false);
  assert.ok(result.value?.type === "failed");
  assert.match(result.value.reason, /aborted/);
  assert.deepEqual(fake.children[0]?.killedSignals, ["SIGTERM"]);
});

test("CliHarnessAdapter flags resumeFailed when a native_resume run fails before session start", async () => {
  const fake = fakeSpawn({
    code: 1,
    stderr: "conversation handle not found",
  });
  const adapter = adapterFor("claude", fake.spawnImpl);
  const events = await collect(adapter, {
    ...requestFor("claude"),
    continuity: {
      mode: "native_resume",
      nativeSessionId: "stale-session-id",
      handoffPacketId: null,
      turnIndex: 3,
      reason: null,
    },
  });

  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "failed");
  if (events[0]?.type === "failed") {
    assert.equal(events[0].resumeFailed, true);
    assert.match(events[0].reason, /conversation handle not found/);
  }
});

test("Pi invocation delivers compiled contextPrompt (including Handoff Packets) instead of dropping it", async () => {
  const fake = fakeSpawn({
    stdout: `${JSON.stringify({ type: "agent_settled" })}\n`,
  });
  const adapter = adapterFor("pi", fake.spawnImpl);
  const handoffPrompt = "# Agent role: Solo\n\n## Handoff Packet\n\n### Pins\n\n- Never edit auth\n\n## Current request\n\nContinue.";
  await collect(adapter, {
    ...requestFor("pi"),
    contextPrompt: handoffPrompt,
  });

  const call = fake.calls[0];
  assert.ok(call);
  assert.equal(
    call.args.at(-1),
    handoffPrompt,
    "Pi must receive the compiled contextPrompt rather than only the raw objective",
  );
});

test("every Harness switches between read-only and workspace-write invocations honestly", async () => {
  const readOnly = await collect(
    adapterFor("claude", fakeSpawn({ stdout: lines({ type: "result", subtype: "success", is_error: false, result: "ok" }) }).spawnImpl),
    { ...requestFor("claude"), permissionMode: "read-only" },
  );
  assert.deepEqual(readOnly, [{ type: "completed", summary: "ok" }]);

  const claude = fakeSpawn({
    stdout: lines({ type: "result", subtype: "success", is_error: false, result: "ok" }),
  });
  await collect(adapterFor("claude", claude.spawnImpl), {
    ...requestFor("claude"),
    permissionMode: "workspace-write",
  });
  const claudeArgs = claude.calls[0]?.args ?? [];
  assert.equal(claudeArgs[claudeArgs.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.equal(
    claudeArgs[claudeArgs.indexOf("--tools") + 1],
    "Read,Edit,Write,Glob,Grep,Bash",
    "a writable Claude worker may edit and run sandboxed shell commands",
  );
  assert.equal(
    claudeArgs[claudeArgs.indexOf("--permission-prompts") + 1],
    "none",
    "without a prompt tool, -p must never wait on stdin",
  );
  assert.equal(
    claudeArgs.includes("--allowedTools"),
    false,
    "writable Claude must not rely on unisolated Bash(prefix:*) wildcards",
  );
  const settingsIndex = claudeArgs.indexOf("--settings");
  assert.ok(settingsIndex > 0);
  const writableSettings = JSON.parse(claudeArgs[settingsIndex + 1] ?? "{}") as {
    sandbox?: Record<string, unknown>;
    permissions?: Record<string, unknown>;
  };
  assert.deepEqual(
    writableSettings.sandbox,
    {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      // Bash is never self-authorizing just because it is sandboxed: every
      // invocation is routed to the Daemon's HTTP MCP permission prompt.
      autoAllowBashIfSandboxed: false,
      excludedCommands: [],
      filesystem: { disabled: false, allowWrite: [], denyRead: [] },
      network: {
        allowedDomains: [],
        allowAllUnixSockets: false,
        allowLocalBinding: false,
      },
    },
    "a writable Claude run is fail-closed and never auto-approves Bash natively",
  );
  assert.deepEqual(
    writableSettings.permissions,
    { allow: [], ask: [], deny: [] },
    "inherited user permission rules cannot auto-allow or bypass the prompt tool",
  );

  const claudeReadOnly = fakeSpawn({
    stdout: lines({ type: "result", subtype: "success", is_error: false, result: "ok" }),
  });
  await collect(adapterFor("claude", claudeReadOnly.spawnImpl), {
    ...requestFor("claude"),
    permissionMode: "read-only",
  });
  const claudeReadOnlyArgs = claudeReadOnly.calls[0]?.args ?? [];
  assert.equal(
    claudeReadOnlyArgs[claudeReadOnlyArgs.indexOf("--permission-mode") + 1],
    "plan",
  );
  assert.equal(
    claudeReadOnlyArgs[claudeReadOnlyArgs.indexOf("--tools") + 1],
    "Read,Grep,Glob",
  );

  const codexWritable = fakeSpawn({ stdout: lines({ type: "turn.completed" }) });
  await collect(adapterFor("codex", codexWritable.spawnImpl), {
    ...requestFor("codex"),
    permissionMode: "workspace-write",
  });
  assert.deepEqual(codexWritable.calls[0]?.args.slice(0, 4), [
    "exec",
    "--sandbox",
    "workspace-write",
    "--json",
  ]);

  const codexReadOnly = fakeSpawn({ stdout: lines({ type: "turn.completed" }) });
  await collect(adapterFor("codex", codexReadOnly.spawnImpl), {
    ...requestFor("codex"),
    permissionMode: "read-only",
  });
  assert.equal(codexReadOnly.calls[0]?.args[2], "read-only");

  const opencodeWritable = fakeSpawn({ stdout: lines({ type: "step_finish" }) });
  await collect(adapterFor("opencode", opencodeWritable.spawnImpl), {
    ...requestFor("opencode"),
    permissionMode: "workspace-write",
  });
  const opencodeCall = opencodeWritable.calls[0];
  assert.ok(opencodeCall);
  assert.equal(opencodeCall.args[opencodeCall.args.indexOf("--agent") + 1], "build");
  const writablePermission = JSON.parse(
    opencodeCall.options.env?.OPENCODE_PERMISSION ?? "{}",
  ) as Record<string, unknown>;
  assert.equal(writablePermission.edit, "allow");
  assert.equal(writablePermission.write, "allow");
  assert.equal(writablePermission.read, "allow");
  assert.equal(writablePermission.glob, "allow");
  assert.equal(writablePermission.grep, "allow");
  assert.equal(writablePermission.list, "allow");
  assert.equal(
    writablePermission.bash,
    "deny",
    "a scalar deny cannot be shadowed by an inherited bash rule map",
  );
  assert.equal(writablePermission.external_directory, "deny");
  assert.equal(
    opencodeCall.options.env?.OPENCODE_DISABLE_PROJECT_CONFIG,
    "true",
    "a target repository's opencode.json must never override the policy",
  );
  const inlineConfig = JSON.parse(
    opencodeCall.options.env?.OPENCODE_CONFIG_CONTENT ?? "{}",
  ) as {
    permission?: Record<string, unknown>;
    agent?: Record<
      string,
      { permission?: Record<string, unknown>; tools?: Record<string, unknown> }
    >;
  };
  assert.equal(inlineConfig.permission?.bash, "deny");
  assert.equal(inlineConfig.agent?.build?.permission?.bash, "deny");
  assert.equal(inlineConfig.agent?.plan?.permission?.bash, "deny");
  assert.deepEqual(inlineConfig.agent?.build?.tools, { bash: false });
  assert.deepEqual(inlineConfig.agent?.plan?.tools, { bash: false });

  const opencodeReadOnly = fakeSpawn({ stdout: lines({ type: "step_finish" }) });
  await collect(adapterFor("opencode", opencodeReadOnly.spawnImpl), {
    ...requestFor("opencode"),
    permissionMode: "read-only",
  });
  const opencodeReadOnlyCall = opencodeReadOnly.calls[0];
  assert.ok(opencodeReadOnlyCall);
  assert.equal(
    opencodeReadOnlyCall.args[opencodeReadOnlyCall.args.indexOf("--agent") + 1],
    "plan",
  );
  const readOnlyPermission = JSON.parse(
    opencodeReadOnlyCall.options.env?.OPENCODE_PERMISSION ?? "{}",
  ) as Record<string, unknown>;
  assert.equal(readOnlyPermission.edit, "deny");
  assert.equal(
    readOnlyPermission.external_directory,
    "deny",
    "a scalar deny cannot be shadowed by an inherited external_directory map",
  );

  const piWritable = fakeSpawn({ stdout: lines({ type: "message_update" }) });
  await assert.rejects(
    () =>
      collect(adapterFor("pi", piWritable.spawnImpl), {
        ...requestFor("pi"),
        permissionMode: "workspace-write",
      }),
    /does not support workspace-write/,
    "Pi lacks a workspace sandbox and must refuse workspace-write runs",
  );
  assert.equal(piWritable.calls.length, 0);

  const piReadOnly = fakeSpawn({ stdout: lines({ type: "message_update" }) });
  await collect(adapterFor("pi", piReadOnly.spawnImpl), {
    ...requestFor("pi"),
    permissionMode: "read-only",
  });
  const piReadOnlyCall = piReadOnly.calls[0];
  assert.ok(piReadOnlyCall);
  assert.equal(
    piReadOnlyCall.args[piReadOnlyCall.args.indexOf("--tools") + 1],
    "read,grep,find,ls",
  );
});

test("the Daemon's state directory and control token are denied to every Claude run", async () => {
  const deniedReadPaths = ["/tmp/kuro-state/control.token", "/tmp/kuro-state"];
  for (const mode of ["read-only", "workspace-write"] as const) {
    const fake = fakeSpawn({
      stdout: lines({ type: "result", subtype: "success", is_error: false, result: "ok" }),
    });
    const adapter = new CliHarnessAdapter(
      descriptorFor(specFor("claude"), {
        installed: true,
        version: "1.0.0",
        binaryPath: "/fake/claude",
      }),
      {
        spawn: fake.spawnImpl,
        env: { PATH: "/fake/bin" },
        deniedReadPaths,
      },
    );
    await collect(adapter, { ...requestFor("claude"), permissionMode: mode });

    const args = fake.calls[0]?.args ?? [];
    const settings = JSON.parse(
      args[args.indexOf("--settings") + 1] ?? "{}",
    ) as {
      permissions?: { deny?: string[] };
      sandbox?: { filesystem?: { denyRead?: string[] } };
    };
    for (const denied of deniedReadPaths) {
      const normalized = denied.replace(/^\/+/, "");
      for (const rule of [
        `Read(//${normalized})`,
        `Read(//${normalized}/**)`,
      ]) {
        assert.ok(
          settings.permissions?.deny?.includes(rule),
          `${mode} must deny ${rule}`,
        );
      }
      assert.ok(
        !settings.permissions?.deny?.some(
          (rule) => rule.startsWith("Grep(") || rule.startsWith("Glob("),
        ),
        `${mode} should not emit dead Grep/Glob path rules`,
      );
      assert.ok(
        !settings.permissions?.deny?.some((rule) => rule.includes("///")),
        `${mode} must emit canonical // absolute-path rules`,
      );
    }
    if (mode === "workspace-write") {
      assert.deepEqual(
        settings.sandbox?.filesystem?.denyRead,
        deniedReadPaths,
        "the OS sandbox denies reads of the state dir and control token",
      );
    }
  }
});

test("a writable Claude run wires the Daemon's OS sandbox permission prompt", async () => {
  const fake = fakeSpawn({
    stdout: lines({ type: "result", subtype: "success", is_error: false, result: "ok" }),
  });
  const promptServer = {
    name: "kuro-permission-gate",
    url: "http://127.0.0.1:4317/mcp/permission-prompts/token-1",
    headers: { Authorization: "Bearer token-1" },
  };
  await collect(adapterFor("claude", fake.spawnImpl), {
    ...requestFor("claude"),
    permissionMode: "workspace-write",
    permissionGate: {
      authorize: async () => ({
        decision: "allow",
        requestId: null,
        note: null,
        autoApproved: true,
      }),
      promptServer,
      promptToolName: "permission_prompt",
    },
  });
  const args = fake.calls[0]?.args ?? [];
  assert.equal(
    args[args.indexOf("--permission-mode") + 1],
    "manual",
    "a gated writable run routes EVERY write and Bash call to the prompt tool",
  );
  assert.equal(
    args[args.indexOf("--permission-prompts") + 1],
    "host",
    "the prompt tool must be answered by the Daemon, not stdin",
  );
  assert.equal(
    args[args.indexOf("--permission-prompt-tool") + 1],
    "mcp__kuro-permission-gate__permission_prompt",
  );
  assert.ok(args.includes("--strict-mcp-config"));
  const config = JSON.parse(args[args.indexOf("--mcp-config") + 1] ?? "{}") as {
    mcpServers: Record<string, { type: string; url: string }>;
  };
  assert.deepEqual(config.mcpServers["kuro-permission-gate"], {
    type: "http",
    url: promptServer.url,
    headers: { Authorization: "Bearer token-1" },
  });
  const allowed = (args[args.indexOf("--allowedTools") + 1] ?? "").split(",");
  assert.ok(allowed.includes("mcp__kuro-permission-gate__permission_prompt"));
  // Every real CLI is spawned with stdin CLOSED: `codex exec`, `claude -p`, and
  // `opencode run` block at startup on an open stdin pipe, and the permission
  // answer travels over HTTP MCP instead.
  assert.deepEqual(fake.calls[0]?.options.stdio, ["ignore", "pipe", "pipe"]);
});

test("no Harness is ever spawned with an open stdin pipe", async () => {
  for (const id of ["claude", "codex", "opencode", "pi"] as const) {
    const fake = fakeSpawn({ stdout: lines({ type: "turn.completed" }) });
    await collect(adapterFor(id, fake.spawnImpl), {
      ...requestFor(id),
      permissionMode: "read-only",
    });
    assert.deepEqual(
      fake.calls[0]?.options.stdio,
      ["ignore", "pipe", "pipe"],
      `${id} must never wait on stdin`,
    );
  }
});

test("a Claude turn receives an authenticated control-plane --mcp-config and pre-approved tools", async () => {
  const fake = fakeSpawn({
    stdout: lines({ type: "result", subtype: "success", is_error: false, result: "delegated" }),
  });
  const server = {
    name: "kuro-control",
    url: "http://127.0.0.1:4317/mcp/control/thread-1",
    headers: { Authorization: "Bearer abc123" },
  };
  const events = await collect(adapterFor("claude", fake.spawnImpl), {
    ...requestFor("claude"),
    permissionMode: "read-only",
    mcpServers: [server],
  });
  assert.deepEqual(events, [{ type: "completed", summary: "delegated" }]);

  const call = fake.calls[0];
  assert.ok(call);
  assert.equal(call.args[call.args.indexOf("--permission-mode") + 1], "plan");
  assert.ok(call.args.includes("--strict-mcp-config"));
  assert.ok(!call.args.includes("--safe-mode"));
  assert.ok(
    !call.args.includes("--disallowedTools"),
    "the blanket MCP deny would block the control plane itself",
  );
  const configIndex = call.args.indexOf("--mcp-config");
  assert.ok(configIndex > 0);
  assert.deepEqual(JSON.parse(call.args[configIndex + 1] ?? "{}"), {
    mcpServers: {
      "kuro-control": {
        type: "http",
        url: server.url,
        headers: { Authorization: "Bearer abc123" },
      },
    },
  });
  const allowedIndex = call.args.indexOf("--allowedTools");
  assert.ok(allowedIndex > 0);
  assert.deepEqual(
    (call.args[allowedIndex + 1] ?? "").split(","),
    CONTROL_TOOL_NAMES.map((tool) => `mcp__kuro-control__${tool}`),
  );
});

test("a Harness child process never inherits Git repository locators and owns its process group", async () => {
  const fake = fakeSpawn({ stdout: lines({ type: "turn.completed" }) });
  const adapter = new CliHarnessAdapter(
    descriptorFor(specFor("codex"), {
      installed: true,
      version: "1.0.0",
      binaryPath: "/fake/codex",
    }),
    {
      spawn: fake.spawnImpl,
      env: {
        PATH: "/fake/bin",
        GIT_DIR: "/somewhere/else/.git",
        GIT_WORK_TREE: "/somewhere/else",
        GIT_CONFIG_COUNT: "1",
        KURO_KEEP_ME: "yes",
        KURO_CONTROL_TOKEN: "human-authority-token",
        KURO_CONTROL_TOKEN_FILE: "/tmp/control.token",
        KURO_EPHEMERAL_TOKEN: "1",
      },
    },
  );
  await collect(adapter, requestFor("codex"));

  const call = fake.calls[0];
  assert.ok(call);
  assert.equal(call.options.env?.GIT_DIR, undefined);
  assert.equal(call.options.env?.GIT_WORK_TREE, undefined);
  assert.equal(call.options.env?.GIT_CONFIG_COUNT, undefined);
  assert.equal(call.options.env?.KURO_KEEP_ME, "yes");
  // A Harness must never hold human authority: the control token (and its file)
  // authenticate a human to the permission/message endpoints.
  assert.equal(call.options.env?.KURO_CONTROL_TOKEN, undefined);
  assert.equal(call.options.env?.KURO_CONTROL_TOKEN_FILE, undefined);
  assert.equal(call.options.env?.KURO_EPHEMERAL_TOKEN, undefined);
  if (process.platform !== "win32") {
    assert.equal(
      call.options.detached,
      true,
      "the CLI must own its process group so cancellation can kill descendants",
    );
  }
});

test("cancelling a CLI kills a descendant that ignores SIGTERM before the run resolves", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "kuro-cli-sigterm-group-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cliPidFile = path.join(directory, "cli.pid");
  const descendantPidFile = path.join(directory, "descendant.pid");
  const script = path.join(directory, "claude");
  await writeFile(
    script,
    [
      "#!/bin/sh",
      `echo $$ > ${JSON.stringify(cliPidFile)}`,
      // The descendant ignores SIGTERM and inherits that disposition across the
      // exec into `sleep`, so only a repeated SIGKILL escalation reaps it.
      `sh -c 'trap "" TERM; echo $$ > ${JSON.stringify(descendantPidFile)}; sleep 300' &`,
      "wait",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(script, 0o755);

  const adapter = new CliHarnessAdapter(
    descriptorFor(specFor("claude"), {
      installed: true,
      version: "1.0.0",
      binaryPath: script,
    }),
    {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      abortEscalationMs: 100,
    },
  );

  const controller = new AbortController();
  const eventsPromise = collect(
    adapter,
    { ...requestFor("claude"), projectPath: directory },
    controller.signal,
  );

  // Wait until the SIGTERM-ignoring descendant is actually running.
  const descendantDeadline = Date.now() + 10_000;
  let descendantPid = Number.NaN;
  while (Date.now() < descendantDeadline) {
    try {
      const raw = (await readFile(descendantPidFile, "utf8")).trim();
      descendantPid = Number.parseInt(raw, 10);
      if (Number.isInteger(descendantPid) && descendantPid > 0) break;
    } catch {
      // Not spawned yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(
    Number.isInteger(descendantPid) && descendantPid > 0,
    "the CLI must have spawned its descendant",
  );

  controller.abort("cancelled by the test");
  const events = await eventsPromise;

  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "failed");
  // Termination only resolves after the whole group is gone, so the descendant
  // that ignored SIGTERM must be dead. Allow a short poll for the OS to reap
  // an already-killed orphan (a killed process can linger briefly as a zombie).
  const gone = async (pid: number): Promise<boolean> => {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  };
  assert.equal(
    await gone(descendantPid),
    true,
    "a SIGTERM-ignoring descendant must not outlive the cancellation",
  );
  const cliPid = Number.parseInt((await readFile(cliPidFile, "utf8")).trim(), 10);
  assert.equal(await gone(cliPid), true);
});

test("a CLI that exits with an error still reaps its surviving process-group descendants", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "kuro-cli-error-group-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const descendantPidFile = path.join(directory, "descendant.pid");
  const script = path.join(directory, "claude");
  await writeFile(
    script,
    [
      "#!/bin/sh",
      `sh -c 'trap "" TERM; echo $$ > ${JSON.stringify(descendantPidFile)}; sleep 300' >/dev/null 2>&1 &`,
      "while [ ! -s " + JSON.stringify(descendantPidFile) + " ]; do sleep 0.01; done",
      "echo 'boom' >&2",
      "exit 1",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(script, 0o755);

  const adapter = new CliHarnessAdapter(
    descriptorFor(specFor("claude"), {
      installed: true,
      version: "1.0.0",
      binaryPath: script,
    }),
    {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      abortEscalationMs: 80,
    },
  );

  const events = await collect(adapter, {
    ...requestFor("claude"),
    projectPath: directory,
  });
  assert.equal(events[0]?.type, "failed");

  const descendantPid = Number.parseInt(
    (await readFile(descendantPidFile, "utf8")).trim(),
    10,
  );
  assert.ok(Number.isInteger(descendantPid) && descendantPid > 0);
  t.after(() => {
    try {
      process.kill(descendantPid, "SIGKILL");
    } catch {
      // Already reaped.
    }
  });
  const deadline = Date.now() + 2_000;
  let gone = false;
  while (Date.now() < deadline) {
    try {
      process.kill(descendantPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        gone = true;
        break;
      }
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(
    gone,
    true,
    "a descendant spawned by a failing CLI must be reaped before the run finishes",
  );
});

test("a Pi run on macOS denies the runtime store and control token with Seatbelt", async () => {
  const stateDir = path.join(tmpdir(), "kuro-seatbelt-state");
  const stateDbPath = path.join(stateDir, "state.db");
  const controlTokenPath = path.join(stateDir, "control.token");

  // The generated profile is pure data: no `sandbox-exec` is executed here.
  const profile = buildPiSeatbeltProfile([stateDbPath, controlTokenPath]);
  assert.match(profile, /^\(version 1\)$/m);
  assert.match(profile, /^\(allow default\)$/m);
  assert.match(profile, /^\(deny file-read\*$/m);
  for (const denied of [stateDbPath, controlTokenPath]) {
    assert.ok(
      profile.includes(`(literal ${JSON.stringify(denied)})`),
      `the profile must deny the literal ${denied}`,
    );
    assert.ok(
      profile.includes(`(subpath ${JSON.stringify(denied)})`),
      `the profile must deny the subtree ${denied}`,
    );
  }

  const invocation = piInvocation({
    objective: OBJECTIVE,
    agentRole: "Solo Engineer",
    agentInstructions: INSTRUCTIONS,
    deniedReadPaths: [stateDbPath, controlTokenPath],
  });
  // Actual wrapping requires `sandbox-exec`, which only macOS ships. The test
  // suite must stay deterministic on Linux CI, so assert the wiring only where
  // the platform can really support it.
  if (piSandboxProfile([stateDbPath, controlTokenPath]) === null) {
    assert.equal(invocation.sandboxProfile, undefined);
    return;
  }
  assert.equal(typeof invocation.sandboxProfile, "string");
  assert.ok(invocation.sandboxProfile?.includes(controlTokenPath));

  const fake = fakeSpawn({ stdout: lines({ type: "agent_settled", aborted: false }) });
  const adapter = new CliHarnessAdapter(
    descriptorFor(specFor("pi"), {
      installed: true,
      version: "1.0.0",
      binaryPath: "/fake/pi",
    }),
    {
      spawn: fake.spawnImpl,
      deniedReadPaths: [stateDbPath, controlTokenPath],
    },
  );
  await collect(adapter, requestFor("pi"));

  const call = fake.calls[0];
  assert.ok(call);
  assert.equal(call.command, PI_SANDBOX_EXEC);
  assert.deepEqual(call.args.slice(0, 1), ["-p"]);
  assert.match(call.args[1] ?? "", /\(deny file-read\*/);
  assert.ok((call.args[1] ?? "").includes(controlTokenPath));
  assert.equal(call.args[2], "/fake/pi");
});
