import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFile, lstat, mkdir, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { DomainError } from "@kuro/core";
import type { DeliveryStrategy } from "@kuro/core";
import {
  git,
  gitCommitStaged,
  gitHead,
  writeIdentityArgs,
} from "../kernel/git/index.ts";
import { canonicalPath } from "../kernel/paths.ts";

const execFileAsync = promisify(execFile);
/** A repository's own checkout hook must never run inside a Kuro worktree. */
const SUPPRESS_HOOKS = "core.hooksPath=/dev/null";
const SETUP_HOOK_TIMEOUT_MS = 120_000;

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
 * The worktree strategy: 1 Thread = 1 isolated checkout, never the user's tree.
 *
 * Every mutation runs through the kernel's hermetic Git wrapper, so no inherited
 * `GIT_*` locator, user config, or repository hook can change what a checkout
 * means.
 */
export class WorktreeManager {
  readonly root: string;

  constructor(input: { root: string }) {
    this.root = path.resolve(input.root);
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
    await this.linkSharedDirectories(
      input.projectPath,
      worktreePath,
      input.sharedDirectories ?? [],
    );
    if (input.setupHook !== undefined && input.setupHook.trim().length > 0) {
      await execFileAsync("sh", ["-c", input.setupHook], {
        cwd: worktreePath,
        timeout: SETUP_HOOK_TIMEOUT_MS,
        killSignal: "SIGKILL",
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: worktreePath },
      });
    }
    return { worktreePath, branch, baseCommit };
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
    await this.linkSharedDirectories(
      input.projectPath,
      worktreePath,
      input.sharedDirectories ?? [],
    );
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
      const status = await git(input.projectPath, ["status", "--porcelain", "-z"], {
        trim: false,
      }).catch(() => "");
      if (status.length > 0) throw new PrimaryCheckoutDirtyError(input.projectPath);
      const identity = await writeIdentityArgs(input.projectPath);
      await git(input.projectPath, [
        ...identity, "-c", SUPPRESS_HOOKS, "merge", "--no-ff",
        "-m", `feat(kuro): accept ${input.branch}`, input.branch,
      ]);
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
   * Thread checkout and recorded in the checkout's OWN `info/exclude`, so the
   * business repository gains no tracked file and no staged change.
   */
  private async linkSharedDirectories(
    projectPath: string,
    worktreePath: string,
    sharedDirectories: readonly string[],
  ): Promise<void> {
    if (sharedDirectories.length === 0) return;
    const excluded: string[] = [];
    for (const name of sharedDirectories) {
      const relative = name.trim().replace(/^\.\/+/, "").replace(/\/+$/, "");
      if (relative.length === 0 || relative.startsWith("/") || relative.includes("..")) continue;
      const source = path.join(projectPath, relative);
      const destination = path.join(worktreePath, relative);
      if ((await lstat(source).catch(() => null)) === null) continue;
      if ((await lstat(destination).catch(() => null)) !== null) continue;
      await mkdir(path.dirname(destination), { recursive: true });
      await symlink(source, destination, process.platform === "win32" ? "junction" : "dir");
      excluded.push(`/${relative}`);
    }
    if (excluded.length === 0) return;
    const commonDir = await git(worktreePath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const excludeFile = path.join(commonDir, "info", "exclude");
    await mkdir(path.dirname(excludeFile), { recursive: true });
    await appendFile(
      excludeFile,
      `\n# Kuro shared directories (never tracked)\n${excluded.join("\n")}\n`,
      "utf8",
    );
  }
}
