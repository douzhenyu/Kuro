import assert from "node:assert/strict";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  WORKTREES_ROOT_MARKER,
  WorktreeIsolationError,
  WorktreeManager,
  WorktreeRootError,
  defaultWorktreesRoot,
} from "../src/commander/worktree.ts";
import { canonicalPath } from "../src/paths.ts";
import { makeGitRepository, makeTempDir, removeDir, runGit } from "./helpers.ts";

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function gitBranches(repo: string): Promise<string[]> {
  return (await runGit(repo, ["branch", "--format=%(refname:short)"]))
    .split("\n")
    .filter((line) => line.length > 0);
}

test("the default worktrees root is unique per SQLite runtime store", () => {
  const stateDirectory = path.join("/tmp", "kuro-state");
  const first = defaultWorktreesRoot(path.join(stateDirectory, "state.db"));
  const second = defaultWorktreesRoot(path.join(stateDirectory, "other.db"));
  assert.notEqual(first, second);
  assert.equal(first, path.join(stateDirectory, "worktrees", "state"));
  assert.equal(second, path.join(stateDirectory, "worktrees", "other"));
  // The same store always derives the same root.
  assert.equal(
    defaultWorktreesRoot(path.join(stateDirectory, "state.db")),
    first,
  );
});

test("a worktrees root that is, contains, or lives inside a Project is refused", async (t) => {
  const root = await makeTempDir("worktree-root-safety");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");

  assert.throws(
    () =>
      new WorktreeManager({ root: path.join(repo, ".kuro-worktrees") }).assertSafeRoot(
        [repo],
      ),
    WorktreeIsolationError,
    "a root inside the repository would be seen as untracked work",
  );
  assert.throws(
    () => new WorktreeManager({ root }).assertSafeRoot([repo]),
    WorktreeIsolationError,
    "a root that contains the repository could be swept over it",
  );
});

test("sweep never adopts or deletes a directory it does not own", async (t) => {
  const root = await makeTempDir("worktree-foreign-root");
  t.after(() => removeDir(root));
  const foreignRoot = path.join(root, "someone-elses-directory");
  await mkdir(foreignRoot, { recursive: true });
  await writeFile(path.join(foreignRoot, "keep-me.txt"), "user data", "utf8");

  const manager = new WorktreeManager({ root: foreignRoot });
  await assert.rejects(() => manager.ensureManagedRoot(), WorktreeRootError);
  await manager.sweep({ projectPaths: [] });

  assert.equal(
    await readFile(path.join(foreignRoot, "keep-me.txt"), "utf8"),
    "user data",
    "an unmarked directory must never be swept",
  );
});

test("sweep clears managed subdirectories of a marked root and keeps the root itself", async (t) => {
  const root = await makeTempDir("worktree-managed-sweep");
  t.after(() => removeDir(root));
  const managedRoot = path.join(root, "worktrees");
  const manager = new WorktreeManager({ root: managedRoot });
  await manager.ensureManagedRoot();
  await mkdir(path.join(managedRoot, "mission-a", "worker-1"), {
    recursive: true,
  });
  await writeFile(
    path.join(managedRoot, "mission-a", "worker-1", "leftover.txt"),
    "stale",
    "utf8",
  );

  await manager.sweep({ projectPaths: [] });

  assert.equal(await exists(path.join(managedRoot, "mission-a")), false);
  assert.equal(
    await readFile(path.join(managedRoot, WORKTREES_ROOT_MARKER), "utf8"),
    "kuro-worktrees-root\nversion: 1\n",
    "the ownership marker must survive a sweep",
  );
});

test("worktrees and branches are keyed by Worker Run, never by Agent and attempt", async (t) => {
  const root = await makeTempDir("worktree-worker-key");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });

  const first = await manager.provision({
    repoPath: repo,
    missionId: "mission-1",
    workerRunId: "worker-run-a",
  });
  const second = await manager.provision({
    repoPath: repo,
    missionId: "mission-1",
    workerRunId: "worker-run-b",
  });

  assert.notEqual(first.worktreePath, second.worktreePath);
  assert.notEqual(first.branch, second.branch);
  assert.ok(first.branch.endsWith("worker-run-a"));
  assert.ok(second.branch.endsWith("worker-run-b"));
  assert.equal(await exists(first.worktreePath), true);
  assert.equal(await exists(second.worktreePath), true);
  assert.deepEqual(
    (await gitBranches(repo)).filter((branch) => branch.startsWith("kuro/")).sort(),
    [first.branch, second.branch].sort(),
  );

  await manager.discard({
    repoPath: repo,
    worktreePath: first.worktreePath,
    branch: first.branch,
  });
  await manager.discard({
    repoPath: repo,
    worktreePath: second.worktreePath,
    branch: second.branch,
  });
  assert.equal(await exists(first.worktreePath), false);
  assert.equal(await exists(second.worktreePath), false);
  assert.deepEqual(
    (await gitBranches(repo)).filter((branch) => branch.startsWith("kuro/")),
    [],
  );
});

