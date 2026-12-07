import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, lstat, mkdir, readFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { DomainError } from "@kuro/core";
import type { DeliveryStrategy } from "@kuro/core";
import {
  DISABLED_HOOKS_PATH,
  git,
  gitCommitStaged,
  gitHead,
  gitProbe,
  safeReadConfigArgs,
  writeIdentityArgs,
} from "../kernel/git/index.ts";
import { canonicalPath, isPathInside } from "../kernel/paths.ts";
import { createProcessGroupController } from "../kernel/processGroup.ts";

/** A repository's own checkout hook must never run inside a Kuro worktree. */
const SUPPRESS_HOOKS = DISABLED_HOOKS_PATH;
const DEFAULT_SETUP_HOOK_TIMEOUT_MS = 120_000;
const SETUP_HOOK_ESCALATION_MS = 2_000;

/** The primary checkout has uncommitted work: a merge would destroy it. */
export class PrimaryCheckoutDirtyError extends DomainError {
  constructor(projectPath: string) {
    super(
      409,
      "primary_checkout_dirty",
      `The primary checkout ${projectPath} has uncommitted changes; commit or stash them before accepting a merge`,
    );
  }
}

/** A shared directory would be linked THROUGH a symlink outside the checkout. */
export class UnsafeSharedDirectoryError extends DomainError {
  readonly relativePath: string;

  constructor(relativePath: string, reason: string) {
    super(
      400,
      "invalid_shared_directory",
      `Shared directory ${JSON.stringify(relativePath)} is not safe to link: ${reason}`,
    );
    this.relativePath = relativePath;
  }
}

/** One Thread's checkout: a branch derived from the Project's current HEAD. */
export interface ThreadWorktree {
  worktreePath: string;
  branch: string;
  baseCommit: string;
}

export interface ProvisionThreadWorktreeInput {
  threadId: string;
  projectPath: string;
  /**
   * The local branch the new checkout starts from instead of the Project's
   * current `HEAD`. Everything the Thread builds on is resolved to that branch's
   * commit, so the user's checkout is never required to be on it.
   */
  baseBranch?: string;
  /** Relative directories symlinked in instead of copied (Orca-style). */
  sharedDirectories?: readonly string[];
  /** A one-shot shell command run inside the new checkout, or omitted. */
  setupHook?: string;
}

export interface ProvisionSubWorktreeInput {
  threadId: string;
  subtaskId: string;
  baseCommit: string;
  projectPath: string;
  sharedDirectories?: readonly string[];
}

export interface MergeSubWorktreeResult {
  merged: boolean;
  conflictFiles: string[];
}

export interface DiffFromBase {
  changedFiles: string[];
  patch: string;
  hasCommits: boolean;
}

export interface AcceptWorktreeResult {
  headBranch: string;
  baseBranch: string;
}

/**
 * The default Daemon-owned worktree root for one runtime store. Both the store
 * basename and a hash of its canonical path feed the name, so two stores in one
 * state directory can never derive — and sweep — the same root.
 */
export function defaultWorktreesRoot(stateDbPath: string): string {
  const canonicalDb = canonicalPath(stateDbPath);
  const storeName =
    path
      .basename(canonicalDb)
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[.-]+|[.-]+$/g, "")
      .slice(0, 60) || "store";
  const digest = createHash("sha256").update(canonicalDb).digest("hex").slice(0, 12);
  return path.join(path.dirname(canonicalDb), "worktrees", `worktrees-${storeName}-${digest}`);
}

/** A branch a caller named is not a usable Git ref. */
export class InvalidBranchError extends DomainError {
  constructor(branch: string, reason: string) {
    super(
      400,
      "invalid_branch",
      `Not a usable Git branch ${JSON.stringify(branch)}: ${reason}`,
    );
  }
}

/**
 * Validates a caller-named branch before Git ever parses it: a leading `-` would
 * be read as an option, and whitespace or a control character cannot appear in a
 * ref name at all.
 */
