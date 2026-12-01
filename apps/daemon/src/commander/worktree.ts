import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import type { ChangeSetRecord } from "@kuro/core";
import {
  git,
  gitCommitStaged,
  gitEnvironment,
  gitHead,
  gitProbe,
  gitTopLevel,
  parseGitPorcelainZ,
  type GitOptions,
} from "../git.ts";
import { canonicalPath, isPathInside } from "../paths.ts";
import { createProcessGroupController } from "../processGroup.ts";

/** The Daemon-owned directory tree a worktree checkout may live in. */
export class WorktreeIsolationError extends Error {
  readonly worktreePath: string;
  readonly repositoryPath: string;

  constructor(worktreePath: string, repositoryPath: string) {
    super(
      `Worktree ${worktreePath} must not live inside the target repository ${repositoryPath}`,
    );
    this.name = "WorktreeIsolationError";
    this.worktreePath = worktreePath;
    this.repositoryPath = repositoryPath;
  }
}

/**
 * A directory that is not, or may no longer be, a Daemon-owned worktree root.
 * Sweeping an arbitrary directory would delete a user's files, so ownership is
 * proven by a marker file before anything below it is removed.
 */
export class WorktreeRootError extends Error {
  readonly root: string;
  readonly detail: string;

  constructor(root: string, detail: string) {
    super(`Worktrees root ${root} is unusable: ${detail}`);
    this.name = "WorktreeRootError";
    this.root = root;
    this.detail = detail;
  }
}

/** A per-Project worktree setup hook could not be executed successfully. */
export class WorktreeSetupError extends Error {
  readonly worktreePath: string;
  readonly hook: string;
  readonly output: string;

  constructor(worktreePath: string, hook: string, output: string) {
    super(
      `Worktree setup hook failed in ${worktreePath}: ${hook}${
        output ? `\n${output.trim()}` : ""
      }`,
    );
    this.name = "WorktreeSetupError";
    this.worktreePath = worktreePath;
    this.hook = hook;
    this.output = output;
  }
}

/** A Worker Run left its checkout on the wrong branch or rewrote history. */
export class WorkerBranchError extends Error {
  readonly worktreePath: string;
  readonly detail: string;

  constructor(worktreePath: string, detail: string) {
    super(`Worker Run worktree ${worktreePath} is unusable: ${detail}`);
    this.name = "WorkerBranchError";
    this.worktreePath = worktreePath;
    this.detail = detail;
  }
}

/** A working-tree entry and the bytes it held when it was observed. */
export interface WorktreeArtifact {
  path: string;
  fingerprint: string;
  /** False when Git reported the entry as untracked (`??`). */
  tracked: boolean;
}

/** An isolated checkout the Daemon prepared for one writable Worker Run. */
/** Canonical diff rendering for ChangeSets, independent of repo config. */
const CANONICAL_DIFF_ARGS = [
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.srcPrefix=a/",
  "-c",
  "diff.dstPrefix=b/",
  "-c",
  "diff.suppressBlankEmpty=false",
  "-c",
  "diff.relative=false",
] as const;

export interface WorktreeProvision {
  /** The Project repository the checkout belongs to. */
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  /**
   * Non-ignored files and symlinks the setup hook created or modified. They are
   * the hook's work, not the Agent's, so an untouched entry is never staged
   * into the Worker Run's ChangeSet.
   */
  setupArtifacts: readonly WorktreeArtifact[];
  /**
   * True for a disposable detached read-only checkout. It has NO branch
   * (`branch` is an empty string), is never committed, and is removed instead
   * of released when its turn finishes.
   */
  readOnly?: boolean;
}

export interface WorktreeCommit {
  headCommit: string;
  changedFiles: string[];
  diffStat: ChangeSetRecord["diffStat"];
  patch: string;
}

/** One interrupted Worker Run whose checkout and branch must be reclaimed. */
export interface AbandonedWorktree {
  repoPath: string;
  worktreePath: string;
  branch: string;
}

export interface WorktreeManagerOptions {
  /** Daemon-owned root; never inside a Project repository. */
  root: string;
  /**
   * Identity of the runtime store that owns this root. Two stores pointing at
   * the same directory must never sweep each other's checkouts, so the marker
   * records this identity and a mismatch is refused. Defaults to the root path
   * itself when no store identity is supplied.
   */
  owner?: string;
  setupTimeoutMs?: number;
  /** Grace period between `SIGTERM` and repeated `SIGKILL` for a setup hook. */
  setupKillEscalationMs?: number;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_SETUP_TIMEOUT_MS = 120_000;
const DEFAULT_SETUP_KILL_ESCALATION_MS = 2_000;

/** Marker proving a directory tree is Daemon-owned and safe to sweep. */
export const WORKTREES_ROOT_MARKER = ".kuro-worktrees-root";
const WORKTREES_ROOT_MARKER_PREFIX = "kuro-worktrees-root";
const WORKTREES_ROOT_MARKER_VERSION = 2;

/**
 * The ownership identity stored in `.kuro-worktrees-root`: a SHA-256 digest of
 * the owning runtime store, so `profile.db` and `profile` never share a root and
 * a store can recognize (and refuse) a root another store created.
 */
function worktreesRootMarker(ownerDigest: string): string {
  return `${WORKTREES_ROOT_MARKER_PREFIX}\nversion: ${WORKTREES_ROOT_MARKER_VERSION}\nowner: ${ownerDigest}\n`;
}

function markerOwner(content: string): string | null {
  const match = new RegExp(
    `^${WORKTREES_ROOT_MARKER_PREFIX}\\nversion: ${WORKTREES_ROOT_MARKER_VERSION}\\nowner: ([0-9a-f]{64})\\n$`,
  ).exec(content);
  return match?.[1] ?? null;
}

/** `git worktree add` must never run a repository's `post-checkout` hook. */
const SUPPRESS_REPOSITORY_HOOKS = `core.hooksPath=${devNull}`;

/**
 * The default Daemon-owned worktree root for one runtime store. Both the full
 * basename and a hash of the canonical store path feed the name, so two stores
 * in the same state directory (`profile.db` and a database literally named
 * `profile`) can never derive the same root and sweep each other's checkouts.
 */
export function defaultWorktreesRoot(stateDbPath: string): string {
  const canonicalDb = canonicalPath(stateDbPath);
  const directory = path.dirname(canonicalDb);
  const storeName =
    path
      .basename(canonicalDb)
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[.-]+|[.-]+$/g, "")
      .slice(0, 60) || "store";
  const digest = createHash("sha256")
    .update(canonicalDb)
    .digest("hex")
    .slice(0, 12);
  return path.join(directory, "worktrees", `worktrees-${storeName}-${digest}`);
}

