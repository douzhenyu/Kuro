import assert from "node:assert/strict";
import test from "node:test";
import {
  compileMissionContext,
  detectPinCandidate,
  estimateTokens,
  extractPinText,
  stableHash,
  type CompileMissionContextInput,
  type ContextRule,
} from "../src/index.ts";

function rule(overrides: Partial<ContextRule> & Pick<ContextRule, "id">): ContextRule {
  return {
    id: overrides.id,
    title: overrides.title ?? overrides.id,
    scope: overrides.scope ?? "global",
    priority: overrides.priority ?? "normal",
    locked: overrides.locked ?? false,
    body: overrides.body ?? "Keep the guardrail concrete.",
  };
}

function input(
  overrides: Partial<CompileMissionContextInput> = {},
): CompileMissionContextInput {
  return {
    missionId: "mission-1",
    agent: {
      id: "solo-engineer",
      role: "Solo Engineer",
      instructions: "Implement focused changes and verify them.",
    },
    objective: "Add a health check endpoint",
    habits: [],
    skills: [],
    pins: [],
    brief: {
      goal: "Ship the endpoint",
      settledDecisions: ["Use the existing router"],
      workspaceState: {
        branch: "main",
        modifiedFiles: ["src/app.ts"],
        statusSummary: "clean",
      },
    },
    recentTurns: [],
    handoff: null,
    ...overrides,
  };
}

test("identical Habits and Agent role yield a byte-stable static prefix across volatile turns", () => {
  const habits = [
    rule({ id: "global-a", priority: "high", locked: true }),
    rule({ id: "project-a", scope: "project" }),
  ];
  const first = compileMissionContext(
    input({
      habits,
      objective: "First request",
      pins: [{ id: "pin-1", text: "Never touch legacy auth" }],
      recentTurns: [{ id: "turn-1", role: "assistant", content: "Done" }],
    }),
  );
  const second = compileMissionContext(
    input({
      habits,
      objective: "A much longer second request that adds new volatile state",
      pins: [{ id: "pin-2", text: "Always run the integration tests" }],
      recentTurns: [
        { id: "turn-1", role: "assistant", content: "Done" },
        { id: "turn-2", role: "user", content: "Now the follow-up" },
      ],
      handoff: {
        fromHarness: "claude",
        toHarness: "codex",
        reason: "harness_switch",
      },
    }),
  );

  assert.equal(first.staticPrefix, second.staticPrefix);
  assert.equal(first.staticPrefixHash, second.staticPrefixHash);
  assert.notEqual(first.contentHash, second.contentHash);
  assert.notEqual(first.staticPrefix, first.prompt);
});

test("the Context Compiler orders static layers before volatile layers", () => {
  const compiled = compileMissionContext(
    input({
      habits: [
        rule({ id: "global-rule", priority: "high" }),
        rule({ id: "project-rule", scope: "project" }),
      ],
      pins: [{ id: "pin-1", text: "Never edit generated clients" }],
    }),
  );

  const agentIndex = compiled.prompt.indexOf("# Agent role:");
  const globalIndex = compiled.prompt.indexOf("Habit [global-rule]");
  const projectIndex = compiled.prompt.indexOf("Habit [project-rule]");
  const briefIndex = compiled.prompt.indexOf("## Mission brief");
  const pinIndex = compiled.prompt.indexOf("## Mission pins");
  const objectiveIndex = compiled.prompt.indexOf("## Current request");

  assert.ok(agentIndex >= 0);
  assert.ok(agentIndex < globalIndex, "Agent role precedes Global habits");
  assert.ok(globalIndex < projectIndex, "Global habits precede Project habits");
  assert.ok(projectIndex < briefIndex, "static Habits precede the Mission Brief");
  assert.ok(briefIndex < pinIndex, "the Brief precedes Pins");
  assert.ok(pinIndex < objectiveIndex, "the current request is last");
});

test("low-priority rules are filtered under the runtime budget and reported, not deleted", () => {
  const normalBody = "L".repeat(200);
  const compiled = compileMissionContext(
    input({
      capTokens: 200,
      agent: { id: "solo-engineer", role: "Solo Engineer", instructions: "Do." },
      habits: [
        rule({ id: "high-rule", priority: "high", body: "Be precise." }),
        rule({ id: "normal-rule", priority: "normal", body: normalBody }),
      ],
    }),
  );

  assert.ok(compiled.includedRuleIds.includes("high-rule"));
  assert.deepEqual(compiled.excludedRuleIds, ["normal-rule"]);
  assert.ok(!compiled.prompt.includes(normalBody));
  assert.ok(
    compiled.tokenEstimate > 0,
    "the snapshot still reports the delivered token estimate",
  );
});

test("an oversized high-priority rule never admits a smaller normal-priority rule ahead of it", () => {
  const hugeHigh = "H".repeat(400);
  const compiled = compileMissionContext(
    input({
      capTokens: 200,
      agent: { id: "solo-engineer", role: "Solo Engineer", instructions: "Do." },
      habits: [
        rule({ id: "high-huge", priority: "high", body: hugeHigh }),
        rule({ id: "normal-tiny", priority: "normal", body: "Tiny." }),
      ],
    }),
  );

  assert.deepEqual(compiled.includedRuleIds, []);
  assert.deepEqual(compiled.excludedRuleIds, ["high-huge", "normal-tiny"]);
  assert.ok(!compiled.prompt.includes("Tiny."));
});

