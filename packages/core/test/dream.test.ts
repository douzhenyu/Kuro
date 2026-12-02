import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeDreamPlan,
  isBudgetOnlyExclusion,
  isDreamProtectedRule,
  isExplicitlyObsolete,
  normalizeDreamRule,
} from "../src/dream.ts";

const ZERO = {
  includedCount: 0,
  excludedByBudgetCount: 0,
  frictionCount: 0,
  lastIncludedAt: null,
};

const USED = {
  includedCount: 4,
  excludedByBudgetCount: 0,
  frictionCount: 0,
  lastIncludedAt: "2025-01-02T00:00:00.000Z",
};

test("Dream merges a duplicate rule and keeps the copy with usage evidence", () => {
  const plan = analyzeDreamPlan({
    habits: [
      {
        id: "alpha",
        title: "Alpha",
        locked: false,
        body: "- Always run the formatter before committing.\n- Keep commits small.",
      },
      {
        id: "beta",
        title: "Beta",
        locked: false,
        body: "- Keep commits small.\n- Prefer early returns.",
      },
    ],
    relativePaths: {
      alpha: "habits/global/alpha.md",
      beta: "habits/global/beta.md",
    },
    usage: [
      { habitId: "alpha", evidence: USED },
      { habitId: "beta", evidence: ZERO },
    ],
  });
  const merges = plan.actions.filter((action) => action.kind === "merge");
  assert.equal(merges.length, 1);
  const [merge] = merges;
  assert.equal(merge?.targetText, "- Keep commits small.");
  // Alpha has stronger evidence, so the surviving copy is Alpha's.
  assert.equal(merge?.survivor?.habitId, "alpha");
  assert.equal(merge?.habitId, "beta");
});

test("Dream skips locked documents entirely", () => {
  const plan = analyzeDreamPlan({
    habits: [
      {
        id: "locked",
        title: "Locked",
        locked: true,
        body: "- Keep commits small.",
      },
      {
        id: "open",
        title: "Open",
        locked: false,
        body: "- Keep commits small.",
      },
    ],
    usage: [],
  });
  assert.equal(plan.actions.length, 0);
});

test("Dream never targets a user-protective or escalation rule", () => {
  assert.equal(
    isDreamProtectedRule("Never merge without explicit user approval."),
    true,
  );
  assert.equal(
    isDreamProtectedRule("Never bypass the permission gate."),
    true,
  );
  const plan = analyzeDreamPlan({
    habits: [
      {
        id: "one",
        title: "One",
        locked: false,
        body: "- Never merge without explicit user approval.",
      },
      {
        id: "two",
        title: "Two",
        locked: false,
        body: "- Never merge without explicit user approval.",
      },
    ],
    usage: [],
  });
  assert.equal(plan.actions.length, 0);
  assert.ok(plan.skipped.some((skip) => skip.reason.includes("protects approval")));
});

test("a rule only excluded by the runtime Context Budget is never archived", () => {
  const evidence = {
    includedCount: 0,
    excludedByBudgetCount: 9,
    frictionCount: 0,
    lastIncludedAt: null,
  };
  assert.equal(isBudgetOnlyExclusion(evidence), true);
  const plan = analyzeDreamPlan({
    habits: [
      {
        id: "rare",
        title: "Rare but valuable",
        locked: false,
        body: "- Verify migrations against a production snapshot.",
      },
    ],
    usage: [{ habitId: "rare", evidence }],
  });
  assert.equal(plan.actions.length, 0);
  assert.equal(plan.budgetOnlyRuleCount, 1);
});

test("archive requires an explicit deprecation marker, never low frequency", () => {
  assert.equal(isExplicitlyObsolete("[obsolete] Old deploy ritual."), true);
  assert.equal(isExplicitlyObsolete("deprecated: use pnpm."), true);
  assert.equal(isExplicitlyObsolete("Never use deprecated APIs."), false);
  const plan = analyzeDreamPlan({
    habits: [
      {
        id: "old",
        title: "Old",
        locked: false,
        body: "- [obsolete] Deploy with the legacy shell script.\n- Keep PRs small.",
      },
    ],
    usage: [
      {
        habitId: "old",
        evidence: {
          includedCount: 0,
          excludedByBudgetCount: 5,
          frictionCount: 0,
          lastIncludedAt: null,
        },
      },
    ],
  });
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0]?.kind, "archive");
  assert.equal(plan.actions[0]?.targetText, "- [obsolete] Deploy with the legacy shell script.");
});

test("Dream resolves a contradiction in favour of the evidenced rule", () => {
  const plan = analyzeDreamPlan({
    habits: [
      {
        id: "old",
        title: "Old",
        locked: false,
        body: "- Always use npm for dependency installs.",
      },
      {
        id: "new",
        title: "New",
        locked: false,
        body: "- Never use npm for dependency installs.",
      },
    ],
    usage: [
      { habitId: "old", evidence: ZERO },
      { habitId: "new", evidence: USED },
    ],
  });
  const conflicts = plan.actions.filter(
    (action) => action.kind === "resolve-conflict",
  );
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]?.targetText, "- Always use npm for dependency installs.");
  assert.equal(conflicts[0]?.survivor?.habitId, "new");
});

test("Dream planning is deterministic and bounded", () => {
  const input = {
    habits: [
      {
        id: "a",
        title: "A",
        locked: false,
        body: [
          "- Keep commits small.",
          "- Prefer early returns.",
          "- Name boolean variables as questions.",
        ].join("\n"),
      },
      {
        id: "b",
        title: "B",
        locked: false,
        body: [
          "- Keep commits small.",
          "- Prefer early returns.",
          "- Name boolean variables as questions.",
        ].join("\n"),
      },
    ],
    usage: [],
    maxActions: 1,
  };
  const first = analyzeDreamPlan(input);
  const second = analyzeDreamPlan(input);
  assert.deepEqual(
    first.actions.map((action) => action.key),
    second.actions.map((action) => action.key),
  );
  assert.equal(first.actions.length, 1);
  assert.ok(first.skipped.some((skip) => skip.reason.includes("reviewability cap")));
});

test("rule normalization ignores list markers, case, and trailing punctuation", () => {
  assert.equal(
    normalizeDreamRule("- Always Run The Tests."),
    normalizeDreamRule("* always run the tests"),
  );
});