/** A branch component must be a valid, shell-safe Git ref segment. */
function refComponent(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 60) || "worker-run"
  );
}

/**
 * Owns Git worktrees for writable Worker Runs (ADR-0007). Every checkout is
 * keyed by `workerRunId` under the Mission, so two Tasks dispatched to the same
 * Agent — even concurrently — can never share or overwrite a tree, a branch, or
 * an index. The target repository's own working tree is only ever read.
 */
export class WorktreeManager {
  readonly root: string;
  private readonly ownerDigest: string;
  private readonly setupTimeoutMs: number;
  private readonly setupKillEscalationMs: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: WorktreeManagerOptions) {
    this.root = path.resolve(options.root);
    this.ownerDigest = createHash("sha256")
      .update(canonicalPath(options.owner ?? this.root))
      .digest("hex");
    this.setupTimeoutMs = options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
    this.setupKillEscalationMs =
      options.setupKillEscalationMs ?? DEFAULT_SETUP_KILL_ESCALATION_MS;
    this.env = options.env ?? process.env;
  }

  /** The Mission-scoped worktree tree, so parallel Missions never overlap. */
  missionRoot(missionId: string): string {
    return path.join(this.root, refComponent(missionId));
  }

  /** The one checkout directory owned by a single Worker Run attempt. */
  worktreePathFor(missionId: string, workerRunId: string): string {
    return path.join(this.missionRoot(missionId), refComponent(workerRunId));
  }

  /** The one branch owned by a single Worker Run attempt. */
  branchFor(missionId: string, workerRunId: string): string {
    return `kuro/${refComponent(missionId)}/${refComponent(workerRunId)}`;
  }

  /** The Mission's one integration branch (`kuro/<mission-id>/integration`). */
  integrationBranchFor(missionId: string): string {
    return `kuro/${refComponent(missionId)}/integration`;
  }

  /** The reviewable integration checkout, kept until human acceptance. */
  integrationWorktreePathFor(missionId: string): string {
    return path.join(this.missionRoot(missionId), "integration");
  }

  /**
   * Creates (or recreates) the Mission integration branch and its checkout from
   * `baseCommit`. Any previous integration branch is deleted first, so a retry
   * after rework can never inherit a half-merged tree.
   */
  async provisionIntegration(input: {
    repoPath: string;
    missionId: string;
    baseCommit: string;
  }): Promise<{
    repoPath: string;
    worktreePath: string;
    branch: string;
    baseCommit: string;
  }> {
    const repoRoot = await this.assertRepositoryIdentity(input.repoPath);
    const worktreePath = this.integrationWorktreePathFor(input.missionId);
    const branch = this.integrationBranchFor(input.missionId);
    this.assertSafeRoot([repoRoot]);
    await this.assertProvisionableWorktreePath(worktreePath, repoRoot);
    await this.ensureManagedRoot();

    await mkdir(path.dirname(worktreePath), { recursive: true });
    await this.removeCheckoutPath(repoRoot, worktreePath);
    await this.deleteBranchIfPresent(repoRoot, branch);

    try {
      await git(repoRoot, [
        "-c",
        SUPPRESS_REPOSITORY_HOOKS,
        "worktree",
        "add",
        "--force",
        "-b",
        branch,
        worktreePath,
        input.baseCommit,
      ]);
    } catch (error) {
      await this.removeCheckoutPath(repoRoot, worktreePath);
      await this.deleteBranchIfPresent(repoRoot, branch);
      throw error;
    }

    return {
      repoPath: repoRoot,
      worktreePath,
      branch,
      baseCommit: input.baseCommit,
    };
  }

  /**
   * Removes a Mission's integration checkout, and optionally its branch. A
   * conflict abort always deletes the branch (nothing reviewable was produced);
   * a kept delivery keeps the branch but drops the disposable checkout.
   */
  async releaseIntegration(input: {
    repoPath: string;
    missionId: string;
    deleteBranch: boolean;
    /**
     * When set, the branch is deleted with an atomic compare-and-delete pinned to
     * this commit. A branch that moved concurrently is preserved (never force
     * deleted), so post-acceptance cleanup can never discard unmerged work.
     */
    expectedHeadCommit?: string;
  }): Promise<{ worktreeRemoved: boolean; branchDeleted: boolean }> {
    const repoRoot = await this.assertRepositoryIdentity(input.repoPath);
    const worktreePath = this.integrationWorktreePathFor(input.missionId);
    const branch = this.integrationBranchFor(input.missionId);
    await this.removeCheckoutPath(repoRoot, worktreePath);
    const worktreeRemoved = !(await pathExists(worktreePath));
    if (!input.deleteBranch) {
      return { worktreeRemoved, branchDeleted: false };
    }
    if (input.expectedHeadCommit !== undefined) {
      // A moved branch is preserved (never force-deleted); the checkout removal
      // result is reported independently.
      const deleted = await this.deleteBranchPinned(
        repoRoot,
        branch,
        input.expectedHeadCommit,
      );
      return { worktreeRemoved, branchDeleted: deleted };
    }
    const deleted = await this.deleteBranchIfPresent(repoRoot, branch);
    return { worktreeRemoved, branchDeleted: deleted };
  }

  /**
   * Refuses a root that is, contains, or lives inside any knowledge repository.
   * A worktree root inside a Project could be committed or wiped by Git; one
   * that contains a Project could be swept by the Daemon. Both are fatal.
   */
  assertSafeRoot(protectedPaths: readonly string[]): void {
    const canonicalRoot = canonicalPath(this.root);
    for (const protectedPath of protectedPaths) {
      const canonicalProtected = canonicalPath(protectedPath);
      if (canonicalRoot === canonicalProtected) {
        throw new WorktreeIsolationError(this.root, canonicalProtected);
      }
      if (isPathInside(canonicalRoot, canonicalProtected)) {
        throw new WorktreeIsolationError(this.root, canonicalProtected);
      }
      if (isPathInside(canonicalProtected, canonicalRoot)) {
        throw new WorktreeIsolationError(canonicalProtected, canonicalRoot);
      }
    }
  }

  /**
   * Creates the Daemon-owned root and stamps it with the ownership marker. A
   * pre-existing directory without the marker is refused rather than adopted:
   * sweeping it later would delete files Kuro did not create. A marker written
   * by a different runtime store is refused too, so two stores can never sweep
   * each other's checkouts even when they point at the same root.
   */
  async ensureManagedRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const markerPath = path.join(this.root, WORKTREES_ROOT_MARKER);
    const marker = await readFile(markerPath, "utf8").catch(
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      },
    );
    if (marker !== null) {
      this.assertMarkerOwner(marker);
      return;
    }
    // A non-empty directory without the marker is somebody else's. Adopting it
    // would let a later sweep delete files Kuro never created.
    const entries = await readdir(this.root);
    if (entries.length > 0) {
      throw new WorktreeRootError(
        this.root,
        `directory is not empty and has no ${WORKTREES_ROOT_MARKER} marker`,
      );
    }
    await writeFile(markerPath, worktreesRootMarker(this.ownerDigest), {
      flag: "wx",
    });
  }

  /**
   * Creates `kuro/<mission>/<workerRun>` from the Project's current HEAD, runs
   * the Project's setup hook inside the fresh checkout, and records what the
   * hook itself produced.
   */
  async provision(input: {
    repoPath: string;
    missionId: string;
    workerRunId: string;
    setupHook?: string;
    signal?: AbortSignal;
    /** Commit to branch from; defaults to the repository's current HEAD. */
    startPoint?: string | null;
    /**
     * Commit this attempt's ChangeSet diffs from. A follow-up attempt passes the
     * ORIGINAL base commit so its delivery still includes the first attempt.
     * Defaults to `startPoint`.
     */
    baseCommit?: string | null;
  }): Promise<WorktreeProvision> {
    const worktreePath = this.worktreePathFor(input.missionId, input.workerRunId);
    const branch = this.branchFor(input.missionId, input.workerRunId);

    // Git may only ever operate on the registered Project repository itself. A
    // Project path that is a subdirectory of an enclosing checkout must never
    // have its worktrees (or branches) created in the enclosing repository.
    const repoRoot = await this.assertRepositoryIdentity(input.repoPath);
    this.assertSafeRoot([repoRoot]);
    await this.assertProvisionableWorktreePath(worktreePath, repoRoot);
    await this.ensureManagedRoot();

    const headCommit = (await gitHead(repoRoot)) ?? null;
    if (headCommit === null) {
      throw new Error(
        `Project repository has no HEAD commit to branch a worktree from: ${repoRoot}`,
      );
    }
    const startPoint = input.startPoint ?? headCommit;
    const baseCommit = input.baseCommit ?? startPoint;
    // A setup hook is host-privileged code. It may only ever run on REVIEWED
    // state, so a follow-up attempt whose start point is an unreviewed Worker
    // commit creates the checkout at the trusted base first, runs the hook
    // there, and only then advances the tracked tree to the start point.
    const hookOnTrustedBase =
      input.setupHook !== undefined && startPoint !== baseCommit;
    const checkoutPoint = hookOnTrustedBase ? baseCommit : startPoint;

    await mkdir(path.dirname(worktreePath), { recursive: true });
    // A reused workerRunId (restored runtime store) must never inherit a
    // half-cleaned checkout from an interrupted boot.
    await this.removeCheckoutPath(repoRoot, worktreePath);
    await this.deleteBranchIfPresent(repoRoot, branch);

    try {
      await git(repoRoot, [
        "-c",
        SUPPRESS_REPOSITORY_HOOKS,
        "worktree",
        "add",
        "--force",
        "-b",
        branch,
        worktreePath,
        checkoutPoint,
      ]);
    } catch (error) {
      // A partial `worktree add` can leave the checkout directory and the branch
      // ref behind; roll both back so no half-prepared attempt is observable.
      await this.removeCheckoutPath(repoRoot, worktreePath);
      await this.deleteBranchIfPresent(repoRoot, branch);
      throw error;
    }

    let setupArtifacts: readonly WorktreeArtifact[] = [];
    if (input.setupHook) {
      try {
        await this.runSetupHook(worktreePath, input.setupHook, input.signal);
        setupArtifacts = await this.snapshotWorkingTree(worktreePath);
        if (hookOnTrustedBase) {
          // Advance to the reviewed follow-up start point with a fast-forward
          // merge: no repository hook runs (`core.hooksPath=/dev/null`) and no
          // untracked setup artifact is deleted, so the follow-up sees BOTH the
          // setup output and the previous attempt's committed work. The setup
          // fingerprints above stay valid because the merge refuses to touch a
          // locally modified tracked file instead of silently overwriting it.
          await git(worktreePath, [
            "-c",
            SUPPRESS_REPOSITORY_HOOKS,
            "merge",
            "--ff-only",
            startPoint,
          ]);
        }
      } catch (error) {
        // A hook that fails must not leave a half-prepared checkout or branch:
        // the attempt never reaches the Agent, so nothing here is a delivery.
        // Cleanup is best-effort so the hook's own failure stays the reason.
        await this.discard({ repoPath: repoRoot, worktreePath, branch }).catch(
          () => {
            // Nothing safe to reclaim; the failure below is authoritative.
          },
        );
        throw error;
      }
    }

    return {
      repoPath: repoRoot,
      worktreePath,
      branch,
      baseCommit,
      setupArtifacts,
    };
  }

  /**
   * Creates a disposable DETACHED read-only checkout for one Leader/Agent turn.
   * `git worktree add --detach` creates ZERO branches in the target business
   * repository, so a read-only turn can never leak a ref even if the Daemon is
   * killed before cleanup.
   */
  async provisionReadOnly(input: {
    repoPath: string;
    missionId: string;
    workerRunId: string;
    setupHook?: string;
    signal?: AbortSignal;
  }): Promise<WorktreeProvision> {
    const worktreePath = this.worktreePathFor(input.missionId, input.workerRunId);
    const repoRoot = await this.assertRepositoryIdentity(input.repoPath);
    this.assertSafeRoot([repoRoot]);
    await this.assertProvisionableWorktreePath(worktreePath, repoRoot);
    await this.ensureManagedRoot();

    const baseCommit = await gitHead(repoRoot);
    if (baseCommit === null) {
      throw new Error(
        `Project repository has no HEAD commit to detach a worktree from: ${repoRoot}`,
      );
    }

    await mkdir(path.dirname(worktreePath), { recursive: true });
    // A reused id (restored runtime store) must never inherit a half-cleaned
    // checkout from an interrupted boot.
    await this.removeCheckoutPath(repoRoot, worktreePath);
    try {
      await git(repoRoot, [
        "-c",
        SUPPRESS_REPOSITORY_HOOKS,
        "worktree",
        "add",
        "--detach",
        "--force",
        worktreePath,
        baseCommit,
      ]);
    } catch (error) {
      await this.removeCheckoutPath(repoRoot, worktreePath);
      throw error;
    }

    let setupArtifacts: readonly WorktreeArtifact[] = [];
    if (input.setupHook) {
      try {
        await this.runSetupHook(worktreePath, input.setupHook, input.signal);
        setupArtifacts = await this.snapshotWorkingTree(worktreePath);
      } catch (error) {
        await this.release({ repoPath: repoRoot, worktreePath }).catch(() => {
          // The hook's own failure is authoritative.
        });
        throw error;
      }
    }

    return {
      repoPath: repoRoot,
      worktreePath,
      branch: "",
      baseCommit,
      setupArtifacts,
      readOnly: true,
    };
  }

  /**
   * The ONE read-only checkout helper shared by the Mission and Continuity
   * runners. It provisions a detached checkout, runs the turn, and ALWAYS
   * removes the checkout and its Git registration again — even when the turn
   * throws or is aborted.
   */
  async withReadOnlyWorktree<T>(
    input: {
      repoPath: string;
      missionId: string;
      workerRunId: string;
      setupHook?: string;
      signal?: AbortSignal;
    },
    run: (provision: WorktreeProvision) => Promise<T>,
  ): Promise<T> {
    const provision = await this.provisionReadOnly(input);
    try {
      return await run(provision);
    } finally {
      await this.release({
        repoPath: provision.repoPath,
        worktreePath: provision.worktreePath,
      }).catch(() => {
        // Cleanup is best effort: the turn's own outcome is authoritative.
      });
    }
  }

  /**
   * Commits what the Agent itself wrote on its dedicated branch, then returns
   * the ChangeSet-shaped delivery. Returns `null` only when the branch still
   * points at `baseCommit`: an Agent that committed its own edits produces a
   * ChangeSet even though its working tree is clean.
   */
  async commit(
    provision: WorktreeProvision,
    message: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorktreeCommit | null> {
    const gitOpts: GitOptions =
      options.signal !== undefined ? { signal: options.signal } : {};
    const repoRoot = await this.assertRepositoryIdentity(
      provision.repoPath,
      gitOpts,
    );
    if (repoRoot !== provision.repoPath) {
      throw new WorkerBranchError(
        provision.worktreePath,
        `repository root changed to ${repoRoot}`,
      );
    }

    const branch = await git(
      provision.worktreePath,
      ["symbolic-ref", "--short", "HEAD"],
      gitOpts,
    );
    if (branch !== provision.branch) {
      throw new WorkerBranchError(
        provision.worktreePath,
        `expected branch ${provision.branch} but HEAD is on ${branch}`,
      );
    }
    try {
      await git(
        provision.worktreePath,
        ["merge-base", "--is-ancestor", provision.baseCommit, "HEAD"],
        gitOpts,
      );
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new WorkerBranchError(
        provision.worktreePath,
        `base commit ${provision.baseCommit} is no longer an ancestor of HEAD`,
      );
    }

    const workerPaths = await this.workerOwnedPaths(provision, gitOpts);
    let headCommit =
      (await gitHead(provision.worktreePath, gitOpts)) ?? provision.baseCommit;
    if (workerPaths.length > 0) {
      // A fresh checkout starts with an index equal to `baseCommit`, so
      // resetting it only discards the worker's (and setup hook's) staging.
      // Everything the Agent actually owns is then re-staged from the working
      // tree; committing the index (no pathspec) is what lets a rename's
      // deleted source path be part of the delivery.
      await git(provision.worktreePath, ["reset", "--quiet"], gitOpts);
      await git(
        provision.worktreePath,
        ["add", "--all", "--", ...workerPaths],
        gitOpts,
      );
      headCommit = await gitCommitStaged(
        provision.worktreePath,
        message,
        gitOpts,
      );
    }

    // A Worker Run that commits its own work with `git add -A` can sweep the
    // setup hook's untouched output (tracked or untracked) into its commit.
    // Rebuilding cleanly onto `baseCommit` ensures neither the final diff nor
    // intermediate commits in the retained worker branch carry setup artifacts.
    if (headCommit !== provision.baseCommit) {
      headCommit = await this.stripUntouchedSetupArtifacts(
        provision,
        headCommit,
        message,
        gitOpts,
      );
    }

    if (headCommit === provision.baseCommit) return null;

    const base = provision.baseCommit;
    // `--no-renames` reports BOTH sides of a committed rename, and
    // `--ignore-submodules=none` overrides any repo-local `diff.ignoreSubmodules`
    // so an out-of-scope gitlink change cannot slip past write-scope checks.
    const listed = await git(
      provision.worktreePath,
      [
        "diff",
        "--no-renames",
        "--no-ext-diff",
        "--ignore-submodules=none",
        "--name-only",
        "-z",
        base,
        headCommit,
      ],
      { ...gitOpts, trim: false },
    );
    const changedFiles = listed.split("\0").filter((entry) => entry !== "");

    const numstat = await git(
      provision.worktreePath,
      [
        "diff",
        "--no-renames",
        "--no-ext-diff",
        "--ignore-submodules=none",
        "--numstat",
        base,
        headCommit,
      ],
      { ...gitOpts, trim: false },
    );
    let insertions = 0;
    let deletions = 0;
    for (const line of numstat.split("\n")) {
      const [added, removed] = line.split("\t");
      if (added === undefined || removed === undefined) continue;
      insertions += Number.parseInt(added, 10) || 0;
      deletions += Number.parseInt(removed, 10) || 0;
    }

    // `--no-textconv` refuses a repository-local textconv driver (which would
    // render a binary edit as text), `--no-ext-diff` bypasses configured diff
    // helpers, `--ignore-submodules=none` keeps gitlink changes visible, and
    // `--binary` keeps a binary edit reproducible instead of reducing it to
    // "Binary files differ".
    const patch = await git(
      provision.worktreePath,
      [
        ...CANONICAL_DIFF_ARGS,
        "diff",
        "--no-textconv",
        "--no-ext-diff",
        "--ignore-submodules=none",
        "--binary",
        base,
        headCommit,
      ],
      { ...gitOpts, trim: false },
    );

    return {
      headCommit,
      changedFiles,
      diffStat: {
        filesChanged: changedFiles.length,
        insertions,
        deletions,
      },
      patch,
    };
  }

  /**
   * Removes setup-hook output (both untracked files and setup-modified tracked
   * files) that a worker committed untouched, rewriting cleanly onto
   * `baseCommit` so the retained worker branch history never retains leaked
   * setup artifacts (such as `.env` files or hook edits).
   */
  private async stripUntouchedSetupArtifacts(
    provision: WorktreeProvision,
    headCommit: string,
    message: string,
    gitOpts: GitOptions = {},
  ): Promise<string> {
    if (provision.setupArtifacts.length === 0) return headCommit;

    const changed = new Set(
      (
        await git(
          provision.worktreePath,
          [
            "diff",
            "--no-renames",
            "--no-ext-diff",
            "--ignore-submodules=none",
            "--name-only",
            "-z",
            provision.baseCommit,
            headCommit,
          ],
          { ...gitOpts, trim: false },
        )
      )
        .split("\0")
        .filter((entry) => entry !== ""),
    );

    const historyChanged = new Set(
      (
        await git(
          provision.worktreePath,
          [
            "log",
            "--format=",
            "--name-only",
            "-z",
            "--no-renames",
            "--ignore-submodules=none",
            `${provision.baseCommit}..${headCommit}`,
          ],
          { ...gitOpts, trim: false },
        )
      )
        .split("\0")
        .filter((entry) => entry !== ""),
    );

    const leakedUntracked: string[] = [];
    const leakedTracked: string[] = [];
    let needsHistorySquash = false;
    for (const artifact of provision.setupArtifacts) {
      if (historyChanged.has(artifact.path)) {
        // Even if the worker later removed a setup artifact, squash onto
        // `baseCommit` so no intermediate commit keeps it in branch history.
        needsHistorySquash = true;
      }
      if (!changed.has(artifact.path)) continue;
      const current = await fingerprintPath(
        provision.worktreePath,
        artifact.path,
      );
      // A setup artifact the Agent actually modified is genuine work.
      if (current !== artifact.fingerprint) continue;
      if (artifact.tracked) leakedTracked.push(artifact.path);
      else leakedUntracked.push(artifact.path);
    }
    if (
      leakedUntracked.length === 0 &&
      leakedTracked.length === 0 &&
      !needsHistorySquash
    ) {
      return headCommit;
    }

    // Reset the index to `HEAD` first so any staged-but-uncommitted setup file
    // sitting in the index cannot be swept into the rewritten commit.
    await git(provision.worktreePath, ["reset", "--quiet", "HEAD"], gitOpts);

    // Index-only cleanup (`rm --cached` and `reset <baseCommit> --`) never
    // invokes `post-checkout` hooks.
    if (leakedUntracked.length > 0) {
      await git(
        provision.worktreePath,
        ["rm", "--cached", "-r", "--force", "--quiet", "--", ...leakedUntracked],
        gitOpts,
      );
    }
    if (leakedTracked.length > 0) {
      await git(
        provision.worktreePath,
        ["reset", "--quiet", provision.baseCommit, "--", ...leakedTracked],
        gitOpts,
      );
    }

    // Squash onto `baseCommit` so no ancestor commit on the retained worker
    // branch keeps the leaked setup artifact in Git history.
    await git(
      provision.worktreePath,
      ["reset", "--soft", provision.baseCommit],
      gitOpts,
    );
    const remaining = (
      await git(
        provision.worktreePath,
        [
          "diff",
          "--cached",
          "--no-renames",
          "--no-ext-diff",
          "--ignore-submodules=none",
          "--name-only",
          "-z",
        ],
        { ...gitOpts, trim: false },
      )
    )
      .split("\0")
      .filter((entry) => entry !== "");
    if (remaining.length === 0) {
      throw new WorkerBranchError(
        provision.worktreePath,
        "its only commit contained untouched setup-hook artifacts",
      );
    }
    return gitCommitStaged(provision.worktreePath, message, gitOpts);
  }

  /**
   * Removes the disposable checkout but keeps the branch, so a committed
   * ChangeSet stays verifiable in the target repository's object store.
   */
  async release(input: {
    repoPath: string;
    worktreePath: string;
  }): Promise<void> {
    const repoRoot = await this.assertRepositoryIdentity(input.repoPath);
    await this.removeCheckoutPath(repoRoot, input.worktreePath);
  }

  /**
   * Removes a failed, cancelled, or timed-out checkout together with its branch,
   * so no half-finished work is ever mistaken for a deliverable.
   */
  async discard(input: {
    repoPath: string;
    worktreePath: string;
    branch: string;
  }): Promise<void> {
    const repoRoot = await this.assertRepositoryIdentity(input.repoPath);
    await this.removeCheckoutPath(repoRoot, input.worktreePath);
    await this.deleteBranchIfPresent(repoRoot, input.branch);
  }

  /**
   * Deletes one superseded worker branch. A stop-and-resume checkpoint keeps its
   * branch until the follow-up checkout has been created from that commit, so
   * the preserved work is never unreachable in between.
   */
  async deleteBranch(input: {
    repoPath: string;
    branch: string;
  }): Promise<void> {
    if (input.branch.trim().length === 0) return;
    const repoRoot = await this.assertRepositoryIdentity(input.repoPath);
    await this.deleteBranchIfPresent(repoRoot, input.branch);
  }

  /**
   * Boot-time housekeeping (ADR-0009). Only managed subdirectories inside a
   * verified Daemon-owned root are removed, and interrupted Worker Runs recorded
   * in SQLite are reclaimed first: their checkout, their branch, and the Git
   * registration for that exact path. A blanket `git worktree prune` would also
   * delete the user's own unrelated worktree registrations, so it is never run.
   */
  async sweep(input: {
    projectPaths: readonly string[];
    abandoned?: readonly AbandonedWorktree[];
    /**
     * Missions whose integration checkout must survive the boot sweep: a
     * delivery waiting at the human acceptance boundary is live state, not an
     * abandoned run, even though its Leader Session already exited.
     */
    preserveMissionIds?: readonly string[];
  }): Promise<void> {
    // Defense in depth: a root that overlaps a knowledge repository is never
    // swept, whatever the caller believes about it.
    this.assertSafeRoot(input.projectPaths);
    // Ownership is proven BEFORE any stored path is touched: a root that is
    // missing or belongs to another runtime store is left exactly as it is.
    if (!(await directoryExists(this.root))) return;
    try {
      await this.assertManagedRoot();
    } catch (error) {
      // An unmarked or foreign directory is not Kuro's, so it is left alone.
      if (error instanceof WorktreeRootError) return;
      throw error;
    }

    for (const abandoned of input.abandoned ?? []) {
      let repoRoot: string;
      try {
        repoRoot = await this.assertRepositoryIdentity(abandoned.repoPath);
      } catch {
        // The Project is no longer a repository; its checkout is still removable
        // when it is provably inside the verified Daemon-owned root.
        this.assertManagedContainment(abandoned.worktreePath);
        await rm(abandoned.worktreePath, { recursive: true, force: true }).catch(
          () => {
            // Already gone; nothing to reclaim.
          },
        );
        continue;
      }
      await this.removeCheckoutPath(repoRoot, abandoned.worktreePath);
      await this.deleteBranchIfPresent(repoRoot, abandoned.branch);
    }

    await this.sweepAbandoned(
      new Set(
        (input.preserveMissionIds ?? []).map((missionId) =>
          path.basename(this.missionRoot(missionId)),
        ),
      ),
    );
  }

  /**
   * Boot-time recovery for checkouts a crash (`SIGKILL`) left behind. A leftover
   * directory may still be REGISTERED as a Git worktree in the target business
   * repository; deleting it without unregistering leaves a stale
   * `git worktree list` entry forever. Every nested `.git` FILE is therefore
   * resolved to ITS OWN registration directory and unregistered before the
   * directory itself is deleted. Only that one registration is ever removed:
   * `git worktree prune` would also drop a developer's temporarily offline
   * worktrees, which are none of Kuro's business.
   */
  async sweepAbandoned(preserve: ReadonlySet<string> = new Set()): Promise<void> {
    const entries = await readdir(this.root, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === WORKTREES_ROOT_MARKER) continue;
      // A Mission at the acceptance boundary keeps its integration checkout.
      if (preserve.has(entry.name)) continue;
      const target = path.join(this.root, entry.name);
      // A symlinked ancestor could otherwise redirect this recursive delete
      // outside the verified root.
      this.assertManagedContainment(target);
      await this.pruneRegisteredWorktrees(target);
      await rm(target, {
        recursive: true,
        force: true,
      });
    }
  }

  /**
   * Finds `.git` FILES below `target` and unregisters each checkout by removing
   * only its own registration directory. This works for a standard
   * `<repo>/.git/worktrees/<name>` layout AND for a repository initialized with
   * `--separate-git-dir`, because the registration is located from the
   * checkout's own `gitdir:` pointer rather than from a guessed repository
   * root.
   */
  private async pruneRegisteredWorktrees(target: string): Promise<void> {
    const checkouts: string[] = [];
    const collect = async (directory: string, depth: number): Promise<void> => {
      if (depth > 6) return;
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === ".git" && entry.isFile()) {
          checkouts.push(directory);
          continue;
        }
        // `.git` directories and symlinked directories are never followed: a
        // nested repository's metadata is not a worktree registration, and a
        // symlink could point outside the verified root.
        if (entry.isDirectory() && entry.name !== ".git") {
          await collect(path.join(directory, entry.name), depth + 1);
        }
      }
    };
    await collect(target, 0);
    for (const checkout of checkouts) {
      await removeWorktreeRegistration(checkout).catch(() => {
        // A `.git` file not owned by a worktree registration is left alone; the
        // directory removal below still reclaims the checkout.
      });
    }
  }

  /** Refuses a root that lost its marker between boot phases. */
  private async assertManagedRoot(): Promise<void> {
    const marker = await readFile(
      path.join(this.root, WORKTREES_ROOT_MARKER),
      "utf8",
    ).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (marker === null) {
      throw new WorktreeRootError(
        this.root,
        `marker ${WORKTREES_ROOT_MARKER} is missing`,
      );
    }
    this.assertMarkerOwner(marker);
  }

  /** Proves the marker was written by THIS runtime store, not another one. */
  private assertMarkerOwner(marker: string): void {
    const owner = markerOwner(marker);
    if (owner === null) {
      throw new WorktreeRootError(
        this.root,
        `marker ${WORKTREES_ROOT_MARKER} is not Kuro's`,
      );
    }
    if (owner !== this.ownerDigest) {
      throw new WorktreeRootError(
        this.root,
        `marker ${WORKTREES_ROOT_MARKER} belongs to a different runtime store`,
      );
    }
  }

  /**
   * Proves a path the manager is about to delete is physically inside the
   * verified root. Canonical containment resolves every symlinked ancestor, so
   * a link that points outside the root is refused before `rm -r` runs.
   */
  private assertManagedContainment(targetPath: string): void {
    const canonicalManagedRoot = canonicalPath(this.root);
    const canonicalTarget = canonicalPath(targetPath);
    if (
      canonicalTarget === canonicalManagedRoot ||
      !isPathInside(canonicalTarget, canonicalManagedRoot)
    ) {
      throw new WorktreeIsolationError(targetPath, canonicalManagedRoot);
    }
  }

  /**
   * Proves the checkout lives inside the managed root and outside the Project
   * repository. Both directions matter: a checkout inside the business repo
   * would appear as untracked work, and one outside the managed root could not
   * be swept safely.
   */
  private async assertProvisionableWorktreePath(
    worktreePath: string,
    repoRoot: string,
  ): Promise<void> {
    const canonicalManagedRoot = canonicalPath(this.root);
    const canonicalWorktree = canonicalPath(worktreePath);
    const canonicalRepo = canonicalPath(repoRoot);
    if (!isPathInside(canonicalWorktree, canonicalManagedRoot)) {
      throw new WorktreeIsolationError(worktreePath, canonicalManagedRoot);
    }
    if (
      canonicalWorktree === canonicalRepo ||
      isPathInside(canonicalWorktree, canonicalRepo)
    ) {
      throw new WorktreeIsolationError(worktreePath, canonicalRepo);
    }
  }

  /** The registered Project repository, proven by Git's own toplevel answer. */
  private async assertRepositoryIdentity(
    repoPath: string,
    gitOpts: GitOptions = {},
  ): Promise<string> {
    const toplevel = canonicalPath(await gitTopLevel(repoPath, gitOpts));
    const expected = canonicalPath(repoPath);
    if (toplevel !== expected) {
      throw new WorktreeIsolationError(repoPath, toplevel);
    }
    return toplevel;
  }

  /**
   * Removes one managed checkout and ITS OWN Git registration. Repo-wide
   * `git worktree prune` is never used: it would unregister every worktree the
   * developer happens to have offline, not just Kuro's checkout.
   */
  private async removeCheckoutPath(
    repoRoot: string,
    worktreePath: string,
  ): Promise<void> {
    // Prove the root STILL belongs to this runtime store and the target is
    // physically inside it before touching Git or deleting files.
    await this.assertManagedRoot();
    this.assertManagedContainment(worktreePath);
    try {
      // `worktree remove --force` removes ONLY this checkout and its specific
      // registration.
      await git(repoRoot, ["worktree", "remove", "--force", worktreePath]);
    } catch {
      // The checkout directory was already missing or corrupted. Unregister
      // exactly this checkout by deleting the registration whose `gitdir`
      // points back at it; no other registration is ever touched.
      await removeWorktreeRegistration(worktreePath).catch(() => {
        // An unreadable pointer leaves nothing provably Kuro's to remove.
      });
    }
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {
      // Best effort; the branch is what carries the delivery.
    });
  }

  private async deleteBranchIfPresent(
    repoPath: string,
    branch: string,
  ): Promise<boolean> {
    const deletion = await gitProbe(repoPath, [
      "-c",
      `core.hooksPath=${devNull}`,
      "branch",
      "-D",
      branch,
    ]).catch(() => null);
    // A successful deletion needs no existence guesswork.
    if (deletion !== null && deletion.code === 0) return true;
    // Honest result: only a clean absence probe is success. A still-present
    // ref, permission error, or repository failure is false.
    return branchIsAbsent(repoPath, branch);
  }

  /**
   * Deletes exactly `expectedHeadCommit`, atomically. If the ref moved (or was
   * already deleted) the compare-and-delete fails; a moved branch is re-checked
   * and preserved, never force-deleted.
   */
  private async deleteBranchPinned(
    repoPath: string,
    branch: string,
    expectedHeadCommit: string,
  ): Promise<boolean> {
    try {
      await git(repoPath, [
        "-c",
        `core.hooksPath=${devNull}`,
        "update-ref",
        "-d",
        `refs/heads/${branch}`,
        expectedHeadCommit,
      ]);
      return true;
    } catch (error) {
      const absent = await branchIsAbsent(repoPath, branch);
      // Already deleted: the desired end state holds. A moved branch is kept,
      // and the caller reports branchDeleted: false.
      if (absent) return true;
      void error;
      return false;
    }
  }

  /**
   * The working-tree entries the Agent itself produced: everything dirty now,
   * minus setup artifacts whose bytes are still exactly what the hook wrote.
   */
  private async workerOwnedPaths(
    provision: WorktreeProvision,
    gitOpts: GitOptions = {},
  ): Promise<string[]> {
    const current = await this.snapshotWorkingTree(
      provision.worktreePath,
      gitOpts,
    );
    const baseline = new Map(
      provision.setupArtifacts.map((artifact) => [
        artifact.path,
        artifact.fingerprint,
      ]),
    );
    return current
      .filter((artifact) => baseline.get(artifact.path) !== artifact.fingerprint)
      .map((artifact) => artifact.path);
  }

  /**
   * Every dirty entry, with a fingerprint of its current bytes. `-uall` lists
   * each file inside an untracked directory individually, so adding one worker
   * file under a setup-created directory never makes the whole directory look
   * changed (and never stages untouched setup siblings).
   */
  private async snapshotWorkingTree(
    worktreePath: string,
    gitOpts: GitOptions = {},
  ): Promise<WorktreeArtifact[]> {
    const status = await git(
      worktreePath,
      ["status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none"],
      { ...gitOpts, trim: false },
    );
    const artifacts = new Map<string, WorktreeArtifact>();
    for (const entry of parseGitPorcelainZ(status)) {
      const tracked = !entry.status.startsWith("??");
      // A rename/copy has two paths: the destination carries the content and
      // the source records the deletion, so both belong in the fingerprint.
      const paths =
        entry.originalPath === null
          ? [entry.path]
          : [entry.path, entry.originalPath];
      for (const entryPath of paths) {
        if (artifacts.has(entryPath)) continue;
        artifacts.set(entryPath, {
          path: entryPath,
          fingerprint: await fingerprintPath(worktreePath, entryPath),
          tracked,
        });
      }
    }
    return [...artifacts.values()];
  }

  /**
   * Runs the Project's setup hook inside the fresh checkout in its own process
   * group, with the sanitized Git environment Kuro uses everywhere else: a hook
   * that shells out to Git can never be redirected into another repository, and
   * a descendant it spawns can never outlive the timeout. Output is captured as
   * structured failure evidence instead of leaking to the Daemon's console.
   */
  private async runSetupHook(
    worktreePath: string,
    hook: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) throw new WorktreeSetupError(worktreePath, hook, "");
    const env: NodeJS.ProcessEnv = {
      ...gitEnvironment(this.env),
      KURO_WORKTREE_PATH: worktreePath,
    };

    await new Promise<void>((resolve, reject) => {
      const child = spawn("sh", ["-c", hook], {
        cwd: worktreePath,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        // The hook owns its own process group, so a descendant that keeps a
        // pipe open can be terminated together with the shell that spawned it.
        detached: true,
      });
      let output = "";
      const capture = (chunk: Buffer | string): void => {
        output = `${output}${chunk.toString()}`.slice(-8000);
      };
      child.stdout?.on("data", capture);
      child.stderr?.on("data", capture);

      let settled = false;
      const group = createProcessGroupController(child, {
        detached: true,
        escalationMs: this.setupKillEscalationMs,
      });
      const kill = (): void => group.terminate();
      const timer = setTimeout(kill, this.setupTimeoutMs);
      timer.unref?.();
      const onAbort = (): void => kill();
      signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (error: Error | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        void (async () => {
          // Reap every process in the detached group unconditionally — whether
          // the hook timed out, aborted, or exited leaving descendants alive.
          let reapError: unknown = null;
          try {
            await group.reap();
          } catch (caught) {
            reapError = caught;
          } finally {
            child.stdout?.destroy();
            child.stderr?.destroy();
          }
          if (error && reapError) {
            const detail =
              reapError instanceof Error ? reapError.message : String(reapError);
            reject(
              new WorktreeSetupError(
                worktreePath,
                hook,
                `${output}${output ? "\n" : ""}${detail}`,
              ),
            );
          } else if (error) {
            reject(error);
          } else if (reapError) {
            reject(reapError);
          } else {
            resolve();
          }
        })();
      };

      child.once("error", (error) => {
        finish(
          new WorktreeSetupError(worktreePath, hook, `${output}${error.message}`),
        );
      });
      // `exit` decides the outcome: a descendant holding an inherited pipe keeps
      // `close` pending forever, and the hook itself is already done.
      child.once("exit", (code, exitSignal) => {
        if (signal?.aborted) {
          finish(new WorktreeSetupError(worktreePath, hook, output));
          return;
        }
        if (code !== 0 || exitSignal !== null) {
          finish(new WorktreeSetupError(worktreePath, hook, output));
          return;
        }
        finish(null);
      });
    });
  }
}

