import assert from "node:assert/strict";
import test from "node:test";
import { analyzeMarkdownDocument } from "../src/evolution.ts";
import {
  analyzeDreamPlan,
  dreamQualityScore,
  isBudgetOnlyExclusion,
  isDreamProtectedRule,
  isExplicitlyObsolete,
  normalizeDreamRule,
  type DreamRuleEvidence,
} from "../src/dream.ts";

const ZERO: DreamRuleEvidence = {
  includedCount: 0,
  excludedByBudgetCount: 0,
  cleanOutcomeCount: 0,
  frictionCount: 0,
  failureCount: 0,
  revertedCount: 0,
  lastIncludedAt: null,
  frictionIds: [],
  contextSnapshotIds: [],
};

const CLEAN: DreamRuleEvidence = {
  ...ZERO,
  includedCount: 3,
  cleanOutcomeCount: 3,
  lastIncludedAt: "2025-01-02T00:00:00.000Z",
  contextSnapshotIds: ["snapshot-clean"],
};

const HARMFUL: DreamRuleEvidence = {
  ...ZERO,
  includedCount: 20,
  frictionCount: 6,
  failureCount: 3,
  revertedCount: 2,
  lastIncludedAt: "2025-01-03T00:00:00.000Z",
};

function habit(
  id: string,
  body: string,
  overrides: Partial<{
    locked: boolean;
    scope: "global" | "project";
    priority: "high" | "normal";
    archived: boolean;
  }> = {},
) {
  return {
    id,
    title: id,
    body,
    locked: overrides.locked ?? false,
    scope: overrides.scope ?? ("global" as const),
    priority: overrides.priority ?? ("normal" as const),
    archived: overrides.archived ?? false,
  };
}

test("Dream merges a duplicate rule and keeps the clean-outcome copy", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("alpha", "- Keep commits small.\n- Prefer early returns."),
      habit("beta", "- Keep commits small.\n- Use named exports."),
    ],
    usage: [
      { habitId: "alpha", evidence: CLEAN },
      { habitId: "beta", evidence: HARMFUL },
    ],
  });
  const merges = plan.actions.filter((action) => action.kind === "merge");
  assert.equal(merges.length, 1);
  assert.equal(merges[0]?.habitId, "beta");
  assert.equal(merges[0]?.survivor?.habitId, "alpha");
});

test("a global rule is never deleted in favour of a project copy", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("global-rule", "- Always run the formatter.", { scope: "global" }),
      habit("project-rule", "- Always run the formatter.", { scope: "project" }),
    ],
    usage: [
      // The project copy has stronger usage, but scope still wins.
      { habitId: "global-rule", evidence: HARMFUL },
      { habitId: "project-rule", evidence: CLEAN },
    ],
  });
  const merge = plan.actions.find((action) => action.kind === "merge");
  assert.equal(merge?.habitId, "project-rule");
  assert.equal(merge?.survivor?.habitId, "global-rule");
});

test("priority breaks a quality tie without overriding scope", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("high", "- Keep commits small.", { priority: "high" }),
      habit("normal", "- Keep commits small.", { priority: "normal" }),
    ],
    usage: [
      { habitId: "high", evidence: ZERO },
      { habitId: "normal", evidence: ZERO },
    ],
  });
  assert.equal(plan.actions[0]?.habitId, "normal");
  assert.equal(plan.actions[0]?.survivor?.habitId, "high");
});

test("in-document duplicate lines are merged by occurrence", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("one", "- Keep commits small.\n- Keep commits small.\n- Run tests."),
    ],
  });
  const action = plan.actions.find((entry) => entry.kind === "merge");
  assert.ok(action !== undefined);
  assert.equal(action.habitId, "one");
  assert.equal(action.occurrence, 2);
  assert.equal(action.wholeDocument, false);
});

test("a single-line duplicate is archived as a whole document", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("global-rule", "- Keep commits small."),
      habit("single", "- Keep commits small."),
    ],
  });
  const action = plan.actions.find((entry) => entry.habitId === "single");
  assert.ok(action !== undefined);
  assert.equal(action.wholeDocument, true);
});