test("a Project path nested inside an enclosing repository is refused before any Git mutation", async (t) => {
  const root = await makeTempDir("worktree-enclosing-repo");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "enclosing-repo");
  const nested = path.join(repo, "packages", "nested-project");
  await mkdir(nested, { recursive: true });
  await writeFile(path.join(nested, "file.txt"), "nested", "utf8");
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });

  await assert.rejects(
    () =>
      manager.provision({
        repoPath: nested,
        missionId: "mission-1",
        workerRunId: "worker-run-a",
      }),
    WorktreeIsolationError,
  );
  assert.deepEqual(
    (await gitBranches(repo)).filter((branch) => branch.startsWith("kuro/")),
    [],
    "nothing may be created in the enclosing repository",
  );
});

test("git worktree add never runs the target repository's checkout hooks", async (t) => {
  const root = await makeTempDir("worktree-hooks");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  const hookMarker = path.join(root, "hook-ran");
  const hookPath = path.join(repo, ".git", "hooks", "post-checkout");
  await writeFile(hookPath, `#!/bin/sh\ntouch '${hookMarker}'\n`, "utf8");
  await chmod(hookPath, 0o755);

  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  const provision = await manager.provision({
    repoPath: repo,
    missionId: "mission-1",
    workerRunId: "worker-run-a",
  });

  assert.equal(
    await exists(hookMarker),
    false,
    "a post-checkout hook must never execute inside Kuro",
  );
  await manager.discard({
    repoPath: repo,
    worktreePath: provision.worktreePath,
    branch: provision.branch,
  });
});

test("sweep reclaims an abandoned Worker Run's checkout and branch, and leaves user worktrees alone", async (t) => {
  const root = await makeTempDir("worktree-abandoned");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });

  // A user worktree the Daemon does not own and must never prune.
  const userWorktree = path.join(root, "user-worktree");
  await runGit(repo, ["worktree", "add", "--force", userWorktree, "HEAD"]);

  const abandoned = await manager.provision({
    repoPath: repo,
    missionId: "mission-1",
    workerRunId: "worker-run-abandoned",
  });

  await manager.sweep({
    projectPaths: [repo],
    abandoned: [
      {
        repoPath: repo,
        worktreePath: abandoned.worktreePath,
        branch: abandoned.branch,
      },
    ],
  });

  assert.equal(await exists(abandoned.worktreePath), false);
  assert.deepEqual(
    (await gitBranches(repo)).filter((branch) => branch.startsWith("kuro/")),
    [],
    "the abandoned branch must be deleted",
  );
  assert.equal(
    await exists(userWorktree),
    true,
    "a user worktree registration must survive the boot sweep",
  );
  assert.equal(
    canonicalPath(await runGit(userWorktree, ["rev-parse", "--show-toplevel"])),
    canonicalPath(userWorktree),
  );
});

test("two Daemons sharing one state directory never sweep each other's worktrees", async (t) => {
  const root = await makeTempDir("worktree-per-store");
  t.after(() => removeDir(root));
  const stateDirectory = path.join(root, ".kuro");
  const first = new WorktreeManager({
    root: defaultWorktreesRoot(path.join(stateDirectory, "first.db")),
  });
  const second = new WorktreeManager({
    root: defaultWorktreesRoot(path.join(stateDirectory, "second.db")),
  });
  assert.notEqual(first.root, second.root);

  await first.ensureManagedRoot();
  await second.ensureManagedRoot();
  const firstCheckout = path.join(first.root, "mission-a", "worker-run-a");
  await mkdir(firstCheckout, { recursive: true });
  await writeFile(path.join(firstCheckout, "delivery.txt"), "keep", "utf8");

  await second.sweep({ projectPaths: [] });

  assert.equal(
    await readFile(path.join(firstCheckout, "delivery.txt"), "utf8"),
    "keep",
    "a sweep is scoped to its own runtime store's root",
  );
});
