import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  agentInputSchema,
  type AgentInput,
  type HarnessRunRequest,
} from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { cliInvocationFor } from "../src/harness/specs.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  runGit,
} from "./helpers.ts";

const baseAgent = {
  name: "Runtime Agent",
  role: "Runs a Harness",
  harness: "claude",
  skills: [],
  permissionMode: "read-only" as const,
  locked: false,
  args: [],
  worktreePreference: "auto" as const,
  instructions: "Do the thing.",
};

test("Spec #4/P1: a strict per-Harness allowlist gates Agent args at the schema AND the invocation", () => {
  const allowed: Record<string, string[]> = {
    claude: [
      "--effort",
      "high",
      "--max-turns",
      "4",
      "--max-budget-usd=2.5",
      "--fallback-model",
      "claude-haiku",
    ],
    codex: ["--color", "never"],
    opencode: ["--variant", "fast", "--thinking", "--log-level=DEBUG"],
    pi: ["--thinking", "medium", "--provider", "anthropic"],
  };
  for (const [harness, args] of Object.entries(allowed)) {
    const parsed = agentInputSchema.safeParse({
      ...baseAgent,
      harness,
      args,
    });
    assert.equal(
      parsed.success,
      true,
      `${harness} allowed flags must pass schema validation: ${
        parsed.success ? "" : parsed.error.issues[0]?.message
      }`,
    );
    const invocation = cliInvocationFor(harness as "claude", {
      objective: "Ship it",
      agentRole: "Coder",
      agentInstructions: "Be careful.",
      prompt: "Ship it",
      model: "model-x",
      args,
    });
    const modelIndex = invocation.args.indexOf("--model");
    assert.notEqual(modelIndex, -1, `${harness} must receive --model`);
    assert.equal(invocation.args[modelIndex + 1], "model-x");
    // Every allowed token reaches the real invocation unchanged and before the
    // prompt, after each flag Kuro owns.
    for (const argument of args) {
      const [flag] = argument.split("=");
      assert.ok(
        invocation.args.includes(argument) || invocation.args.includes(flag ?? argument),
        `${harness} must receive ${argument}`,
      );
    }
    assert.equal(invocation.args.at(-1), "Ship it");
  }

  const rejected: [string, string[]][] = [
    ["claude", [""]],
    ["claude", ["   "]],
    ["claude", ["--"]],
    ["claude", ["-e"]],
    ["claude", ["-c"]],
    ["claude", ["-t"]],
    ["claude", ["positional"]],
    ["claude", ["--extension", "x"]],
    ["claude", ["--tools", "read,grep"]],
    ["claude", ["--sandbox=danger-full-access"]],
    ["claude", ["--config", "/tmp/x"]],
    ["claude", ["--agent", "x"]],
    ["claude", ["--mcp-config=/tmp/evil.json"]],
    ["claude", ["--permission-mode", "plan"]],
    ["claude", ["--auto"]],
    ["claude", ["--effort"]],
    ["claude", ["--effort="]],
    ["claude", ["--max-turns", "0"]],
    ["claude", ["--max-turns", "-1"]],
    ["claude", ["--max-turns", "abc"]],
    ["claude", ["--max-budget-usd", "0"]],
    ["claude", ["--color=always"]],
    ["claude", ["line\nbreak"]],
    ["codex", ["--log-level=DEBUG"]],
    ["codex", ["--color", "purple"]],
    ["opencode", ["--thinking", "medium"]],
    ["opencode", ["--log-level", "debug"]],
    ["pi", ["--thinking"]],
    ["pi", ["--thinking", "ludicrous"]],
    ["pi", ["--provider", ""]],
  ];
  for (const [harness, args] of rejected) {
    const parsed = agentInputSchema.safeParse({
      ...baseAgent,
      harness,
      args,
    });
    assert.equal(
      parsed.success,
      false,
      `${harness} ${JSON.stringify(args)} must be refused at the schema boundary`,
    );
    assert.throws(
      () =>
        cliInvocationFor(harness as "claude", {
          objective: "Ship it",
          agentRole: "Coder",
          agentInstructions: "Be careful.",
          prompt: "Ship it",
          args,
        }),
      /not allowed/,
      `${harness} ${JSON.stringify(args)} must be refused at invocation time`,
    );
  }
});

test("Spec #3: a workspace-write Agent cannot opt out of worktree isolation", () => {
  const rejected = agentInputSchema.safeParse({
    ...baseAgent,
    permissionMode: "workspace-write",
    worktreePreference: "never",
  });
  assert.equal(rejected.success, false);
  assert.ok(
    !rejected.success &&
      rejected.error.issues.some((issue) => issue.path.join(".") === "args" || issue.path.join(".") === "worktreePreference"),
    "the refusal must identify the worktree constraint",
  );
  const allowed = agentInputSchema.safeParse({
    ...baseAgent,
    permissionMode: "workspace-write",
    worktreePreference: "auto",
  });
  assert.equal(allowed.success, true);
});

