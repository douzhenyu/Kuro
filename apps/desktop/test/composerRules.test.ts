import assert from "node:assert/strict";
import test from "node:test";
import {
  awaitingReply,
  checkpointRestoreRule,
  handoffNotice,
  harnessIsWritable,
  permissionModeFor,
  permissionModeForHarness,
  readOnlyOnlyReason,
} from "../src/features/thread/composer/rules.ts";

/**
 * The pure Composer/New-Thread rules (`control-plane.md` §8.2, ADR-0008).
 *
 * A Harness without a real sandbox may never be asked for `workspace-write`
 * (B#P2-3), and a Harness switch on a Thread with history is a context hand-off.
 */

test("a read-only Harness can never be asked for workspace-write", () => {
  assert.equal(harnessIsWritable("pi"), false);
  assert.equal(permissionModeFor("pi", "workspace-write"), "read-only");
  assert.equal(permissionModeFor("pi", "read-only"), "read-only");

  assert.equal(harnessIsWritable("claude"), true);
  assert.equal(permissionModeFor("claude", "workspace-write"), "workspace-write");
});

test("the New-Thread form keeps the chosen mode for a null (Project default) Harness", () => {
  // The dialog cannot resolve the Project's default, so it must not guess.
  assert.equal(permissionModeForHarness(null, "workspace-write"), "workspace-write");
  assert.equal(permissionModeForHarness(null, "read-only"), "read-only");
});

test("the New-Thread form demotes workspace-write for a read-only Harness", () => {
  assert.equal(permissionModeForHarness("pi", "workspace-write"), "read-only");
  assert.equal(permissionModeForHarness("claude", "workspace-write"), "workspace-write");
});

test("the disabled-toggle reason names the Harness", () => {
  assert.match(readOnlyOnlyReason("Pi"), /Pi/);
  assert.match(readOnlyOnlyReason("Pi"), /read-only/);
});

test("a Harness switch with history is announced as a hand-off", () => {
  assert.equal(handoffNotice("claude", "claude", true), null);
  assert.equal(handoffNotice("claude", "codex", false), null);
  assert.match(handoffNotice("claude", "codex", true) ?? "", /claude/);
});

test("only waiting on input counts as waiting for a reply", () => {
  assert.equal(awaitingReply("waiting", "input"), true);
  assert.equal(awaitingReply("waiting", "acceptance"), false);
  assert.equal(awaitingReply("running", "input"), false);
});

test("checkpointRestoreRule requires an active worktree and idle thread/subtasks", () => {
  assert.deepEqual(
    checkpointRestoreRule({
      workspaceMode: "worktree",
      worktreePath: "/tmp/wt",
      state: "idle",
    }),
    { allowed: true, reason: null },
  );
  assert.equal(
    checkpointRestoreRule({
      workspaceMode: "worktree",
      worktreePath: null,
      state: "idle",
    }).allowed,
    false,
  );
  assert.equal(
    checkpointRestoreRule({
      workspaceMode: "local",
      worktreePath: null,
      state: "idle",
    }).allowed,
    false,
  );
  assert.equal(
    checkpointRestoreRule(
      { workspaceMode: "worktree", worktreePath: "/tmp/wt", state: "running" },
      0,
    ).allowed,
    false,
  );
  assert.equal(
    checkpointRestoreRule(
      { workspaceMode: "worktree", worktreePath: "/tmp/wt", state: "idle" },
      1,
    ).allowed,
    false,
  );
});