function assertBranchName(branch: string): string {
  if (branch.trim().length === 0) throw new InvalidBranchError(branch, "it is blank");
  if (branch.startsWith("-")) {
    throw new InvalidBranchError(branch, "it must not start with -");
  }
  // Whitespace and control characters can never appear in a Git ref name.
  if (/[\s\u0000-\u001f\u007f]/.test(branch)) {
    throw new InvalidBranchError(branch, "it contains whitespace or a control character");
  }
  return branch;
}

/** The commit a Thread checkout starts from when the caller picked a branch. */
async function resolveBaseBranchCommit(
  projectPath: string,
  baseBranch: string,
): Promise<string> {
  const branch = assertBranchName(baseBranch);
  try {
    const commit = await git(projectPath, [
      "rev-parse",
      "--verify",
      `${branch}^{commit}`,
    ]);
    if (commit.length === 0) {
      throw new InvalidBranchError(branch, "it has no commit");
    }
    return commit;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new InvalidBranchError(branch, "no such branch in this repository");
  }
}

/** A branch component must be a valid, shell-safe Git ref segment. */
function refComponent(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 60) || "thread"
  );
}

/**
 * A Project-configured shared directory as a clean POSIX relative path, or
 * `null` for anything that cannot name a directory INSIDE an checkout: an
 * absolute/drive path, a NUL byte, `..`, or Git's own state.
 */
function normalizeSharedDirectory(name: string): string | null {
  const trimmed = name.trim().replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (trimmed.length === 0 || trimmed.includes("\0")) return null;
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) return null;
  const segments = trimmed
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) return null;
  if (segments.some((segment) => segment.toLowerCase() === ".git")) return null;
  return segments.join("/");
}

/**
 * Resolves `relative` under `root`, rejecting any EXISTING ancestor that is a
 * symlink (or not a directory). A missing ancestor ends the walk: nothing below a
 * path that does not exist can be a symlink yet, and `mkdir` creates it inside
 * the checkout.
 */
async function resolveWithoutSymlinkedAncestors(
  root: string,
  relative: string,
): Promise<string> {
  const segments = relative.split("/");
  let current = root;
  for (const [index, segment] of segments.entries()) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new UnsafeSharedDirectoryError(relative, "it contains a traversal segment");
    }
    const next = path.join(current, segment);
    if (!isPathInside(next, root)) {
      throw new UnsafeSharedDirectoryError(relative, "it escapes the checkout");
    }
    if (index === segments.length - 1) return next;
    const info = await lstat(next).catch(() => null);
    if (info === null) return next;
    const ancestor = segments.slice(0, index + 1).join("/");
    if (info.isSymbolicLink()) {
      throw new UnsafeSharedDirectoryError(relative, `its ancestor ${ancestor} is a symlink`);
    }
    if (!info.isDirectory()) {
      throw new UnsafeSharedDirectoryError(relative, `its ancestor ${ancestor} is not a directory`);
    }
    current = next;
  }
  return current;
}

/** Whether Git already excludes one checkout-relative path. */
async function isGitIgnored(worktreePath: string, relative: string): Promise<boolean> {
  const probe = await gitProbe(
    worktreePath,
    ["check-ignore", "-q", "--no-index", "--", relative],
  ).catch(() => null);
  return probe !== null && probe.code === 0;
}

/**
 * The worktree strategy: 1 Thread = 1 isolated checkout, never the user's tree.
 *
 * Every mutation runs through the kernel's hermetic Git wrapper, so no inherited
 * `GIT_*` locator, user config, or repository hook can change what a checkout
 * means.
 */
export class WorktreeManager {
  readonly root: string;
  private readonly setupHookTimeoutMs: number;

  constructor(input: { root: string; setupHookTimeoutMs?: number }) {
    this.root = path.resolve(input.root);
    this.setupHookTimeoutMs = Math.max(
      1,
      input.setupHookTimeoutMs ?? DEFAULT_SETUP_HOOK_TIMEOUT_MS,
    );
  }

  threadBranch(threadId: string): string {
    return `kuro/thread-${refComponent(threadId)}`;
  }

  threadPath(threadId: string): string {
    return path.join(this.root, refComponent(threadId));
  }

