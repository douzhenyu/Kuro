import { StringDecoder } from "node:string_decoder";
import {
  HARNESS_PERMISSION_KINDS,
  type HarnessId,
  type HarnessPermissionKind,
  type HarnessPermissionRequest,
  type HarnessStreamEvent,
} from "@kuro/core";

type JsonObject = Record<string, unknown>;

/**
 * Buffers byte chunks into complete LF-delimited JSON lines. Partial lines and
 * split UTF-8 code points survive chunk boundaries; everything else is emitted
 * only when its terminating newline arrives.
 */
export class JsonlLineBuffer {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  push(chunk: Buffer | string): string[] {
    this.buffer +=
      typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    return this.drain(false);
  }

  flush(): string[] {
    const remainder = this.decoder.end();
    if (remainder) this.buffer += remainder;
    return this.drain(true);
  }

  private drain(flush: boolean): string[] {
    const parts = this.buffer.split("\n");
    // A partial trailing line is retained across chunk boundaries unless this
    // is the final flush, which emits every remaining segment.
    this.buffer = flush ? "" : (parts.pop() ?? "");
    return parts.map(stripCarriageReturn).filter(isNonEmpty);
  }
}

/**
 * Converts one CLI JSONL record into Daemon-level Harness events. Unknown
 * records are ignored and non-JSON lines fall back to plain `output` so a CLI
 * that writes diagnostics to stdout still streams something useful.
 */
export function parseHarnessLine(
  id: HarnessId,
  line: string,
): HarnessStreamEvent[] {
  const trimmed = line.trim();
  if (trimmed.length === 0) return [];

  let record: unknown;
  try {
    record = JSON.parse(trimmed);
  } catch {
    return [{ type: "output", text: `${line}\n` }];
  }

  const object = asObject(record);
  if (!object) return [{ type: "output", text: `${line}\n` }];

  // A structured mid-turn permission request is protocol-level: the adapter
  // pauses the stream and asks the Daemon's gate before the CLI continues.
  if (asString(object.type) === "permission_request") {
    const request = permissionRequest(object);
    return request === null ? [] : [{ type: "permission_request", request }];
  }

  switch (id) {
    case "claude":
      return parseClaude(object);
    case "codex":
      return parseCodex(object);
    case "opencode":
      return parseOpenCode(object);
    case "pi":
      return parsePi(object);
  }
}

function permissionRequest(
  record: JsonObject,
): HarnessPermissionRequest | null {
  const kind = asString(record.kind);
  const action = asString(record.action);
  if (
    kind === undefined ||
    action === undefined ||
    !HARNESS_PERMISSION_KINDS.includes(kind as HarnessPermissionKind)
  ) {
    return null;
  }
  const operation = asString(record.operation);
  return {
    kind: kind as HarnessPermissionKind,
    action,
    reason: asString(record.reason) ?? "The Harness requested permission",
    ...(operation === "read" || operation === "write" ? { operation } : {}),
  };
}

function parseClaude(record: JsonObject): HarnessStreamEvent[] {
  const type = asString(record.type);
  if (type === "system" && asString(record.subtype) === "init") {
    const sessionId = asString(record.session_id);
    return sessionId ? [{ type: "session_started", sessionId }] : [];
  }
  if (type === "assistant") {
    const message = asObject(record.message);
    return parseContentBlocks(message?.content, "name", "input");
  }
  if (type === "result") {
    const events: HarnessStreamEvent[] = [];
    const usage = usageTokens(record.usage);
    if (usage) events.push(usage);
    const failed =
      record.is_error === true || asString(record.subtype) !== "success";
    if (failed) {
      events.push({
        type: "failed",
        reason:
          asString(record.result) ??
          asString(record.error) ??
          asString(record.subtype) ??
          "Claude Code reported an unsuccessful result",
      });
    } else {
      events.push({
        type: "completed",
        summary: asString(record.result),
      });
    }
    return events;
  }
  return [];
}

function parseCodex(record: JsonObject): HarnessStreamEvent[] {
  const type = asString(record.type);
  if (type === "thread.started") {
    const threadId = asString(record.thread_id);
    return threadId ? [{ type: "session_started", sessionId: threadId }] : [];
  }
  if (
    type === "item.started" ||
    type === "item.updated" ||
    type === "item.completed"
  ) {
    const item = asObject(record.item);
    if (!item) return [];
    const itemType = asString(item.type);
    if (itemType === "agent_message") {
      if (type !== "item.completed") return [];
      const text = asString(item.text) ?? textFromContent(item.content);
      return text ? [{ type: "output", text }] : [];
    }
    if (itemType === "reasoning") return [];
    if (
      itemType === "command_execution" ||
      itemType === "file_change" ||
      itemType === "mcp_tool_call" ||
      itemType === "web_search"
    ) {
      return [
        {
          type: "tool",
          tool: toolNameForCodexItem(itemType),
          label: codexToolLabel(item),
          status: toolStatus(item.status, type === "item.completed"),
        },
      ];
    }
    return [];
  }
  if (type === "turn.completed") {
    const events: HarnessStreamEvent[] = [];
    const usage = usageTokens(record.usage);
    if (usage) events.push(usage);
    events.push({ type: "completed" });
    return events;
  }
  if (type === "turn.failed") {
    const error = asObject(record.error);
    return [
      {
        type: "failed",
        reason: asString(error?.message) ?? "Codex turn failed",
      },
    ];
  }
  if (type === "error") {
    return [
      {
        type: "failed",
        reason: asString(record.message) ?? "Codex reported an error",
      },
    ];
  }
  return [];
}

