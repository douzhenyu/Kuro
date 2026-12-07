import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { gitCommit, makeGitRepository, makeTempDir, runGit } from "./helpers.ts";
import {
  computeWorkspaceDiff,
  revertWorkspaceFile,
  InvalidDiffPathError,
} from "../src/workspace/diffService.ts";
import {
  CheckpointNotFoundError,
  CheckpointService,
} from "../src/workspace/checkpointService.ts";
import { WorktreeManager } from "../src/workspace/worktreeManager.ts";

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

test("a Thread worktree is an isolated branch derived from the Project HEAD", async (t) => {
  const root = await makeTempDir("workspace-worktree");
  t.after(() => import("node:fs/promises").then((fs) => fs.rm(root, { recursive: true, force: true })));
  const repo = await makeGitRepository(root);
  const baseCommit = await runGit(repo, ["rev-parse", "HEAD"]);

  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  const worktree = await manager.provisionThreadWorktree({
    threadId: "thread-1",
    projectPath: repo,
  });

  assert.equal(worktree.baseCommit, baseCommit);
  assert.equal(worktree.branch, "kuro/thread-thread-1");
  assert.equal(worktree.worktreePath, path.join(root, "worktrees", "thread-1"));
  assert.equal(
    await runGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"]),
    "main",
    "the user's primary checkout is never switched",
  );
  // The checkout really is on its own branch and holds the Project's content.
  assert.equal(
    await runGit(worktree.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]),
    "kuro/thread-thread-1",
  );
  assert.equal(
    await readFile(path.join(worktree.worktreePath, "src.ts"), "utf8"),
    "export const answer = 42;\n",
  );
});