  async provisionThreadWorktree(
    input: ProvisionThreadWorktreeInput,
  ): Promise<ThreadWorktree> {
    const baseCommit =
      input.baseBranch === undefined
        ? await gitHead(input.projectPath)
        : await resolveBaseBranchCommit(input.projectPath, input.baseBranch);
    if (baseCommit === null) {
      throw new Error(`Project repository has no HEAD commit: ${input.projectPath}`);
    }
    const worktreePath = this.threadPath(input.threadId);
    const branch = this.threadBranch(input.threadId);
    await this.addWorktree(input.projectPath, worktreePath, branch, baseCommit);
    try {
      await this.linkSharedDirectories(
        input.projectPath,
        worktreePath,
        input.sharedDirectories ?? [],
      );
      if (input.setupHook !== undefined && input.setupHook.trim().length > 0) {
        await this.runSetupHook(worktreePath, input.setupHook);
      }
    } catch (error) {
      // A half-provisioned checkout is never left behind: the worktree AND its
      // branch are reclaimed before the real failure reaches the caller.
      await this.releaseWorktree(worktreePath).catch(() => undefined);
      await this.deleteBranch(input.projectPath, branch);
      throw error;
    }
    return { worktreePath, branch, baseCommit };
  }

  /**
   * Runs one Project's setup hook inside a fresh checkout.
   *
   * The hook gets its OWN process group, so a timeout kills the whole group it
   * spawned (a `pnpm install` leaves children behind otherwise) and the group is
   * reaped before the hook is reported as settled.
   */
  private async runSetupHook(worktreePath: string, hook: string): Promise<void> {
    const detached = process.platform !== "win32";
    const child: ChildProcess = spawn("sh", ["-c", hook], {
      cwd: worktreePath,
      detached,
      stdio: ["ignore", "ignore", "pipe"],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: worktreePath },
    });
    const group = createProcessGroupController(child, {
      detached,
      escalationMs: SETUP_HOOK_ESCALATION_MS,
    });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4000);
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      group.terminate();
    }, this.setupHookTimeoutMs);
    timer.unref?.();

    let spawnError: Error | null = null;
    try {
      const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          child.once("error", (error) => {
            spawnError = error;
            resolve({ code: null, signal: null });
          });
          child.once("exit", (code, signal) => resolve({ code, signal }));
        },
      );
      // A descendant that inherited the stderr pipe must not keep the hook
      // "open": the exit event above is the authoritative outcome.
      child.stderr?.destroy();
      await group.reap().catch(() => undefined);
      if (spawnError !== null) throw spawnError;
      if (timedOut) {
        throw new Error(
          `Worktree setup hook timed out after ${this.setupHookTimeoutMs} ms: ${hook}`,
        );
      }
      if (outcome.code !== 0) {
        throw new Error(
          `Worktree setup hook failed (${outcome.code === null ? `signal ${outcome.signal ?? "unknown"}` : `exit ${outcome.code}`})${stderr.trim().length > 0 ? `: ${stderr.trim()}` : ""}`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** `null` means the checkout is already clean: nothing to deliver. */
  async checkpointCommit(worktreePath: string, message: string): Promise<string | null> {
    const status = await git(worktreePath, ["status", "--porcelain", "-z"], { trim: false });
    if (status.length === 0) return null;
    await git(worktreePath, ["-c", SUPPRESS_HOOKS, "add", "--all"]);
    return gitCommitStaged(worktreePath, message);
  }

  async provisionSubWorktree(
    input: ProvisionSubWorktreeInput,
  ): Promise<ThreadWorktree> {
    const worktreePath = path.join(
      this.root,
      `${refComponent(input.threadId)}-${refComponent(input.subtaskId)}`,
    );
    // A sub-ref can never nest under `kuro/thread-<id>`: Git forbids both a ref
    // and a directory of refs with the same name.
    const branch = `kuro/sub/${refComponent(input.threadId)}/${refComponent(input.subtaskId)}`;
    await this.addWorktree(input.projectPath, worktreePath, branch, input.baseCommit);
    try {
      await this.linkSharedDirectories(
        input.projectPath,
        worktreePath,
        input.sharedDirectories ?? [],
      );
    } catch (error) {
      // Same rule as a Thread checkout: a half-provisioned sub-worktree is
      // reclaimed instead of leaking a checkout and a ref.
      await this.releaseWorktree(worktreePath).catch(() => undefined);
      await this.deleteBranch(input.projectPath, branch);
      throw error;
    }
    return { worktreePath, branch, baseCommit: input.baseCommit };
  }

  /**
   * Merges one parallel sub-checkout back into the Thread branch. A conflict is
   * never left half-merged: it is aborted, reported, and the sub-checkout is
   * reclaimed so the Thread can re-plan instead of inheriting a dirty tree.
   */
  async mergeSubWorktree(input: {
    threadWorktreePath: string;
    subBranch: string;
    subWorktreePath: string;
  }): Promise<MergeSubWorktreeResult> {
    const target = input.threadWorktreePath;
    try {
      const identity = await writeIdentityArgs(target);
      await git(target, [
        ...identity, "-c", SUPPRESS_HOOKS, "merge", "--no-ff",
        "-m", `chore(kuro): merge ${input.subBranch}`, input.subBranch,
      ]);
      return { merged: true, conflictFiles: [] };
    } catch {
      const conflicted = await git(
        target,
        ["diff", "--name-only", "--diff-filter=U"],
        { allowedExitCodes: [1] },
      ).catch(() => "");
      await git(target, ["merge", "--abort"], {
        allowedExitCodes: [128],
      }).catch(() => undefined);
      return {
        merged: false,
        conflictFiles: conflicted.split("\n").map((line) => line.trim()).filter(Boolean),
      };
    } finally {
      await this.releaseWorktree(input.subWorktreePath).catch(() => undefined);
    }
  }

  async diffFromBase(worktreePath: string, baseCommit: string): Promise<DiffFromBase> {
    const count = Number.parseInt(
      await git(worktreePath, ["rev-list", "--count", `${baseCommit}..HEAD`], { allowedExitCodes: [128] })
        .catch(() => "0"),
      10,
    );
    const [names, patch] = await Promise.all([
      git(worktreePath, ["diff", "--name-only", baseCommit], { allowedExitCodes: [128] }),
      git(worktreePath, ["diff", baseCommit], { allowedExitCodes: [128] }),
    ]);
    const changedFiles = names.split("\n").map((line) => line.trim()).filter(Boolean);
    return { changedFiles, patch, hasCommits: Number.isFinite(count) && count > 0 };
  }

  async acceptWorktree(input: {
    threadWorktreePath: string;
    projectPath: string;
    branch: string;
    strategy: DeliveryStrategy;
  }): Promise<AcceptWorktreeResult> {
    const baseBranch = await git(input.projectPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (input.strategy === "merge") {
      // Fail CLOSED: a status that cannot be read is not "clean". The same
      // hermetic read config as every other read is applied, and every untracked
      // file counts — an untracked collision would make the merge fail halfway.
      const configArgs = await safeReadConfigArgs(input.projectPath);
      const status = await git(
        input.projectPath,
        [...configArgs, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
        { trim: false },
      );
      if (status.length > 0) throw new PrimaryCheckoutDirtyError(input.projectPath);
      const identity = await writeIdentityArgs(input.projectPath);
      try {
        await git(input.projectPath, [
          ...identity, "-c", SUPPRESS_HOOKS, "merge", "--no-ff",
          "-m", `feat(kuro): accept ${input.branch}`, input.branch,
        ]);
      } catch (error) {
        // A conflicted merge into the USER's checkout is never left half-merged:
        // abort it with hooks disabled so the tree is exactly as they left it.
        await git(input.projectPath, ["-c", DISABLED_HOOKS_PATH, "merge", "--abort"], {
          allowedExitCodes: [1, 128, 129],
        }).catch(() => undefined);
        throw error;
      }
      await this.releaseWorktree(input.threadWorktreePath);
      await this.deleteBranch(input.projectPath, input.branch);
      return { headBranch: baseBranch, baseBranch };
    }
    // `keep_branch` and `pr_handoff` both hand the branch to the human; only the
    // throwaway checkout is reclaimed.
    await this.releaseWorktree(input.threadWorktreePath);
    return { headBranch: input.branch, baseBranch };
  }

  async releaseWorktree(worktreePath: string): Promise<void> {
    try {
      await git(worktreePath, ["worktree", "remove", "--force", worktreePath]);
    } catch {
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async addWorktree(
    projectPath: string,
    worktreePath: string,
    branch: string,
    startPoint: string,
  ): Promise<void> {
    await mkdir(path.dirname(worktreePath), { recursive: true });
    await this.deleteBranch(projectPath, branch);
    await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    try {
      await git(projectPath, [
        "-c",
        SUPPRESS_HOOKS,
        "worktree",
        "add",
        "--force",
        "-b",
        branch,
        worktreePath,
        startPoint,
      ]);
    } catch (error) {
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await this.deleteBranch(projectPath, branch);
      throw error;
    }
  }

  private async deleteBranch(projectPath: string, branch: string): Promise<void> {
    await git(projectPath, ["branch", "-D", branch], { allowedExitCodes: [1, 128] }).catch(
      () => undefined,
    );
  }

  /**
   * Orca-style acceleration: a shared dependency directory is linked into the
   * Thread checkout and recorded in the checkout's exclude list, so the business
   * repository gains no tracked file and no staged change.
   *
   * Two hard rules protect the filesystem:
   *
   * - every path component is checked with `lstat` first. A symlink in the middle
   *   of `a/b` would make `mkdir`/`symlink` write THROUGH it, so such a path is
   *   refused instead of linked.
   * - a destination Git already ignores (the common case, `node_modules`) is not
   *   added to an exclude list at all. Git only reads ONE `info/exclude` per
   *   repository — the common one, shared by every worktree — so writing to it
   *   for a path that is already ignored would pollute the user's repository for
   *   no benefit.
   */
  private async linkSharedDirectories(
    projectPath: string,
    worktreePath: string,
    sharedDirectories: readonly string[],
  ): Promise<void> {
    if (sharedDirectories.length === 0) return;
    const projectRoot = canonicalPath(projectPath);
    const worktreeRoot = canonicalPath(worktreePath);
    const excluded: string[] = [];
    for (const name of sharedDirectories) {
      const relative = normalizeSharedDirectory(name);
      if (relative === null) continue;
      const source = await resolveWithoutSymlinkedAncestors(projectRoot, relative);
      const destination = await resolveWithoutSymlinkedAncestors(worktreeRoot, relative);
      if ((await lstat(source).catch(() => null)) === null) continue;
      if ((await lstat(destination).catch(() => null)) !== null) continue;
      await mkdir(path.dirname(destination), { recursive: true });
      await symlink(source, destination, process.platform === "win32" ? "junction" : "dir");
      if (await isGitIgnored(worktreePath, relative)) continue;
      excluded.push(`/${relative}`);
    }
    if (excluded.length === 0) return;
    const excludeFile = await this.excludeFilePath(worktreePath);
    const existing = await readFile(excludeFile, "utf8").catch(() => "");
    const existingEntries = new Set(
      existing.split("\n").map((line) => line.trim()),
    );
    const missing = excluded.filter((entry) => !existingEntries.has(entry));
    if (missing.length === 0) return;
    await mkdir(path.dirname(excludeFile), { recursive: true });
    await appendFile(
      excludeFile,
      `\n# Kuro shared directories for ${path.basename(worktreePath)} (never tracked)\n${missing.join("\n")}\n`,
      "utf8",
    );
  }

  /**
   * The exclude file Git really reads for this checkout.
   *
   * `git rev-parse --git-path info/exclude` answers the COMMON
   * `.git/info/exclude` for a linked worktree: the same file the primary checkout
   * uses. That is documented here rather than pretended away — the writer above
   * de-duplicates per worktree and skips already-ignored paths so the shared list
   * only ever gains the entries a repository genuinely needs.
   */
  private async excludeFilePath(worktreePath: string): Promise<string> {
    const resolved = await git(worktreePath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "info/exclude",
    ]);
    return path.resolve(worktreePath, resolved);
  }
}
