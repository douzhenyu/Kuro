import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBriefPatch,
  buildExternalContextV2,
  DEFAULT_RULES_MAX_BYTES,
  DEFAULT_RULES_MAX_LINES,
  MAX_FRESH_RECENT_TURNS,
  MISSION_BRIEF_MAX_ARTIFACTS,
  MISSION_BRIEF_MAX_DECISIONS,
  MISSION_BRIEF_MAX_REJECTED,
  type KnowledgeDoc,
  type MissionArtifactV2,
  type MissionBriefV2,
} from "../src/index.ts";

const AGENT = {
  id: "leader",
  role: "Squad Leader",
  instructions: "You coordinate specialists and never write the repository.",
} as const;

const BRIEF: MissionBriefV2 = {
  missionId: "mission-1",
  projectId: "project-1",
  version: 3,
  goal: "Ship the Brain v2 control plane",
  acceptanceCriteria: ["Local HTTP surface answers", "MCP and CLI agree"],
  constraints: ["No new runtime dependency"],
  decisions: ["Use SQLite FTS5"],
  rejected: ["Keep the Commander protocol"],
  verification: "pnpm typecheck",
  artifacts: [],
  updatedAt: "2024-05-01T00:00:00.000Z",
};

function rule(
  input: Pick<KnowledgeDoc, "id" | "relativePath" | "body"> &
    Partial<Pick<KnowledgeDoc, "locked" | "scope" | "projectId" | "title">>,
): KnowledgeDoc {
  const body = input.body;
  return {
    id: input.id,
    kind: "rule",
    scope: input.scope ?? "global",
    projectId: input.projectId ?? null,
    relativePath: input.relativePath,
    title: input.title ?? input.id,
    summary: `summary of ${input.id}`,
    body,
    locked: input.locked ?? false,
    sizeBytes: new TextEncoder().encode(body).length,
    lineCount: body.split("\n").length,
  };
}

function note(
  input: Pick<KnowledgeDoc, "id" | "relativePath" | "body"> &
    Partial<Pick<KnowledgeDoc, "title">>,
): KnowledgeDoc {
  return {
    ...rule(input),
    kind: "note",
    scope: "project",
    projectId: "project-1",
    title: input.title ?? input.id,
  };
}

function build(
  overrides: Partial<Parameters<typeof buildExternalContextV2>[0]> = {},
) {
  return buildExternalContextV2({
    agent: AGENT,
    homeCommit: "abc123",
    rules: [],
    notes: [],
    skills: [],
    brief: BRIEF,
    mode: "fresh",
    currentRequest: "Start the Mission",
    ...overrides,
  });
}

test("rules admit locked first and demote unlocked overflow into the catalog deterministically", () => {
  const small = rule({
    id: "small",
    relativePath: "rules/a-small.md",
    body: "Keep diffs small.",
  });
  const big = rule({
    id: "big",
    relativePath: "rules/b-big.md",
    body: `BIG_RULE_BODY ${"x".repeat(2000)}`,
    title: "Big rule",
  });

  const result = build({
    rules: [big, small],
    maxRuleBytes: 500,
    maxRuleLines: DEFAULT_RULES_MAX_LINES,
  });

  // The admitted rule is inlined, the oversized one is cataloged, never dropped.
  assert.match(result.staticPrefix, /Keep diffs small\./);
  assert.doesNotMatch(result.staticPrefix, /BIG_RULE_BODY/);
  assert.match(
    result.staticPrefix,
    /- \[rules\/b-big\.md\] \[demoted-rule\] Big rule — summary of big/,
  );
  assert.deepEqual(result.provenance.includedRuleIds, ["small"]);
  assert.deepEqual(result.provenance.demotedRuleIds, ["big"]);
  assert.deepEqual(result.provenance.catalogedPaths, ["rules/b-big.md"]);
});

test("a rules line-count overflow demotes the same deterministic way", () => {
  const longBody = Array.from({ length: 40 }, (_, index) => `line ${index}`).join(
    "\n",
  );
  const result = build({
    rules: [
      rule({ id: "one", relativePath: "rules/one.md", body: "one" }),
      rule({ id: "many", relativePath: "rules/many.md", body: longBody }),
    ],
    maxRuleBytes: DEFAULT_RULES_MAX_BYTES,
    maxRuleLines: 10,
  });
  assert.deepEqual(result.provenance.includedRuleIds, ["one"]);
  assert.deepEqual(result.provenance.demotedRuleIds, ["many"]);
  assert.match(result.staticPrefix, /\[demoted-rule\]/);
});

test("a locked rule is never demoted, even when it alone exceeds the cap", () => {
  const locked = rule({
    id: "locked",
    relativePath: "rules/z-locked.md",
    body: `LOCKED_BODY ${"y".repeat(5000)}`,
    locked: true,
  });
  const unlocked = rule({
    id: "unlocked",
    relativePath: "rules/a-unlocked.md",
    body: "unlocked body",
  });
  const result = build({
    rules: [unlocked, locked],
    maxRuleBytes: 100,
    maxRuleLines: 5,
  });
  assert.match(result.staticPrefix, /LOCKED_BODY/);
  assert.doesNotMatch(result.staticPrefix, /unlocked body/);
  assert.deepEqual(result.provenance.includedRuleIds, ["locked"]);
  assert.deepEqual(result.provenance.demotedRuleIds, ["unlocked"]);
});