test("computeWorkspaceDiff reports tracked changes and untracked files with patches", async (t) => {
  const root = await makeTempDir("workspace-diff");
  t.after(() => import("node:fs/promises").then((fs) => fs.rm(root, { recursive: true, force: true })));
  const repo = await makeGitRepository(root);
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  const worktree = await manager.provisionThreadWorktree({
    threadId: "thread-diff",
    projectPath: repo,
  });

  // One clean checkout first: nothing changed yet.
  const clean = await computeWorkspaceDiff({
    cwd: worktree.worktreePath,
    baseCommit: worktree.baseCommit,
  });
  assert.equal(clean.branch, "kuro/thread-thread-diff");
  assert.equal(clean.hasUncommitted, false);
  assert.equal(clean.hasCommits, false);
  assert.deepEqual(clean.files, []);

  await writeFile(
    path.join(worktree.worktreePath, "src.ts"),
    "export const answer = 42;\nexport const added = true;\n",
    "utf8",
  );
  await writeFile(
    path.join(worktree.worktreePath, "notes.md"),
    "# Notes\n\n- one\n- two\n",
    "utf8",
  );

  const diff = await computeWorkspaceDiff({
    cwd: worktree.worktreePath,
    baseCommit: worktree.baseCommit,
  });
  assert.equal(diff.hasUncommitted, true);

  const tracked = diff.files.find((file) => file.path === "src.ts");
  assert.ok(tracked, "the modified tracked file is listed");
  assert.equal(tracked.status, "modified");
  assert.equal(tracked.additions, 1);
  assert.equal(tracked.deletions, 0);
  assert.match(tracked.patch, /\+export const added = true;/);
  assert.match(tracked.patch, /--- a\/src\.ts/);
  assert.match(tracked.patch, /\+\+\+ b\/src\.ts/);

  const untracked = diff.files.find((file) => file.path === "notes.md");
  assert.ok(untracked, "the new file is listed");
  assert.equal(untracked.status, "untracked");
  assert.equal(untracked.additions, 4, "each new line counts as an addition");
  assert.equal(untracked.deletions, 0);
  assert.match(untracked.patch, /^--- \/dev\/null/);
  assert.match(untracked.patch, /\+\+\+ b\/notes\.md/);
  assert.match(untracked.patch, /^\+# Notes$/m);

  // A committed turn still shows against the base commit.
  await runGit(worktree.worktreePath, ["add", "--all"]);
  await gitCommit(worktree.worktreePath, "feat: add a constant");
  const committed = await computeWorkspaceDiff({
    cwd: worktree.worktreePath,
    baseCommit: worktree.baseCommit,
  });
  assert.equal(committed.hasCommits, true);
  assert.ok(committed.files.some((file) => file.path === "src.ts"));
});

test("revertWorkspaceFile restores a tracked file, deletes an untracked one, and refuses escape paths", async (t) => {
  const root = await makeTempDir("workspace-revert");
  t.after(() => import("node:fs/promises").then((fs) => fs.rm(root, { recursive: true, force: true })));
  const repo = await makeGitRepository(root);
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  const worktree = await manager.provisionThreadWorktree({
    threadId: "thread-revert",
    projectPath: repo,
  });
  const cwd = worktree.worktreePath;

  await writeFile(path.join(cwd, "src.ts"), "export const answer = 0;\n", "utf8");
  await revertWorkspaceFile(cwd, "src.ts");
  assert.equal(
    await readFile(path.join(cwd, "src.ts"), "utf8"),
    "export const answer = 42;\n",
    "the tracked file is restored from HEAD",
  );

  await writeFile(path.join(cwd, "scratch.txt"), "temporary\n", "utf8");
  assert.equal(await exists(path.join(cwd, "scratch.txt")), true);
  await revertWorkspaceFile(cwd, "scratch.txt");
  assert.equal(
    await exists(path.join(cwd, "scratch.txt")),
    false,
    "the untracked file is deleted",
  );

  for (const bad of ["", "   ", "../escape", "a/../../escape", "/etc/passwd", ".git/config", "a\0b"]) {
    await assert.rejects(
      () => revertWorkspaceFile(cwd, bad),
      (error: unknown) => {
        assert.ok(error instanceof InvalidDiffPathError, `${JSON.stringify(bad)} must be refused`);
        assert.equal(error.status, 400);
        assert.equal(error.code, "invalid_diff_path");
        return true;
      },
    );
  }
});

test("a checkpoint captures a Turn's commit and restores it exactly", async (t) => {
  const root = await makeTempDir("workspace-checkpoint");
  t.after(() => import("node:fs/promises").then((fs) => fs.rm(root, { recursive: true, force: true })));
  const repo = await makeGitRepository(root);
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  const worktree = await manager.provisionThreadWorktree({
    threadId: "thread-checkpoint",
    projectPath: repo,
  });
  const cwd = worktree.worktreePath;
  const service = new CheckpointService(new DatabaseSync(":memory:"), {
    now: () => "2024-08-01T00:00:00.000Z",
    idFactory: () => "checkpoint-1",
  });

  // A conversation-only Turn produces no checkpoint at all.
  assert.equal(
    await service.capture({
      threadId: "thread-checkpoint",
      turnId: "turn-0",
      cwd,
      baseCommit: worktree.baseCommit,
      worktrees: manager,
    }),
    null,
  );

  await writeFile(path.join(cwd, "src.ts"), "export const answer = 43;\n", "utf8");
  await writeFile(path.join(cwd, "added.txt"), "new file\n", "utf8");
  const checkpoint = await service.capture({
    threadId: "thread-checkpoint",
    turnId: "turn-1",
    cwd,
    baseCommit: worktree.baseCommit,
    worktrees: manager,
  });
  assert.ok(checkpoint, "a Turn that changed code produces a checkpoint");
  assert.equal(checkpoint.id, "checkpoint-1");
  assert.equal(checkpoint.turnId, "turn-1");
  assert.equal(checkpoint.baseCommit, worktree.baseCommit);
  assert.notEqual(checkpoint.headCommit, checkpoint.baseCommit);
  assert.equal(checkpoint.filesChanged, 2);
  assert.deepEqual(service.list("thread-checkpoint"), [checkpoint]);
  assert.deepEqual(service.get("checkpoint-1"), checkpoint);

  const capturedHead = await runGit(cwd, ["rev-parse", "HEAD"]);
  assert.equal(checkpoint.headCommit, capturedHead);
  assert.equal(
    await runGit(cwd, ["status", "--porcelain"]),
    "",
    "capturing commits every pending edit so the checkpoint is reproducible",
  );

  // Diverge after the checkpoint, then roll the whole checkout back.
  await writeFile(path.join(cwd, "src.ts"), "export const answer = 99;\n", "utf8");
  await writeFile(path.join(cwd, "stray.txt"), "stray\n", "utf8");
  await runGit(cwd, ["add", "--all"]);
  await gitCommit(cwd, "feat: later work");

  const restored = await service.restore({
    threadId: "thread-checkpoint",
    checkpointId: "checkpoint-1",
    cwd,
  });
  assert.deepEqual(restored, checkpoint);
  assert.equal(await readFile(path.join(cwd, "src.ts"), "utf8"), "export const answer = 43;\n");
  assert.equal(await readFile(path.join(cwd, "added.txt"), "utf8"), "new file\n");
  assert.equal(await exists(path.join(cwd, "stray.txt")), false);
  assert.equal(await runGit(cwd, ["rev-parse", "HEAD"]), checkpoint.headCommit);

  // A checkpoint of ANOTHER Thread is indistinguishable from a missing one.
  await assert.rejects(
    () =>
      service.restore({
        threadId: "thread-other",
        checkpointId: "checkpoint-1",
        cwd,
      }),
    CheckpointNotFoundError,
  );
  await assert.rejects(
    () => service.restore({ threadId: "thread-checkpoint", checkpointId: "nope", cwd }),
    CheckpointNotFoundError,
  );
});
