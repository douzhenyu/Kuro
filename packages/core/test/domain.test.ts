import assert from "node:assert/strict";
import test from "node:test";
import {
  DomainError,
  assertAgentArgsSafe,
  createProjectInputSchema,
  createThreadInputSchema,
  parseSubtaskOutcome,
  subtaskOutcomeSchema,
  subtaskTimelinePayloadSchema,
  timelineItemPayloadSchema,
  timelineItemRecordSchema,
  workspaceBranchInfoSchema,
  workspaceFileContentSchema,
  workspaceFileTreeSchema,
} from "@kuro/core";

test("DomainError carries status, code, message, and its own class name", () => {
  const error = new DomainError(409, "thread_running", "Thread is already running");
  assert.ok(error instanceof Error);
  assert.ok(error instanceof DomainError);
  assert.equal(error.status, 409);
  assert.equal(error.code, "thread_running");
  assert.equal(error.message, "Thread is already running");
  assert.equal(error.name, "DomainError");
});

test("a DomainError subclass keeps its own name for transport mapping", () => {
  class ProjectNotFound extends DomainError {
    constructor() {
      super(404, "project_not_found", "No such Project");
    }
  }
  const error = new ProjectNotFound();
  assert.equal(error.name, "ProjectNotFound");
  assert.equal(error.status, 404);
});

test("createProjectInputSchema rejects a blank path but never trims a real one", () => {
  assert.equal(createProjectInputSchema.safeParse({ name: "Kuro", path: "   " }).success, false);
  assert.equal(createProjectInputSchema.safeParse({ name: "Kuro", path: "" }).success, false);
  const parsed = createProjectInputSchema.parse({
    name: "  Kuro  ",
    path: "/tmp/my repo ",
  });
  assert.equal(parsed.name, "Kuro");
  assert.equal(parsed.path, "/tmp/my repo ");
  assert.equal(parsed.defaultHarness, undefined);
  assert.equal(parsed.sharedDirectories, undefined);
});

test("createThreadInputSchema defaults to an isolated worktree with a writable Thread", () => {
  const parsed = createThreadInputSchema.parse({ projectId: " project-1 " });
  assert.equal(parsed.projectId, "project-1");
  assert.equal(parsed.workspaceMode, "worktree");
  assert.equal(parsed.permissionMode, "workspace-write");
  assert.equal(parsed.harnessId, undefined);
  assert.equal(parsed.model, undefined);

  const local = createThreadInputSchema.parse({
    projectId: "project-1",
    workspaceMode: "local",
    permissionMode: "read-only",
  });
  assert.equal(local.workspaceMode, "local");
  assert.equal(local.permissionMode, "read-only");

  assert.equal(createThreadInputSchema.safeParse({ projectId: "" }).success, false);
  assert.equal(
    createThreadInputSchema.safeParse({ projectId: "p", permissionMode: "root" }).success,
    false,
  );
});

test("createThreadInputSchema accepts a base branch but refuses a Git-flag one", () => {
  const parsed = createThreadInputSchema.parse({
    projectId: "project-1",
    baseBranch: "  feature/pricing  ",
  });
  assert.equal(parsed.baseBranch, "feature/pricing");
  assert.equal(createThreadInputSchema.parse({ projectId: "p" }).baseBranch, undefined);

  assert.equal(
    createThreadInputSchema.safeParse({ projectId: "p", baseBranch: "-force" }).success,
    false,
  );
  assert.equal(
    createThreadInputSchema.safeParse({ projectId: "p", baseBranch: "   " }).success,
    false,
  );
  assert.equal(
    createThreadInputSchema.safeParse({ projectId: "p", baseBranch: "x".repeat(201) })
      .success,
    false,
  );
});