test("rule emission is ordered locked, then global, then project, by path", () => {
  const project = rule({
    id: "project-rule",
    relativePath: "projects/p/rules/a.md",
    body: "project rule body",
    scope: "project",
    projectId: "project-1",
  });
  const globalB = rule({
    id: "global-b",
    relativePath: "rules/b.md",
    body: "global b body",
  });
  const globalA = rule({
    id: "global-a",
    relativePath: "rules/a.md",
    body: "global a body",
  });
  const lockedB = rule({
    id: "locked-b",
    relativePath: "rules/z.md",
    body: "locked body",
    locked: true,
  });

  const result = build({ rules: [project, globalB, lockedB, globalA] });
  const order = [
    "### Rule [locked-b]",
    "### Rule [global-a]",
    "### Rule [global-b]",
    "### Rule [project-rule]",
  ].map((header) => result.staticPrefix.indexOf(header));
  assert.ok(order.every((position) => position >= 0), "every rule is inlined");
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test("staticPrefix is byte-identical while the brief, request, and turns change", () => {
  const rules = [
    rule({ id: "r1", relativePath: "rules/r1.md", body: "rule one" }),
  ];
  const notes = [
    note({
      id: "arch",
      relativePath: "projects/p/notes/arch.md",
      body: "Architecture notes",
      title: "Architecture",
    }),
  ];
  const base = build({
    rules,
    notes,
    skills: [{ path: "skills/review.md", title: "Review", summary: "Audit" }],
    squads: [{ path: "squads/pair.md", title: "Pair", summary: "Two agents" }],
    currentRequest: "first request",
    recentTurns: [{ role: "user", content: "hello" }],
  });
  const evolved = build({
    rules,
    notes,
    skills: [{ path: "skills/review.md", title: "Review", summary: "Audit" }],
    squads: [{ path: "squads/pair.md", title: "Pair", summary: "Two agents" }],
    brief: {
      ...BRIEF,
      version: 9,
      goal: "A completely different goal",
      decisions: ["a", "b", "c"],
      updatedAt: "2030-01-01T00:00:00.000Z",
    },
    currentRequest: "second request",
    recentTurns: [
      { role: "user", content: "later" },
      { role: "assistant", content: "answer" },
    ],
  });

  assert.equal(base.staticPrefix, evolved.staticPrefix);
  assert.equal(base.staticPrefixHash, evolved.staticPrefixHash);
  assert.notEqual(base.prompt, evolved.prompt);
  assert.match(base.staticPrefix, /\[squads\/pair\.md\] Pair — Two agents/);
});

test("native_resume sends only the delta; fresh and handoff send the full brief", () => {
  const turns = Array.from({ length: 4 }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `turn-${index + 1}`,
  }));

  const resume = build({
    mode: "native_resume",
    currentRequest: "continue",
    syncNotes: ["the reviewer rejected the parser rewrite"],
    newConstraints: ["Only touch the auth module"],
    recentTurns: turns,
    brief: { ...BRIEF, goal: "SECRET_GOAL_NOT_RESENT" },
  });
  assert.match(resume.dynamicSuffix, /## New constraints/);
  assert.match(resume.dynamicSuffix, /Only touch the auth module/);
  assert.match(resume.dynamicSuffix, /## Sync notes/);
  assert.match(resume.dynamicSuffix, /## Current request/);
  assert.doesNotMatch(resume.dynamicSuffix, /## Mission Brief/);
  assert.doesNotMatch(resume.dynamicSuffix, /SECRET_GOAL_NOT_RESENT/);
  assert.doesNotMatch(resume.dynamicSuffix, /## Recent canonical turns/);
  // The static prefix is still the SAME bytes a fresh start would send.
  assert.equal(resume.staticPrefixHash, build().staticPrefixHash);

  for (const mode of ["fresh", "handoff"] as const) {
    const full = build({ mode, recentTurns: turns, currentRequest: "go on" });
    assert.match(full.dynamicSuffix, /## Mission Brief/);
    assert.match(full.dynamicSuffix, /Ship the Brain v2 control plane/);
    assert.match(full.dynamicSuffix, /## Recent canonical turns/);
    assert.equal(
      MAX_FRESH_RECENT_TURNS,
      2,
      "a fresh handoff carries at most two canonical turn tails",
    );
    assert.match(full.dynamicSuffix, /turn-3/);
    assert.match(full.dynamicSuffix, /turn-4/);
    assert.doesNotMatch(full.dynamicSuffix, /turn-1/);
    assert.doesNotMatch(full.dynamicSuffix, /turn-2/);
  }
});

test("inlineNotesForNoToolFallback inlines notes only when explicitly requested", () => {
  const notes = [
    note({
      id: "arch",
      relativePath: "projects/p/notes/arch.md",
      body: "DEEP_NOTE_BODY",
    }),
  ];
  assert.doesNotMatch(build({ notes }).staticPrefix, /DEEP_NOTE_BODY/);
  assert.match(
    build({ notes }).staticPrefix,
    /- \[projects\/p\/notes\/arch\.md\] arch — summary of arch/,
  );
  const degraded = build({ notes, inlineNotesForNoToolFallback: true });
  assert.match(degraded.staticPrefix, /## Pre-inlined notes/);
  assert.match(degraded.staticPrefix, /DEEP_NOTE_BODY/);
});

test("applyBriefPatch increments the version and never truncates frozen fields", () => {
  const current: MissionBriefV2 = {
    ...BRIEF,
    acceptanceCriteria: Array.from({ length: 60 }, (_, index) => `AC-${index}`),
    constraints: Array.from({ length: 60 }, (_, index) => `C-${index}`),
  };
  const { next, overflow } = applyBriefPatch(
    current,
    {
      goal: "A sharper goal",
      acceptanceCriteria: ["AC-0", "AC-new", "  "],
      addConstraints: ["C-0", "C-new"],
      addDecisions: ["decision one"],
      verification: "pnpm test",
    },
    "2024-06-01T00:00:00.000Z",
  );

  assert.equal(next.version, current.version + 1);
  assert.equal(next.goal, "A sharper goal");
  assert.equal(next.updatedAt, "2024-06-01T00:00:00.000Z");
  assert.equal(next.verification, "pnpm test");
  // Appended with exact-string dedupe, and nothing is ever trimmed.
  assert.equal(next.acceptanceCriteria.length, 61);
  assert.equal(next.acceptanceCriteria.at(-1), "AC-new");
  assert.equal(next.constraints.length, 61);
  assert.equal(next.constraints.at(-1), "C-new");
  assert.deepEqual(next.decisions, ["Use SQLite FTS5", "decision one"]);
  assert.deepEqual(overflow, []);
});

test("a patch without a goal keeps the frozen goal", () => {
  const { next } = applyBriefPatch(
    BRIEF,
    { addDecisions: ["another"] },
    "2024-06-01T00:00:00.000Z",
  );
  assert.equal(next.goal, BRIEF.goal);
  assert.deepEqual(next.acceptanceCriteria, BRIEF.acceptanceCriteria);
  assert.deepEqual(next.constraints, BRIEF.constraints);
});

test("rolling caps archive the oldest head entries and keep the newest", () => {
  const artifacts = (count: number): MissionArtifactV2[] =>
    Array.from({ length: count }, (_, index) => ({
      taskId: `task-${index}`,
      agentId: "coder",
      role: "Developer",
      summary: `artifact ${index}`,
      paths: [`src/file-${index}.ts`],
      commit: null,
      createdAt: "2024-05-01T00:00:00.000Z",
    }));

  const decisions = Array.from(
    { length: MISSION_BRIEF_MAX_DECISIONS - 1 },
    (_, index) => `decision-${index}`,
  );
  const rejected = Array.from(
    { length: MISSION_BRIEF_MAX_REJECTED - 1 },
    (_, index) => `rejected-${index}`,
  );
  const current: MissionBriefV2 = {
    ...BRIEF,
    decisions,
    rejected,
    artifacts: artifacts(MISSION_BRIEF_MAX_ARTIFACTS - 1),
  };

  const { next, overflow } = applyBriefPatch(
    current,
    {
      addDecisions: ["decision-x", "decision-y", "decision-z"],
      addRejected: ["rejected-x", "rejected-y", "rejected-z"],
      addArtifacts: [
        ...artifacts(3).map((artifact, index) => ({
          ...artifact,
          taskId: `new-${index}`,
        })),
      ],
    },
    "2024-06-01T00:00:00.000Z",
  );

  assert.equal(next.decisions.length, MISSION_BRIEF_MAX_DECISIONS);
  assert.equal(next.rejected.length, MISSION_BRIEF_MAX_REJECTED);
  assert.equal(next.artifacts.length, MISSION_BRIEF_MAX_ARTIFACTS);
  assert.equal(next.decisions.at(-1), "decision-z");
  assert.equal(next.rejected.at(-1), "rejected-z");
  assert.equal(next.artifacts.at(-1)?.taskId, "new-2");

  const decisionOverflow = overflow.filter((item) => item.kind === "decision");
  const rejectedOverflow = overflow.filter((item) => item.kind === "rejected");
  const artifactOverflow = overflow.filter((item) => item.kind === "artifact");
  assert.equal(decisionOverflow.length, 2);
  assert.deepEqual(
    decisionOverflow.map((item) => item.payload),
    ["decision-0", "decision-1"],
  );
  assert.equal(rejectedOverflow.length, 2);
  assert.deepEqual(
    rejectedOverflow.map((item) => item.payload),
    ["rejected-0", "rejected-1"],
  );
  assert.equal(artifactOverflow.length, 2);
  assert.deepEqual(
    artifactOverflow.map((item) =>
      typeof item.payload === "string" ? item.payload : item.payload.taskId,
    ),
    ["task-0", "task-1"],
  );
});