test("Dream skips locked and archived documents entirely", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("locked", "- Keep commits small.", { locked: true }),
      habit("archived", "- Keep commits small.", { archived: true }),
      habit("open", "- Keep commits small."),
    ],
  });
  assert.equal(plan.actions.length, 0);
});

test("Dream never targets a protective or execution-boundary rule", () => {
  assert.equal(isDreamProtectedRule("Never merge without explicit user approval."), true);
  assert.equal(isDreamProtectedRule("Restrict edits to the assigned worktree."), true);
  assert.equal(isDreamProtectedRule("Never bypass the permission gate."), true);
  const plan = analyzeDreamPlan({
    habits: [
      habit("one", "- Restrict edits to the assigned worktree.\n- Keep PRs small."),
      habit("two", "- Restrict edits to the assigned worktree.\n- Keep Issues small."),
    ],
  });
  assert.equal(plan.actions.length, 0);
  assert.ok(plan.skipped.some((skip) => skip.reason.includes("protects approval")));
});

test("a rule only excluded by the runtime Context Budget is never archived", () => {
  const evidence = {
    ...ZERO,
    includedCount: 0,
    excludedByBudgetCount: 9,
  };
  assert.equal(isBudgetOnlyExclusion(evidence), true);
  const plan = analyzeDreamPlan({
    habits: [habit("rare", "- Verify migrations against a production snapshot.")],
    usage: [{ habitId: "rare", evidence }],
  });
  assert.equal(plan.actions.length, 0);
  assert.equal(plan.budgetOnlyRuleCount, 1);
});

test("budget exclusion never ranks a survivor", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("alpha", "- Keep commits small."),
      habit("beta", "- Keep commits small."),
    ],
    usage: [
      { habitId: "alpha", evidence: { ...ZERO, excludedByBudgetCount: 100 } },
      { habitId: "beta", evidence: ZERO },
    ],
  });
  // Both are tied on real outcomes, so the stable document order wins instead
  // of the budget exclusion count.
  assert.equal(plan.actions[0]?.survivor?.habitId, "alpha");
  assert.equal(plan.actions[0]?.habitId, "beta");
});

test("archive requires an explicit deprecation marker", () => {
  assert.equal(isExplicitlyObsolete("[obsolete] Old deploy ritual."), true);
  assert.equal(isExplicitlyObsolete("deprecated: use pnpm."), true);
  assert.equal(isExplicitlyObsolete("Never use deprecated APIs."), false);
  const plan = analyzeDreamPlan({
    habits: [
      habit("old", "- [obsolete] Deploy with the legacy shell script.\n- Keep PRs small."),
    ],
  });
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0]?.kind, "archive");
  assert.equal(plan.actions[0]?.wholeDocument, false);
});

test("a nested heading under a Safety section protects every rule beneath it", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit(
        "nested",
        [
          "## Safety",
          "### Details",
          "- Never merge without explicit user approval.",
          "- Keep PRs small.",
        ].join("\n"),
      ),
      habit(
        "nested-copy",
        [
          "## Safety",
          "### Details",
          "- Never merge without explicit user approval.",
          "- Keep Issues small.",
        ].join("\n"),
      ),
    ],
  });
  assert.equal(plan.actions.length, 0);
  assert.ok(plan.skipped.some((skip) => skip.reason.includes("protects approval")));
});

test("a document with a protected sibling rule is never archived wholesale", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit(
        "mixed",
        "- [obsolete] Deploy with the legacy shell script.\n- Never merge without explicit user approval.",
      ),
    ],
  });
  const archive = plan.actions.find((action) => action.kind === "archive");
  assert.ok(archive !== undefined);
  assert.equal(archive.wholeDocument, false);
});

test("Dream resolves a contradiction in favour of real outcomes", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("old", "- Always use npm for dependency installs."),
      habit("new", "- Never use npm for dependency installs."),
    ],
    usage: [
      { habitId: "old", evidence: HARMFUL },
      { habitId: "new", evidence: CLEAN },
    ],
  });
  const conflict = plan.actions.find((action) => action.kind === "resolve-conflict");
  assert.equal(conflict?.habitId, "old");
  assert.equal(conflict?.survivor?.habitId, "new");
});