function parseOpenCode(record: JsonObject): HarnessStreamEvent[] {
  const type = asString(record.type);
  if (type === "text") {
    const text = asString(asObject(record.part)?.text);
    return text ? [{ type: "output", text }] : [];
  }
  if (type === "tool_use") {
    const part = asObject(record.part);
    const state = asObject(part?.state);
    const tool = asString(part?.tool) ?? "tool";
    return [
      {
        type: "tool",
        tool,
        label:
          asString(state?.title) ??
          commandLabel(asObject(state?.input)) ??
          tool,
        status:
          asString(state?.status) === "completed" ||
          asString(state?.status) === "error"
            ? "done"
            : "running",
      },
    ];
  }
  if (type === "step_finish") {
    const usage = usageTokens(asObject(record.part)?.tokens);
    return usage ? [usage] : [];
  }
  if (type === "error") {
    const error = asObject(record.error);
    const data = asObject(error?.data);
    return [
      {
        type: "failed",
        reason:
          asString(data?.message) ??
          asString(error?.message) ??
          asString(error?.name) ??
          "OpenCode reported an error",
      },
    ];
  }
  return [];
}

function parsePi(record: JsonObject): HarnessStreamEvent[] {
  const type = asString(record.type);
  if (type === "message_update") {
    const update = asObject(record.assistantMessageEvent);
    if (asString(update?.type) !== "text_delta") return [];
    const delta = asString(update?.delta);
    return delta ? [{ type: "output", text: delta }] : [];
  }
  if (type === "message_end") {
    const message = asObject(record.message);
    if (asString(message?.role) !== "assistant") return [];
    const usage = usageTokens(message?.usage);
    return usage ? [usage] : [];
  }
  if (type === "tool_execution_start" || type === "tool_execution_end") {
    const tool = asString(record.toolName) ?? "tool";
    return [
      {
        type: "tool",
        tool,
        label:
          commandLabel(asObject(record.args)) ??
          asString(asObject(record.args)?.description) ??
          tool,
        status: type === "tool_execution_end" ? "done" : "running",
      },
    ];
  }
  if (type === "agent_settled") {
    if (record.aborted === true) {
      return [{ type: "failed", reason: "Pi reported an aborted run" }];
    }
    return [{ type: "completed" }];
  }
  if (type === "auto_retry_end" && record.success === false) {
    return [
      {
        type: "failed",
        reason: asString(record.finalError) ?? "Pi retries exhausted",
      },
    ];
  }
  return [];
}

function textFromContent(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .map((block) => asString(asObject(block)?.text))
    .filter((text): text is string => Boolean(text));
  return parts.length > 0 ? parts.join("") : undefined;
}

function parseContentBlocks(
  content: unknown,
  nameKey: string,
  inputKey: string,
): HarnessStreamEvent[] {
  if (!Array.isArray(content)) return [];
  const events: HarnessStreamEvent[] = [];
  for (const block of content) {
    const object = asObject(block);
    if (!object) continue;
    const blockType = asString(object.type);
    if (blockType === "text") {
      const text = asString(object.text);
      if (text) events.push({ type: "output", text });
      continue;
    }
    if (blockType === "tool_use") {
      const tool = asString(object[nameKey]) ?? "tool";
      events.push({
        type: "tool",
        tool,
        label: commandLabel(asObject(object[inputKey])) ?? tool,
        status: "running",
      });
    }
  }
  return events;
}

function usageTokens(value: unknown): HarnessStreamEvent | null {
  const usage = asObject(value);
  if (!usage) return null;
  const inputTokens =
    asNumber(usage.input_tokens) ??
    asNumber(usage.inputTokens) ??
    asNumber(usage.input);
  const outputTokens =
    asNumber(usage.output_tokens) ??
    asNumber(usage.outputTokens) ??
    asNumber(usage.output);
  if (inputTokens === undefined && outputTokens === undefined) return null;
  return {
    type: "token_usage",
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
  };
}

function codexToolLabel(item: JsonObject): string {
  const command = asString(item.command);
  if (command) return truncate(command);
  const changes = item.changes;
  if (Array.isArray(changes)) {
    const paths = changes
      .map((change) => asString(asObject(change)?.path))
      .filter((value): value is string => Boolean(value));
    if (paths.length > 0) return truncate(paths.join(", "));
  }
  const server = asString(item.server);
  const tool = asString(item.tool);
  if (server && tool) return `${server}.${tool}`;
  return truncate(tool ?? asString(item.type) ?? "tool");
}

function toolNameForCodexItem(itemType: string): string {
  switch (itemType) {
    case "command_execution":
      return "shell";
    case "file_change":
      return "edit";
    case "mcp_tool_call":
      return "mcp";
    case "web_search":
      return "web_search";
    default:
      return itemType;
  }
}

function toolStatus(
  value: unknown,
  completedItem: boolean,
): "running" | "done" {
  const status = asString(value);
  if (status === "completed" || status === "failed" || status === "error") {
    return "done";
  }
  if (status === "in_progress" || status === "pending") return "running";
  return completedItem ? "done" : "running";
}

function commandLabel(input: JsonObject | null): string | null {
  if (!input) return null;
  for (const key of [
    "command",
    "cmd",
    "file_path",
    "path",
    "pattern",
    "query",
    "description",
  ]) {
    const value = asString(input[key]);
    if (value) return truncate(value);
  }
  return null;
}

function truncate(value: string, max = 160): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function isNonEmpty(line: string): boolean {
  return line.trim().length > 0;
}
