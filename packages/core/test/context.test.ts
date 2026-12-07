import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MAX_RECENT_TURNS,
  HANDOFF_MAX_CHANGED_FILES,
  buildHandoffSummary,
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

/* ---------------------------------------------------------------------------
 * `buildHandoffSummary` — the cross-Harness mid-thread handoff block
 * ------------------------------------------------------------------------- */

test("buildHandoffSummary answers null when a Thread has nothing to hand off", () => {
  assert.equal(buildHandoffSummary({}), null);
  assert.equal(buildHandoffSummary({ olderTurns: [], subtasks: [], changedFiles: [] }), null);
  assert.equal(
    buildHandoffSummary({
      olderTurns: [{ role: "user", content: "   " }],
      subtasks: [],
      changedFiles: ["  ", ""],
    }),
    null,
  );
  // A zero budget can carry no context, so it is "nothing", not an empty string.
  assert.equal(
    buildHandoffSummary({
      changedFiles: ["src.ts"],
      maxChars: 0,
    }),
    null,
  );
});

test("buildHandoffSummary renders earlier turns, delegated sub-tasks, and modified files", () => {
  const summary = buildHandoffSummary({
    olderTurns: [
      { role: "user", content: "Analyse the billing module\nand report back" },
      { role: "assistant", content: "Analysed it; found two call sites." },
    ],
    subtasks: [
      {
        agentLabel: "Researcher",
        harnessId: "codex",
        state: "done",
        summary: "Mapped the pricing flow.",
        decisions: ["Keep the existing schema", "Defer the migration"],
        artifacts: ["docs/pricing.md"],
      },
      {
        agentLabel: "Verifier",
        harnessId: "claude",
        state: "failed",
        error: "typecheck failed",
      },
    ],
    changedFiles: ["src/billing.ts", "src/pricing.ts", "src/billing.ts"],
  });

  assert.ok(summary !== null);
  // One compact line per turn: the newline inside a turn never survives.
  assert.match(summary, /### Earlier conversation\n- User: Analyse the billing module and report back\n- Assistant: Analysed it; found two call sites\./);
  assert.match(summary, /### Delegated subtasks/);
  assert.match(summary, /- Researcher \[codex\] done: Mapped the pricing flow\./);
  assert.match(summary, /  - decisions: Keep the existing schema; Defer the migration/);
  assert.match(summary, /  - artifacts: docs\/pricing\.md/);
  assert.match(summary, /- Verifier \[claude\] failed: typecheck failed/);
  // Modified files are deduplicated AND sorted, so two identical states agree.
  assert.match(summary, /### Modified workspace files\n- src\/billing\.ts\n- src\/pricing\.ts/);
  assert.equal(summary?.match(/src\/billing\.ts/g)?.length, 1);
});

test("buildHandoffSummary is deterministic and insensitive to input file order", () => {
  const render = (changedFiles: readonly string[]): string | null =>
    buildHandoffSummary({
      olderTurns: [{ role: "user", content: "Ask" }],
      subtasks: [
        { agentLabel: "A", harnessId: "claude", state: "done", summary: "did it" },
      ],
      changedFiles,
    });
  const first = render(["a.ts", "b.ts", "c.ts"]);
  const second = render(["c.ts", "a.ts", "b.ts"]);
  assert.equal(first, second);
  assert.equal(render(["a.ts", "b.ts", "c.ts"]), first);
});

test("buildHandoffSummary caps the file list and reports the remainder", () => {
  const changedFiles = Array.from(
    { length: HANDOFF_MAX_CHANGED_FILES + 5 },
    (_value, index) => `file-${String(index).padStart(3, "0")}.ts`,
  );
  const summary = buildHandoffSummary({ changedFiles });
  assert.ok(summary !== null);
  assert.match(summary, /file-000\.ts/);
  assert.match(summary, /file-039\.ts/);
  assert.ok(!summary.includes("file-040.ts"));
  assert.match(summary, /- … and 5 more/);
  assert.equal(summary.match(/^- /gm)?.length, HANDOFF_MAX_CHANGED_FILES + 1);
});

test("buildHandoffSummary keeps the most recent earlier turns when the budget is tight", () => {
  const olderTurns = Array.from({ length: 24 }, (_value, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `older-turn-${String(index).padStart(2, "0")} ${"x".repeat(100)}`,
  }));
  const summary = buildHandoffSummary({ olderTurns, maxChars: 600 });
  assert.ok(summary !== null);
  assert.ok(summary.length <= 600);
  // The newest earlier turn survives; the oldest ones are dropped first.
  assert.match(summary, /older-turn-23/);
  assert.ok(!summary.includes("older-turn-00"));
});

test("buildHandoffSummary never splits a surrogate pair when it truncates", () => {
  const olderTurns = Array.from({ length: 40 }, () => ({
    role: "user" as const,
    content: "🛠️".repeat(60),
  }));
  const subtask = {
    agentLabel: "Researcher",
    harnessId: "codex" as const,
    state: "done" as const,
    summary: "🎯".repeat(80),
  };
  for (const maxChars of [64, 200, 401, 1000, 4000]) {
    const summary = buildHandoffSummary({ olderTurns, subtasks: [subtask], maxChars });
    assert.ok(summary !== null);
    assert.ok(summary.length <= maxChars, `budget ${maxChars} respected`);
    assert.doesNotMatch(summary, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    assert.doesNotMatch(summary, /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
  }
});

test("the static prefix hash is byte-identical whether or not a handoff summary is carried", () => {
  const summary = buildHandoffSummary({
    olderTurns: [{ role: "user", content: "Earlier ask" }],
    changedFiles: ["src/a.ts"],
  });
  assert.ok(summary !== null);

  const plain = buildTurnContext({ ...BASE, mode: "fresh", currentRequest: "Go" });
  const handoff = buildTurnContext({
    ...BASE,
    mode: "handoff",
    handoffNote: "claude -> codex",
    threadSummary: summary,
    recentTurns: [{ role: "user", content: "Earlier ask" }],
    currentRequest: "Go",
  });
  const switchedSummary = buildTurnContext({
    ...BASE,
    mode: "handoff",
    threadSummary: "A completely different summary.",
    currentRequest: "Go",
  });

  assert.equal(plain.staticPrefixHash, handoff.staticPrefixHash);
  assert.equal(plain.staticPrefixHash, switchedSummary.staticPrefixHash);
  assert.equal(handoff.staticPrefix, switchedSummary.staticPrefix);
  // The summary itself is volatile, so it lives in the dynamic suffix only.
  assert.ok(handoff.dynamicSuffix.includes(summary));
  assert.ok(!handoff.staticPrefix.includes("### Earlier conversation"));
});