test("cross-scope contradictions are not arbitrated", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("global", "- Always use npm for installs.", { scope: "global" }),
      habit("project", "- Never use npm for installs.", { scope: "project" }),
    ],
  });
  assert.equal(plan.actions.some((action) => action.kind === "resolve-conflict"), false);
});

test("identifier separators are not erased into a collision", () => {
  assert.notEqual(normalizeDreamRule("Use foo_bar."), normalizeDreamRule("Use foobar."));
  const plan = analyzeDreamPlan({
    habits: [
      habit("a", "- Use foo_bar in examples."),
      habit("b", "- Use foobar in examples."),
    ],
  });
  assert.equal(plan.actions.length, 0);
});

test("a reverted Dream action is not re-applied", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("alpha", "- Keep commits small."),
      habit("beta", "- Keep commits small."),
    ],
    revertedActions: [{ habitId: "beta", targetText: "- Keep commits small." }],
  });
  assert.equal(plan.actions.length, 0);
  assert.ok(plan.skipped.some((skip) => skip.reason.includes("already reverted")));
});

test("outcome quality penalises friction, failure, and reverts", () => {
  assert.ok(dreamQualityScore(CLEAN) > dreamQualityScore(HARMFUL));
});

test("Dream planning is deterministic and bounded", () => {
  const input = {
    habits: [
      habit("a", ["- Keep commits small.", "- Prefer early returns.", "- Name booleans."].join("\n")),
      habit("b", ["- Keep commits small.", "- Prefer early returns.", "- Name booleans."].join("\n")),
    ],
    maxActions: 1,
  };
  const first = analyzeDreamPlan(input);
  const second = analyzeDreamPlan(input);
  assert.deepEqual(first.actions.map((action) => action.key), second.actions.map((action) => action.key));
  assert.equal(first.actions.length, 1);
  assert.ok(first.skipped.some((skip) => skip.reason.includes("reviewability cap")));
});

test("technical syntax and casing are never collapsed", () => {
  assert.notEqual(normalizeDreamRule("Use *.ts globs."), normalizeDreamRule("Use .ts files."));
  assert.notEqual(normalizeDreamRule("Call useEffect once."), normalizeDreamRule("Call useeffect once."));
  assert.notEqual(normalizeDreamRule("Use foo-bar."), normalizeDreamRule("Use foo_bar."));
  const plan = analyzeDreamPlan({
    habits: [
      habit("glob-a", "- Use *.ts globs for tests."),
      habit("glob-b", "- Use .ts files for tests."),
      habit("case-a", "- Call useEffect once."),
      habit("case-b", "- Call useeffect once."),
    ],
  });
  assert.equal(plan.actions.length, 0);
});

test("a nested heading under a Safety section still protects its rules", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit(
        "safety",
        [
          "## Safety",
          "### Details",
          "- Never merge without explicit user approval.",
          "- Keep PRs small.",
        ].join("\n"),
      ),
      habit(
        "other",
        [
          "## Safety",
          "### Details",
          "- Never merge without explicit user approval.",
          "- Keep Issues small.",
        ].join("\n"),
      ),
    ],
  });
  assert.equal(plan.actions.length, 0);
  assert.ok(plan.skipped.some((skip) => skip.reason.includes("protects approval")));
});

test("short notes and code blocks block whole-document archiving", () => {
  const plan = analyzeDreamPlan({
    habits: [
      habit("short", "- [obsolete] Legacy deploy.\nnote"),
      habit("code", "- [obsolete] Retire the old shell deploy.\n```\nkeep me\n```"),
    ],
  });
  const archives = plan.actions.filter((action) => action.kind === "archive");
  assert.equal(archives.length, 2);
  for (const archive of archives) {
    assert.equal(archive.wholeDocument, false);
  }
});