/**
 * A stable fingerprint of one working-tree entry. Content is hashed rather than
 * compared by path alone, so an Agent that rewrites a setup artifact is still
 * credited with that change instead of having it silently excluded.
 */
async function fingerprintPath(
  root: string,
  relativePath: string,
): Promise<string> {
  const target = path.resolve(root, relativePath);
  let info;
  try {
    info = await lstat(target);
  } catch {
    return "missing";
  }
  if (info.isSymbolicLink()) {
    return `symlink:${await readlink(target)}`;
  }
  if (info.isDirectory()) {
    return `directory:${await fingerprintDirectory(target)}`;
  }
  const content = await readFile(target);
  return `file:${createHash("sha256").update(content).digest("hex")}`;
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function fingerprintDirectory(directory: string): Promise<string> {
  const hash = createHash("sha256");
  const entries = (await readdir(directory, { withFileTypes: true }))
    .map((entry) => entry.name)
    .sort();
  for (const name of entries) {
    const child = path.join(directory, name);
    const info = await lstat(child);
    hash.update(name);
    if (info.isSymbolicLink()) {
      hash.update(`symlink:${await readlink(child)}`);
    } else if (info.isDirectory()) {
      hash.update(`directory:${await fingerprintDirectory(child)}`);
    } else {
      hash.update(`file:${createHash("sha256").update(await readFile(child)).digest("hex")}`);
    }
  }
  return hash.digest("hex");
}

/** File contents as UTF-8, or `null` when it cannot be read. */
async function readFileOrNull(target: string): Promise<string | null> {
  try {
    return await readFile(target, "utf8");
  } catch {
    return null;
  }
}

/**
 * Unregisters exactly ONE checkout, without any repo-wide Git command.
 *
 * A checkout's `.git` FILE names its per-worktree admin directory
 * (`<commonGitDir>/worktrees/<name>`). That directory holds a `gitdir` file
 * pointing back at `<checkout>/.git`; the back-pointer is what proves the
 * registration belongs to this checkout, and only then is the admin directory
 * removed. A repository initialized with `--separate-git-dir` works identically
 * because `<commonGitDir>` is never guessed.
 *
 * Repo-wide `git worktree prune` is deliberately never run: with
 * `gc.worktreePruneExpire=now` (a legitimate developer setting) it would
 * unregister the developer's own temporarily offline worktrees.
 */
async function removeWorktreeRegistration(
  worktreePath: string,
): Promise<void> {
  const gitFile = path.join(worktreePath, ".git");
  const gitDirectory = await worktreeGitDirectory(gitFile);
  if (gitDirectory === null) return;
  // Only a per-worktree admin directory is Kuro's to remove. A submodule
  // checkout (`gitdir: ../.git/modules/<name>`) and any other shape are left
  // alone.
  if (path.basename(path.dirname(gitDirectory)) !== "worktrees") return;
  const backPointer = await readFileOrNull(path.join(gitDirectory, "gitdir"));
  if (backPointer === null) return;
  const registeredCheckout = path.resolve(gitDirectory, backPointer.trim());
  if (canonicalPath(registeredCheckout) !== canonicalPath(gitFile)) return;
  await rm(gitDirectory, { recursive: true, force: true });
}

/** Resolves a checkout `.git` file's `gitdir:` pointer, or `null`. */
async function worktreeGitDirectory(gitFile: string): Promise<string | null> {
  const content = await readFileOrNull(gitFile);
  if (content === null) return null;
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
  if (!match?.[1]) return null;
  return path.resolve(path.dirname(gitFile), match[1]);
}

/**
 * True when the path has any filesystem entry. Only a genuinely absent path
 * (ENOENT/ENOTDIR) is false; a permission or I/O failure returns true so the
 * caller never falsely reports a worktree as removed.
 */
export async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return !(code === "ENOENT" || code === "ENOTDIR");
  }
}