test("workspace browsing schemas describe the file tree, file content, and branches", () => {
  const tree = {
    root: "/tmp/checkout",
    truncated: false,
    entries: [
      { path: "src", name: "src", kind: "dir" },
      { path: "src/index.ts", name: "index.ts", kind: "file", sizeBytes: 12 },
    ],
  };
  assert.equal(workspaceFileTreeSchema.safeParse(tree).success, true);
  assert.equal(
    workspaceFileTreeSchema.safeParse({
      ...tree,
      entries: [{ path: "a", name: "a", kind: "symlink" }],
    }).success,
    false,
  );

  const content = {
    path: "README.md",
    content: "# Kuro\n",
    sizeBytes: 7,
    truncated: false,
    binary: false,
  };
  assert.equal(workspaceFileContentSchema.safeParse(content).success, true);
  assert.equal(
    workspaceFileContentSchema.safeParse({ ...content, sizeBytes: -1 }).success,
    false,
  );

  const branches = { current: "main", branches: ["main", "feature/pricing"] };
  assert.equal(workspaceBranchInfoSchema.safeParse(branches).success, true);
  assert.equal(
    workspaceBranchInfoSchema.safeParse({ current: "", branches: [] }).success,
    false,
  );
});

test("parseSubtaskOutcome reads the last valid fenced JSON object", () => {
  const output = [
    "Working through the refactor.",
    "```json",
    JSON.stringify({ summary: "first attempt", artifacts: ["stale.ts"] }),
    "```",
    "Final answer:",
    "```json",
    JSON.stringify({
      summary: "  Split the store into two modules  ",
      artifacts: ["store.ts", "  ", 42],
      decisions: ["kept the public API"],
      rejected: ["rewriting the schema"],
      verification: "pnpm --filter @kuro/core test",
      commit: "abc1234",
    }),
    "```",
  ].join("\n");

  const outcome = parseSubtaskOutcome(output, "fallback-commit");
  assert.equal(outcome.summary, "Split the store into two modules");
  assert.deepEqual(outcome.artifacts, ["store.ts"]);
  assert.deepEqual(outcome.decisions, ["kept the public API"]);
  assert.deepEqual(outcome.rejected, ["rewriting the schema"]);
  assert.equal(outcome.verification, "pnpm --filter @kuro/core test");
  assert.equal(outcome.commit, "abc1234");
  assert.equal(subtaskOutcomeSchema.safeParse(outcome).success, true);
});

test("parseSubtaskOutcome degrades to prose when the JSON block is missing or malformed", () => {
  const noFence = parseSubtaskOutcome("  All tests pass.  ", null);
  assert.equal(noFence.summary, "All tests pass.");
  assert.deepEqual(noFence.artifacts, []);
  assert.deepEqual(noFence.decisions, []);
  assert.deepEqual(noFence.rejected, []);
  assert.equal(noFence.commit, null);

  const malformed = parseSubtaskOutcome("done\n```json\n{ not json }\n```", "head-sha");
  assert.equal(malformed.summary, "done\n```json\n{ not json }\n```".trim());
  assert.deepEqual(malformed.artifacts, []);
  assert.equal(malformed.commit, "head-sha");

  const nonObject = parseSubtaskOutcome('```json\n["a"]\n```', null);
  assert.equal(nonObject.summary, '```json\n["a"]\n```');

  const empty = parseSubtaskOutcome("   ", null);
  assert.equal(empty.summary, "(no output)");
});

test("assertAgentArgsSafe enforces the per-Harness tuning allowlist", () => {
  assert.doesNotThrow(() => assertAgentArgsSafe("claude", ["--effort", "high"]));
  assert.doesNotThrow(() => assertAgentArgsSafe("claude", ["--max-turns=4"]));
  assert.doesNotThrow(() => assertAgentArgsSafe("codex", []));
  assert.doesNotThrow(() => assertAgentArgsSafe("codex", undefined));

  // A sandbox/permission switch is never an Agent-authored tuning flag.
  assert.throws(
    () => assertAgentArgsSafe("claude", ["--permission-mode", "bypassPermissions"]),
    /not allowed/,
  );
  assert.throws(() => assertAgentArgsSafe("codex", ["--effort", "high"]), /not an allowed codex/);
  assert.throws(() => assertAgentArgsSafe("codex", ["--color"]), /requires a value/);
  assert.throws(() => assertAgentArgsSafe("codex", ["--color", "rainbow"]), /must be one of/);
  assert.throws(() => assertAgentArgsSafe("claude", ["--max-turns", "-1"]), /requires a value/);
  assert.throws(() => assertAgentArgsSafe("pi", ["--thinking"]), /requires a value/);
});