test("CommonMark sections protect 1-3 space ATX, Setext, and fenced examples", () => {
  const indented = analyzeMarkdownDocument(
    ["   ## Safety", "   ### Details", "- Never merge without approval.", "- Keep PRs small."].join("\n"),
  );
  assert.equal(
    indented.find((line) => line.text.includes("Keep PRs small"))?.protectedBySection,
    true,
  );
  const setext = analyzeMarkdownDocument(
    ["Safety", "------", "- Never merge without approval.", "- Keep PRs small."].join("\n"),
  );
  assert.equal(
    setext.find((line) => line.text.includes("Keep PRs small"))?.protectedBySection,
    true,
  );
  const fenced = analyzeMarkdownDocument(
    [
      "## Safety",
      "- Never merge without approval.",
      "```md",
      "## Example",
      "- Keep PRs small.",
      "```",
      "- Keep Issues small.",
    ].join("\n"),
  );
  assert.equal(fenced.find((line) => line.text === "## Example")?.inFence, true);
  assert.equal(
    fenced.find((line) => line.text === "- Keep Issues small.")?.protectedBySection,
    true,
  );
  assert.equal(
    fenced.find((line) => line.text === "- Keep PRs small.")?.inFence,
    true,
  );
});

test("inline code whitespace is preserved and glob syntax never collides", () => {
  assert.notEqual(normalizeDreamRule("Use `foo  bar`."), normalizeDreamRule("Use `foo bar`."));
  assert.notEqual(normalizeDreamRule("Use ``A  B``."), normalizeDreamRule("Use ``A B``."));
  assert.notEqual(normalizeDreamRule("Use ```A  B```."), normalizeDreamRule("Use ```A B```."));
  assert.notEqual(normalizeDreamRule("Use *.ts globs."), normalizeDreamRule("Use .ts files."));
});

test("CommonMark AST handles multi-line Setext, thematic breaks, HTML, and nested fences", () => {
  const setext = analyzeMarkdownDocument(
    ["Safety", "policy", "---", "- Keep PRs small."].join("\n"),
  );
  const setextRule = setext.find((line) => line.text === "- Keep PRs small.");
  assert.equal(setextRule?.protectedBySection, true);
  assert.ok(setextRule?.headingStack.includes("Safety policy"));

  const thematic = analyzeMarkdownDocument(
    ["## Safety", "- Never merge without approval.", "---", "- Keep PRs small."].join("\n"),
  );
  assert.equal(
    thematic.find((line) => line.text === "- Keep PRs small.")?.protectedBySection,
    true,
  );
  assert.equal(
    thematic.find((line) => line.text === "---")?.isHeading,
    false,
  );

  const html = analyzeMarkdownDocument(
    ["## Safety", "<!-- ## Other -->", "- Keep PRs small."].join("\n"),
  );
  assert.equal(
    html.find((line) => line.text.includes("<!-- ## Other -->"))?.isHeading,
    false,
  );
  assert.equal(
    html.find((line) => line.text === "- Keep PRs small.")?.protectedBySection,
    true,
  );

  const nested = analyzeMarkdownDocument(
    [
      "## Safety",
      "````md",
      "```md",
      "## Example",
      "```",
      "````",
      "- Keep PRs small.",
    ].join("\n"),
  );
  assert.equal(
    nested.find((line) => line.text === "## Example")?.inFence,
    true,
  );
  assert.equal(
    nested.find((line) => line.text === "- Keep PRs small.")?.protectedBySection,
    true,
  );
});

test("blockquote headings and inline-formatted safety headings preserve outer protection", () => {
  const quoted = analyzeMarkdownDocument(
    ["## Safety", "", "> ## Example", "", "- Keep PRs small."].join("\n"),
  );
  const quotedRule = quoted.find((line) => line.text === "- Keep PRs small.");
  assert.equal(quotedRule?.protectedBySection, true);
  assert.equal(quotedRule?.headingStack.includes("Example"), false);
  assert.equal(quotedRule?.headingStack.includes("Safety"), true);

  const formatted = analyzeMarkdownDocument(
    ["## Safe**ty**", "", "- Keep PRs small."].join("\n"),
  );
  const formattedRule = formatted.find(
    (line) => line.text === "- Keep PRs small.",
  );
  assert.equal(formattedRule?.protectedBySection, true);
  assert.equal(formattedRule?.headingStack.includes("Safety"), true);
});
