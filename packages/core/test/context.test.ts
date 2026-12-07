import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MAX_RECENT_TURNS,
  buildTurnContext,
  stableHash,
} from "@kuro/core";

const BASE = {
  agentRole: "Implementer",
  agentInstructions: "Make the smallest change that passes the tests.",
  projectInstructions: "# Project\nRun pnpm test before you finish.",
} as const;

test("the static prefix hash is byte-identical across summary, request, and mode changes", () => {
  const first = buildTurnContext({
    ...BASE,
    mode: "fresh",
    threadSummary: "Thread started.",
    recentTurns: [{ role: "user", content: "hello" }],
    currentRequest: "Add a Diff endpoint",
  });
  const second = buildTurnContext({
    ...BASE,
    mode: "fresh",
    threadSummary: "A much longer, rewritten rolling summary.",
    recentTurns: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "On it." },
    ],
    currentRequest: "Now revert the last file change",
  });
  const handoff = buildTurnContext({
    ...BASE,
    mode: "handoff",
    handoffNote: "Switching from Codex to Claude.",
    currentRequest: "Continue.",
  });
  const resume = buildTurnContext({
    ...BASE,
    mode: "native_resume",
    currentRequest: "Continue.",
  });

  assert.equal(first.staticPrefixHash, second.staticPrefixHash);
  assert.equal(first.staticPrefixHash, handoff.staticPrefixHash);
  assert.equal(first.staticPrefixHash, resume.staticPrefixHash);
  assert.equal(first.staticPrefixHash, stableHash(first.staticPrefix));
  assert.ok(first.staticPrefix.includes("Implementer"));
  assert.ok(first.staticPrefix.includes("pnpm test"));
  // Volatile state never leaks into the cacheable prefix.
  assert.ok(!first.staticPrefix.includes("Add a Diff endpoint"));
  assert.ok(!first.staticPrefix.includes("Thread started."));
});

test("a blank project instruction file contributes nothing and does not shift the hash", () => {
  const without = buildTurnContext({
    agentRole: "Implementer",
    agentInstructions: BASE.agentInstructions,
    projectInstructions: "   ",
    mode: "fresh",
    currentRequest: "Go",
  });
  const nulled = buildTurnContext({
    agentRole: "Implementer",
    agentInstructions: BASE.agentInstructions,
    projectInstructions: null,
    mode: "fresh",
    currentRequest: "Go",
  });
  assert.equal(without.staticPrefixHash, nulled.staticPrefixHash);
  assert.ok(!without.staticPrefix.includes("# Project instructions"));
});

test("native_resume sends only the new request as the whole prompt", () => {
  const built = buildTurnContext({
    ...BASE,
    mode: "native_resume",
    threadSummary: "This summary must not be re-sent.",
    handoffNote: "This note must not be re-sent either.",
    recentTurns: [{ role: "user", content: "earlier turn" }],
    currentRequest: "  Fix the failing typecheck.  ",
  });
  assert.ok(!built.prompt.includes("Implementer"));
  assert.ok(!built.prompt.includes("This summary must not be re-sent."));
  assert.ok(!built.prompt.includes("This note must not be re-sent either."));
  assert.ok(!built.prompt.includes("earlier turn"));
  assert.ok(built.prompt.includes("Fix the failing typecheck."));
  assert.equal(built.prompt, built.dynamicSuffix);
});

test("fresh and handoff carry the static prefix, handoff note, summary, and a capped turn tail", () => {
  const recentTurns = Array.from({ length: DEFAULT_MAX_RECENT_TURNS + 3 }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `turn-${index}`,
  }));

  const fresh = buildTurnContext({
    ...BASE,
    mode: "fresh",
    threadSummary: "Rolling summary.",
    recentTurns,
    currentRequest: "Ship it",
  });
  assert.ok(fresh.prompt.startsWith(fresh.staticPrefix));
  assert.ok(fresh.prompt.includes("Rolling summary."));
  assert.ok(fresh.prompt.includes("turn-8"));
  assert.ok(!fresh.prompt.includes("turn-2"));
  assert.equal(fresh.prompt, `${fresh.staticPrefix}\n\n${fresh.dynamicSuffix}`);

  const handoff = buildTurnContext({
    ...BASE,
    mode: "handoff",
    handoffNote: "Codex hit a sandbox limit; Claude continues.",
    recentTurns,
    currentRequest: "Ship it",
  });
  assert.ok(handoff.prompt.includes("Codex hit a sandbox limit; Claude continues."));
  assert.ok(handoff.prompt.includes("turn-8"));
});

test("maxRecentTurns bounds the tail explicitly and 0 disables it", () => {
  const recentTurns = [
    { role: "user" as const, content: "u1" },
    { role: "assistant" as const, content: "a1" },
    { role: "user" as const, content: "u2" },
  ];
  const capped = buildTurnContext({
    ...BASE,
    mode: "fresh",
    recentTurns,
    currentRequest: "Go",
    maxRecentTurns: 2,
  });
  assert.ok(capped.dynamicSuffix.includes("a1"));
  assert.ok(capped.dynamicSuffix.includes("u2"));
  assert.ok(!capped.dynamicSuffix.includes("u1"));

  const none = buildTurnContext({
    ...BASE,
    mode: "fresh",
    recentTurns,
    currentRequest: "Go",
    maxRecentTurns: 0,
  });
  assert.ok(!none.dynamicSuffix.includes("u2"));
  assert.ok(none.dynamicSuffix.includes("# Current request"));
});