test("subtaskTimelinePayloadSchema accepts the enriched fields and every legacy row", () => {
  // A payload persisted by an older build: the enriched fields are absent, so the
  // Desktop replays it exactly as it was written.
  const legacy = {
    subtaskId: "subtask-1",
    agentLabel: "Researcher",
    harnessId: "claude",
    objective: "Investigate",
    state: "running",
  };
  assert.equal(subtaskTimelinePayloadSchema.safeParse(legacy).success, true);

  const enriched = {
    ...legacy,
    summary: "Found it",
    commit: "abc1234",
    error: null,
    batchId: "batch-1",
    writeScope: ["src/a.ts"],
    artifacts: ["docs/a.md", "src/a.ts"],
    decisions: ["Kept the schema"],
    verification: "pnpm test",
  };
  const parsed = subtaskTimelinePayloadSchema.parse(enriched);
  assert.equal(parsed.batchId, "batch-1");
  assert.deepEqual(parsed.writeScope, ["src/a.ts"]);
  assert.deepEqual(parsed.artifacts, ["docs/a.md", "src/a.ts"]);
  assert.deepEqual(parsed.decisions, ["Kept the schema"]);
  assert.equal(parsed.verification, "pnpm test");

  // Every optional field stays nullish-tolerant.
  const nullable = subtaskTimelinePayloadSchema.safeParse({
    ...legacy,
    summary: null,
    commit: null,
    error: null,
    verification: null,
  });
  assert.equal(nullable.success, true);
  assert.equal(nullable.data?.verification, null);

  // A blank batch id or a non-string artifact is still refused.
  assert.equal(
    subtaskTimelinePayloadSchema.safeParse({ ...legacy, batchId: "" }).success,
    false,
  );
  assert.equal(
    subtaskTimelinePayloadSchema.safeParse({ ...legacy, artifacts: [1] }).success,
    false,
  );
});

test("the subtask timeline payload is reachable through the per-kind schema lookup", () => {
  const schema = timelineItemPayloadSchema("subtask");
  const parsed = schema.parse({
    subtaskId: "subtask-1",
    agentLabel: "Verifier",
    harnessId: "codex",
    objective: "Check",
    state: "done",
    batchId: "batch-1",
    decisions: [],
  });
  assert.deepEqual(
    (parsed as { decisions: string[] }).decisions,
    [],
  );
});

test("a timeline record's payload must match its kind", () => {
  const record = {
    id: "item-1",
    threadId: "thread-1",
    turnId: "turn-1",
    seq: 3,
    kind: "checkpoint",
    payload: {
      checkpointId: "cp-1",
      turnId: "turn-1",
      baseCommit: "a".repeat(40),
      headCommit: "b".repeat(40),
      filesChanged: 2,
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  assert.equal(timelineItemRecordSchema.safeParse(record).success, true);

  // The same payload under a different kind is a persistence corruption the
  // renderer must never be handed.
  const mismatched = timelineItemRecordSchema.safeParse({
    ...record,
    kind: "user_message",
  });
  assert.equal(mismatched.success, false);
  assert.match(
    JSON.stringify(mismatched.error?.issues ?? []),
    /payload does not match kind user_message/,
  );

  // A `checkpoint` row carrying a text payload is refused too.
  assert.equal(
    timelineItemRecordSchema.safeParse({
      ...record,
      payload: { text: "looks fine, wrong kind" },
    }).success,
    false,
  );
});