/**
 * Resolves the common Git directory (`.git` for a normal repository, the common
 * dir for a linked worktree). Returns null when Git cannot answer.
 */
async function gitCommonDirectory(repoPath: string): Promise<string | null> {
  const common = await git(repoPath, [
    "rev-parse",
    "--git-common-dir",
  ]).catch(() => null);
  if (common === null || common.trim() === "") return null;
  return canonicalPath(
    path.isAbsolute(common) ? common : path.join(repoPath, common),
  );
}

/**
 * Walks every segment of `refs/heads/<branch>`. Only a clean ENOENT means the
 * ref path is absent; an unreadable parent directory (EACCES/EPERM) or any
 * other I/O error fails closed. A loose ref file found while `for-each-ref`
 * reported nothing is also treated as an inconsistent, non-absent state.
 */
async function refPathIsAbsent(
  commonDir: string,
  branch: string,
): Promise<boolean> {
  let current = commonDir;
  const segments = ["refs", "heads", ...branch.split("/")];
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const isLast = index === segments.length - 1;
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return true;
      return false;
    }
    if (isLast) {
      // The probe said the ref is absent, but a loose entry exists here.
      return false;
    }
    if (!info.isDirectory()) return false;
    try {
      await access(current, fsConstants.R_OK | fsConstants.X_OK);
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * True only when `for-each-ref` answers cleanly with NO ref AND the ref path's
 * parent directories plus packed-refs are all readable. `show-ref --quiet` exits
 * 1 for both a missing ref and an unreadable/corrupt one, so it cannot
 * distinguish absence from a permission failure.
 */
async function branchIsAbsent(
  repoPath: string,
  branch: string,
): Promise<boolean> {
  const result = await gitProbe(repoPath, [
    "for-each-ref",
    "--format=%(objectname)",
    `refs/heads/${branch}`,
  ]).catch(() => null);
  if (result === null) return false;
  if (
    result.code !== 0 ||
    result.stderr.trim() !== "" ||
    result.stdout.trim() !== ""
  ) {
    return false;
  }
  const commonDir = await gitCommonDirectory(repoPath);
  if (commonDir === null) return false;
  if (!(await refPathIsAbsent(commonDir, branch))) return false;
  const packedRefs = path.join(commonDir, "packed-refs");
  if (await pathExists(packedRefs)) {
    try {
      await access(packedRefs, fsConstants.R_OK);
    } catch {
      return false;
    }
  }
  return true;
}
