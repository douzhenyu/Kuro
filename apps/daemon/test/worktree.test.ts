import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  WORKTREES_ROOT_MARKER,
  WorktreeIsolationError,
  WorktreeManager,
  WorktreeRootError,
  WorktreeSetupError,
  defaultWorktreesRoot,
} from "../src/commander/worktree.ts";
import { canonicalPath } from "../src/paths.ts";
import {
  gitCommit,
  makeGitRepository,
  makeTempDir,
  removeDir,
  runGit,
} from "./helpers.ts";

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
  assert.match(
    path.basename(first),
    /^worktrees-state\.db-[0-9a-f]{12}$/,
    "the root carries the full store basename and a stable digest",
  );
  assert.equal(
    path.dirname(first),
    path.join(canonicalPath(stateDirectory), "worktrees"),
    "the root stays inside the canonical state directory",
  );
  // The same store always derives the same root.
  assert.equal(
    defaultWorktreesRoot(path.join(stateDirectory, "state.db")),
    first,
  );
});

test("a database named `profile.db` and one named `profile` never share a worktrees root", () => {
  const stateDirectory = path.join("/tmp", "kuro-state-profiles");
  const withExtension = defaultWorktreesRoot(
    path.join(stateDirectory, "profile.db"),
  );
  const withoutExtension = defaultWorktreesRoot(
    path.join(stateDirectory, "profile"),
  );
  assert.notEqual(withExtension, withoutExtension);
  assert.notEqual(
    // The old derivation stripped `.db`, so both landed on `worktrees/profile`.
    path.basename(withExtension),
    path.basename(withoutExtension),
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
  assert.match(
    await readFile(path.join(managedRoot, WORKTREES_ROOT_MARKER), "utf8"),
    /^kuro-worktrees-root\nversion: 2\nowner: [0-9a-f]{64}\n$/,
    "the ownership marker must survive a sweep and name its owner",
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

test("sweep preserves the integration checkout of a Mission awaiting acceptance", async (t) => {
  const root = await makeTempDir("worktree-integration-keep");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  await manager.ensureManagedRoot();

  const baseCommit = await runGit(repo, ["rev-parse", "HEAD"]);
  const integration = await manager.provisionIntegration({
    repoPath: repo,
    missionId: "mission-waiting",
    baseCommit,
  });
  const abandoned = await manager.provision({
    repoPath: repo,
    missionId: "mission-gone",
    workerRunId: "worker-run-gone",
  });

  await manager.sweep({
    projectPaths: [repo],
    preserveMissionIds: ["mission-waiting"],
  });

  assert.equal(
    await exists(integration.worktreePath),
    true,
    "a delivery at the acceptance boundary must survive the boot sweep",
  );
  assert.equal(await exists(abandoned.worktreePath), false);
  assert.equal(
    await runGit(integration.worktreePath, ["symbolic-ref", "--short", "HEAD"]),
    integration.branch,
  );

  await manager.releaseIntegration({
    repoPath: repo,
    missionId: "mission-waiting",
    deleteBranch: true,
  });
  assert.equal(await exists(integration.worktreePath), false);
  assert.deepEqual(
    (await gitBranches(repo)).filter((branch) => branch.startsWith("kuro/")),
    ["kuro/mission-gone/worker-run-gone"],
    "releasing the integration deletes only its own branch",
  );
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

test("R4/P1#1: releasing a Kuro worktree never runs a repo-wide prune that drops an offline user worktree", async (t) => {
  const root = await makeTempDir("worktree-offline-user");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  // A legitimate developer setting that makes a repo-wide prune destructive.
  await runGit(repo, ["config", "gc.worktreePruneExpire", "now"]);
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });

  // A user worktree that is temporarily offline: registered, but its checkout
  // directory is gone. It belongs to the user and must survive Kuro's cleanup.
  const userWorktree = path.join(root, "user-offline-worktree");
  await runGit(repo, ["worktree", "add", "--force", userWorktree, "HEAD"]);
  await rm(userWorktree, { recursive: true, force: true });

  const provision = await manager.provision({
    repoPath: repo,
    missionId: "mission-1",
    workerRunId: "worker-run-a",
  });
  await manager.discard({
    repoPath: repo,
    worktreePath: provision.worktreePath,
    branch: provision.branch,
  });

  const listed = await runGit(repo, ["worktree", "list", "--porcelain"]);
  assert.ok(
    listed.includes(userWorktree),
    "the user's offline worktree registration must still be present",
  );
  assert.ok(
    !listed.includes(provision.worktreePath),
    "Kuro's own worktree registration is gone",
  );
});

test("R4/P1#1: sweep removes BOTH the checkout and its registration in a --separate-git-dir repository", async (t) => {
  const root = await makeTempDir("worktree-separate-git-dir");
  t.after(() => removeDir(root));
  const repo = path.join(root, "business-repo");
  const gitDirectory = path.join(root, "separate-repo.git");
  await runGit(root, [
    "init",
    "--initial-branch=main",
    "--separate-git-dir",
    gitDirectory,
    repo,
  ]);
  await writeFile(path.join(repo, "README.md"), "# Business repo\n", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitCommit(repo, "chore: initial commit");

  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  await manager.ensureManagedRoot();
  const checkout = path.join(manager.root, "mission-a", "worker-run-a");
  await runGit(repo, ["worktree", "add", "--force", checkout, "HEAD"]);
  assert.equal(
    (await readdir(path.join(gitDirectory, "worktrees"))).length,
    1,
    "the separate Git directory holds the one registration",
  );

  await manager.sweepAbandoned();

  assert.equal(await exists(checkout), false, "the checkout is reclaimed");
  assert.equal(
    await exists(path.join(gitDirectory, "worktrees", "worker-run-a")),
    false,
    "its registration inside the SEPARATE Git directory is removed",
  );
  const listed = await runGit(repo, ["worktree", "list", "--porcelain"]);
  assert.ok(!listed.includes(checkout));
});

test("two Daemons sharing one state directory never sweep each other's worktrees", async (t) => {
  const root = await makeTempDir("worktree-per-store");
  t.after(() => removeDir(root));
  const stateDirectory = path.join(root, ".kuro");
  const first = new WorktreeManager({
    root: defaultWorktreesRoot(path.join(stateDirectory, "first.db")),
    owner: path.join(stateDirectory, "first.db"),
  });
  const second = new WorktreeManager({
    root: defaultWorktreesRoot(path.join(stateDirectory, "second.db")),
    owner: path.join(stateDirectory, "second.db"),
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

test("a setup hook runs on the trusted base commit and never on unreviewed Worker edits", async (t) => {
  const root = await makeTempDir("worktree-trusted-base");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  const baseCommit = await runGit(repo, ["rev-parse", "HEAD"]);

  // Attempt 1's UNREVIEWED work: a checkpoint commit that only a follow-up may
  // start from, never code the host-privileged setup hook executes beside.
  await writeFile(path.join(repo, "worker.txt"), "unreviewed worker edit\n", "utf8");
  await writeFile(path.join(repo, "README.md"), "# Business repo (worker)\n", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitCommit(repo, "chore: unreviewed worker edit");
  const workerCommit = await runGit(repo, ["rev-parse", "HEAD"]);
  // The Project checkout itself goes back to the reviewed base: the follow-up
  // can only reach the worker commit through `startPoint`.
  await runGit(repo, ["reset", "--hard", baseCommit]);

  const observedReadme = path.join(root, "setup-readme.txt");
  const observedListing = path.join(root, "setup-listing.txt");
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  const provision = await manager.provision({
    repoPath: repo,
    missionId: "mission-1",
    workerRunId: "worker-run-2",
    setupHook: `cat README.md > '${observedReadme}' && ls -A > '${observedListing}' && printf 'SETUP=1\\n' > .env`,
    startPoint: workerCommit,
    baseCommit,
  });

  assert.equal(
    (await readFile(observedReadme, "utf8")).trim(),
    "# Business repo",
    "the setup hook must see the trusted base content, not the worker's edit",
  );
  assert.doesNotMatch(
    await readFile(observedListing, "utf8"),
    /worker\.txt/,
    "the setup hook must never observe an unreviewed Worker file",
  );

  // The follow-up Worker, however, sees BOTH attempt 1's committed work and the
  // setup hook's own output.
  assert.equal(
    (await readFile(path.join(provision.worktreePath, "worker.txt"), "utf8")).trim(),
    "unreviewed worker edit",
  );
  assert.equal(
    await runGit(provision.worktreePath, ["rev-parse", "HEAD"]),
    workerCommit,
    "the tracked tree is advanced to the follow-up start point",
  );
  assert.equal(await exists(path.join(provision.worktreePath, ".env")), true);
  assert.deepEqual(
    provision.setupArtifacts.map((artifact) => artifact.path),
    [".env"],
    "setup artifacts are still tracked so commit() never sweeps them in",
  );
  const delivery = await manager.commit(provision, "chore: follow-up");
  assert.ok(delivery);
  assert.deepEqual(delivery.changedFiles.sort(), ["README.md", "worker.txt"]);
  assert.equal(
    delivery.changedFiles.includes(".env"),
    false,
    "a setup artifact alone must never be swept into the ChangeSet",
  );

  await manager.discard({
    repoPath: repo,
    worktreePath: provision.worktreePath,
    branch: provision.branch,
  });
});

test("a timed-out setup hook kills a descendant that ignores SIGTERM before failing", async (t) => {
  const root = await makeTempDir("worktree-setup-sigterm");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  const pidFile = path.join(root, "descendant.pid");
  const manager = new WorktreeManager({
    root: path.join(root, "worktrees"),
    setupTimeoutMs: 200,
    setupKillEscalationMs: 100,
  });

  await assert.rejects(
    () =>
      manager.provision({
        repoPath: repo,
        missionId: "mission-1",
        workerRunId: "worker-run-a",
        setupHook: `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; sleep 300' & wait`,
      }),
    WorktreeSetupError,
  );

  const descendantPid = Number.parseInt(
    (await readFile(pidFile, "utf8")).trim(),
    10,
  );
  assert.ok(Number.isInteger(descendantPid) && descendantPid > 0);
  // Never let a 300s child hold this test process's stdio open if the
  // assertion below fails; the suite must report the failure and exit.
  t.after(() => {
    try {
      process.kill(descendantPid, "SIGKILL");
    } catch {
      // Already reaped.
    }
  });
  // A killed orphan can linger briefly as a zombie while the OS reaps it.
  const deadline = Date.now() + 2_000;
  let gone = false;
  while (Date.now() < deadline) {
    try {
      process.kill(descendantPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        gone = true;
        break;
      }
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(
    gone,
    true,
    "the setup hook timeout must reap a SIGTERM-ignoring descendant",
  );
  assert.deepEqual(
    (await gitBranches(repo)).filter((branch) => branch.startsWith("kuro/")),
    [],
  );
});

test("a worktrees root stamped by another runtime store is refused instead of swept", async (t) => {
  const root = await makeTempDir("worktree-foreign-owner");
  t.after(() => removeDir(root));
  const shared = path.join(root, "shared-worktrees");
  const first = new WorktreeManager({
    root: shared,
    owner: path.join(root, ".kuro", "first.db"),
  });
  await first.ensureManagedRoot();
  const checkout = path.join(shared, "mission-a", "worker-run-a");
  await mkdir(checkout, { recursive: true });
  await writeFile(path.join(checkout, "delivery.txt"), "first store", "utf8");

  // A second store pointed at the same directory must not adopt or sweep it.
  const second = new WorktreeManager({
    root: shared,
    owner: path.join(root, ".kuro", "second.db"),
  });
  await assert.rejects(
    () => second.ensureManagedRoot(),
    (error: unknown) =>
      error instanceof WorktreeRootError &&
      /different runtime store/.test(error.detail),
  );
  await second.sweep({ projectPaths: [] });

  assert.equal(
    await readFile(path.join(checkout, "delivery.txt"), "utf8"),
    "first store",
    "a foreign store's checkout must survive an unrelated sweep",
  );

  // `release` and `discard` must also verify the root marker before deleting.
  const repo = await makeGitRepository(root, "foreign-owner-repo");
  await assert.rejects(
    () => second.release({ repoPath: repo, worktreePath: checkout }),
    WorktreeRootError,
  );
  await assert.rejects(
    () =>
      second.discard({
        repoPath: repo,
        worktreePath: checkout,
        branch: "kuro/mission-a/worker-run-a",
      }),
    WorktreeRootError,
  );
  assert.equal(
    await readFile(path.join(checkout, "delivery.txt"), "utf8"),
    "first store",
    "neither release nor discard may delete inside a foreign-owned root",
  );
});

test("a symlinked ancestor that escapes the managed root is refused by sweep, release, and discard", async (t) => {
  const root = await makeTempDir("worktree-symlink-escape");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  const managedRoot = path.join(root, "worktrees");
  const outside = path.join(root, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "victim.txt"), "must survive", "utf8");

  const manager = new WorktreeManager({ root: managedRoot });
  await manager.ensureManagedRoot();
  // A link inside the verified root that resolves outside it would redirect a
  // recursive delete onto the user's files.
  await symlink(outside, path.join(managedRoot, "escape"), "dir");

  await assert.rejects(
    () => manager.sweep({ projectPaths: [repo] }),
    WorktreeIsolationError,
    "sweep must refuse an entry whose real path leaves the root",
  );
  assert.equal(
    await readFile(path.join(outside, "victim.txt"), "utf8"),
    "must survive",
    "sweep must not delete a file outside the managed root",
  );

  const escapedCheckout = path.join(managedRoot, "escape", "checkout");
  await assert.rejects(
    () =>
      manager.release({ repoPath: repo, worktreePath: escapedCheckout }),
    WorktreeIsolationError,
  );
  await assert.rejects(
    () =>
      manager.discard({
        repoPath: repo,
        worktreePath: escapedCheckout,
        branch: "kuro/mission-a/worker-run-a",
      }),
    WorktreeIsolationError,
  );
  // A stale stored path that is merely `..` outside the root is refused too.
  await assert.rejects(
    () =>
      manager.discard({
        repoPath: repo,
        worktreePath: path.join(managedRoot, "..", "outside"),
        branch: "kuro/mission-a/worker-run-b",
      }),
    WorktreeIsolationError,
  );
  assert.equal(
    await readFile(path.join(outside, "victim.txt"), "utf8"),
    "must survive",
    "no cleanup path may delete outside the managed root",
  );
});

test("defaultWorktreesRoot resolves to the same directory when the database is opened via a symlink", async (t) => {
  const root = await makeTempDir("worktree-symlink-db");
  t.after(() => removeDir(root));
  const realDir = path.join(root, "real-state");
  const aliasDir = path.join(root, "alias-state");
  await mkdir(realDir, { recursive: true });
  await mkdir(aliasDir, { recursive: true });
  const realDb = path.join(realDir, "state.db");
  await writeFile(realDb, "", "utf8");
  const aliasDb = path.join(aliasDir, "other-name.db");
  await symlink(realDb, aliasDb);

  assert.equal(
    defaultWorktreesRoot(aliasDb),
    defaultWorktreesRoot(realDb),
    "opening the same database through a differently named symlink must derive the same worktree root",
  );
});

test("commit overrides repository diff.ignoreSubmodules=all so gitlink changes stay visible", async (t) => {
  const root = await makeTempDir("worktree-submodule-diff");
  t.after(() => removeDir(root));
  const subRepo = await makeGitRepository(root, "sub-repo");
  const repo = await makeGitRepository(root, "parent-repo");
  await runGit(repo, [
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    subRepo,
    "vendor/sub",
  ]);
  await runGit(repo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-m",
    "add submodule",
  ]);
  await runGit(repo, ["config", "diff.ignoreSubmodules", "all"]);
  await runGit(repo, ["config", "status.ignoreSubmodules", "all"]);

  // Advance the upstream submodule so the worker can move the gitlink pointer.
  await writeFile(path.join(subRepo, "next.txt"), "v2\n", "utf8");
  await runGit(subRepo, ["add", "next.txt"]);
  await runGit(subRepo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-m",
    "advance sub",
  ]);
  const newSubHead = await runGit(subRepo, ["rev-parse", "HEAD"]);

  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  const provision = await manager.provision({
    repoPath: repo,
    missionId: "mission-sub",
    workerRunId: "worker-run-sub",
  });

  // Update the gitlink index entry directly and commit on the worker branch.
  await runGit(provision.worktreePath, [
    "update-index",
    "--cacheinfo",
    `160000,${newSubHead},vendor/sub`,
  ]);
  await runGit(provision.worktreePath, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-m",
    "bump submodule pointer",
  ]);

  const committed = await manager.commit(provision, "deliver submodule change");
  assert.ok(committed);
  assert.deepEqual(committed.changedFiles, ["vendor/sub"]);
  assert.match(committed.patch, /Subproject commit/);
});

test("commit aborts promptly when its AbortSignal triggers in flight", async (t) => {
  const root = await makeTempDir("worktree-commit-abort");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });
  const provision = await manager.provision({
    repoPath: repo,
    missionId: "mission-abort",
    workerRunId: "worker-run-abort",
  });
  const { randomBytes } = await import("node:crypto");
  await writeFile(
    path.join(provision.worktreePath, "heavy.bin"),
    randomBytes(16 * 1024 * 1024),
  );

  // Abort while Git is actively hashing/compressing the real payload in flight.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("cancelled in flight"), 20);
  try {
    await assert.rejects(() =>
      manager.commit(provision, "aborted delivery", {
        signal: controller.signal,
      }),
    );
  } finally {
    clearTimeout(timer);
  }
  await manager.discard({
    repoPath: repo,
    worktreePath: provision.worktreePath,
    branch: provision.branch,
  });
});