test("native_resume keeps the static prefix byte-stable while omitting redundant history from the volatile suffix", () => {
  const habits = [
    rule({ id: "global-a", priority: "high", locked: true }),
    rule({ id: "project-a", scope: "project" }),
  ];
  const fresh = compileMissionContext(
    input({
      habits,
      mode: "fresh",
      objective: "Initial objective",
      pins: [{ id: "pin-1", text: "Never edit generated clients", locked: true }],
      recentTurns: [{ id: "turn-1", role: "assistant", content: "Prior reply" }],
    }),
  );
  const resumed = compileMissionContext(
    input({
      habits,
      mode: "native_resume",
      objective: "Follow-up objective",
      pins: [{ id: "pin-1", text: "Never edit generated clients", locked: true }],
      recentTurns: [{ id: "turn-1", role: "assistant", content: "Prior reply" }],
    }),
  );

  assert.equal(resumed.staticPrefix, fresh.staticPrefix);
  assert.equal(resumed.staticPrefixHash, fresh.staticPrefixHash);
  assert.ok(resumed.prompt.includes("## Current request"));
  assert.ok(resumed.prompt.includes("[locked] Never edit generated clients"));
  assert.ok(!resumed.prompt.includes("## Recent canonical turns"));
  assert.ok(!resumed.prompt.includes("## Mission brief"));
});

test("a synchronization notice is rendered once: only a native_resume turn needs the volatile section", () => {
  const notice =
    "[Leader synchronization] Human intervention in Worker Run run-1: use the helper";
  // `fresh` and `handoff` rebuild the Mission Brief + transcript, which already
  // carry the notice, so the dedicated section must not duplicate it.
  for (const mode of ["fresh", "handoff"] as const) {
    const compiled = compileMissionContext(
      input({
        mode,
        syncNotices: [notice],
        brief: {
          goal: "Ship the endpoint",
          settledDecisions: [notice],
          workspaceState: {
            branch: "main",
            modifiedFiles: [],
            statusSummary: "clean",
          },
        },
        recentTurns: [{ id: "turn-1", role: "user", content: notice }],
        handoff:
          mode === "handoff"
            ? {
                fromHarness: "claude",
                toHarness: "claude",
                reason: "resume_unavailable",
              }
            : null,
      }),
    );
    assert.match(
      compiled.volatileSuffix,
      /use the helper/,
      `${mode} still reconstructs the notice from the Brief/transcript`,
    );
    assert.doesNotMatch(
      compiled.volatileSuffix,
      /Leader synchronization notices/,
      `${mode} must not add the dedicated section twice`,
    );
  }

  // `native_resume` sends neither the Brief nor the transcript, so its volatile
  // suffix is the only place the notice can reach the Leader.
  const native = compileMissionContext(
    input({ mode: "native_resume", syncNotices: [notice] }),
  );
  assert.match(native.volatileSuffix, /Leader synchronization notices/);
  assert.match(native.volatileSuffix, /use the helper/);
});

test("handoff mode renders included active Habit bodies and excludes budget-evicted Habits", () => {
  const evictedBody = "E".repeat(300);
  const compiled = compileMissionContext(
    input({
      capTokens: 220,
      mode: "handoff",
      agent: { id: "solo-engineer", role: "Solo Engineer", instructions: "Do." },
      habits: [
        rule({ id: "high-rule", priority: "high", title: "Strict Types", body: "No any." }),
        rule({ id: "normal-rule", priority: "normal", title: "Verbose", body: evictedBody }),
      ],
      skills: [{ id: "tdd", name: "tdd", version: "abc:123", content: "Write a failing test first." }],
      handoff: { fromHarness: "claude", toHarness: "codex", reason: "harness_switch" },
    }),
  );

  assert.deepEqual(compiled.includedRuleIds, ["high-rule"]);
  assert.deepEqual(compiled.excludedRuleIds, ["normal-rule"]);
  assert.ok(compiled.staticPrefix.includes("No any."));
  assert.ok(compiled.prompt.includes("- [high-rule] Strict Types"));
  assert.equal(
    compiled.prompt.split("No any.").length - 1,
    1,
    "active Habit body is emitted once in the static prefix rather than doubled in the handoff suffix",
  );
  assert.ok(!compiled.prompt.includes("normal-rule"));
  assert.ok(compiled.staticPrefix.includes("Write a failing test first."));
});

test("every Pin is injected in full even when it exceeds the context budget", () => {
  const longPin = `Never change ${"the legacy auth module ".repeat(40)}without approval`;
  const compiled = compileMissionContext(
    input({
      capTokens: 10,
      pins: [{ id: "pin-long", text: longPin }],
    }),
  );

  assert.ok(compiled.prompt.includes(longPin.trim()));
  assert.ok(
    compiled.tokenEstimate > estimateTokens(longPin),
    "the Pin is never truncated to fit the budget",
  );
});

test("a correction yields one deterministic Pin text while detectPinCandidate stays UI-short", () => {
  const message =
    "Never touch the legacy auth module; always add a regression test before changing it.";
  assert.equal(extractPinText(message), message);
  assert.equal(extractPinText("Please add a health endpoint"), null);
  const short = detectPinCandidate(message);
  assert.ok(short);
  assert.ok(short.length <= 73);
  assert.ok(short.endsWith("…"));
});

test("content hashes are deterministic and change with the delivered bytes", () => {
  assert.equal(stableHash("same"), stableHash("same"));
  assert.notEqual(stableHash("same"), stableHash("different"));
  assert.match(stableHash("same"), /^[0-9a-f]{16}$/);
});
