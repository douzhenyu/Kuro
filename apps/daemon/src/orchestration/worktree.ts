import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFile, lstat, mkdir, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { git, gitCommitStaged, gitHead, writeIdentityArgs } from "../git.ts";
import { canonicalPath } from "../paths.ts";

const execFileAsync = promisify(execFile);
/** A repository's own checkout hook must never run inside a Kuro worktree. */
const SUPPRESS_HOOKS = "core.hooksPath=/dev/null";
const SETUP_HOOK_TIMEOUT_MS = 120_000;

/** The primary checkout has uncommitted work: a merge would destroy it. */
export class PrimaryCheckoutDirtyError extends Error {
  constructor(projectPath: string) {
    super(
      `The primary checkout ${projectPath} has uncommitted changes; commit or stash them before accepting a merge`,
    );
    this.name = "PrimaryCheckoutDirtyError";
  }
}
export interface MissionWorktreeV2 {
  worktreePath: string;
  branch: string;
  baseCommit: string;
}

export interface ProvisionMissionWorktreeInput {
  missionId: string;
  projectPath: string;
  sharedDirectories?: readonly string[];
  setupHook?: string;
}

export interface ProvisionSubWorktreeInput {
  missionId: string;
  taskId: string;
  baseCommit: string;
  projectPath: string;
  sharedDirectories?: readonly string[];
}

export interface MergeSubWorktreeResult {
  merged: boolean;
  conflictFiles: string[];
}

export interface DiffFromBaseV2 {
  changedFiles: string[];
  patch: string;
  hasCommits: boolean;
}

export type AcceptStrategyV2 = "merge" | "keep_branch" | "pr_handoff";

export interface AcceptMissionV2Result {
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

/** A branch component must be a valid, shell-safe Git ref segment. */
function refComponent(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 60) || "mission"
  );
}

/** The thin v2 worktree strategy: 1 Mission = 1 Worktree, never the user's tree. */
export class WorktreeManagerV2 {
  readonly root: string;

  constructor(input: { root: string }) {
    this.root = path.resolve(input.root);
  }

  missionBranch(missionId: string): string {
    return `kuro/${refComponent(missionId)}`;
  }

  missionPath(missionId: string): string {
    return path.join(this.root, refComponent(missionId));
  }

  async provisionMissionWorktree(
    input: ProvisionMissionWorktreeInput,
  ): Promise<MissionWorktreeV2> {
    const baseCommit = await gitHead(input.projectPath);
    if (baseCommit === null) {
      throw new Error(`Project repository has no HEAD commit: ${input.projectPath}`);
    }
    const worktreePath = this.missionPath(input.missionId);
    const branch = this.missionBranch(input.missionId);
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
  ): Promise<MissionWorktreeV2> {
    const worktreePath = path.join(
      this.root,
      `${refComponent(input.missionId)}-${refComponent(input.taskId)}`,
    );
    // A sub-ref can never nest under `kuro/<missionId>`: Git forbids both a ref
    // and a directory of refs with the same name.
    const branch = `kuro/sub/${refComponent(input.missionId)}/${refComponent(input.taskId)}`;
    await this.addWorktree(input.projectPath, worktreePath, branch, input.baseCommit);
    await this.linkSharedDirectories(
      input.projectPath,
      worktreePath,
      input.sharedDirectories ?? [],
    );
    return { worktreePath, branch, baseCommit: input.baseCommit };
  }

  /**
   * Merges one parallel sub-checkout back into the Mission branch. A conflict is
   * never left half-merged: it is aborted, reported, and the sub-checkout is
   * reclaimed so the Leader can re-plan instead of inheriting a dirty tree.
   */
  async mergeSubWorktree(input: {
    missionWorktreePath: string;
    subBranch: string;
    subWorktreePath: string;
  }): Promise<MergeSubWorktreeResult> {
    try {
      const identity = await writeIdentityArgs(input.missionWorktreePath);
      await git(input.missionWorktreePath, [
        ...identity, "-c", SUPPRESS_HOOKS, "merge", "--no-ff",
        "-m", `chore(kuro): merge ${input.subBranch}`, input.subBranch,
      ]);
      return { merged: true, conflictFiles: [] };
    } catch {
      const conflicted = await git(
        input.missionWorktreePath,
        ["diff", "--name-only", "--diff-filter=U"],
        { allowedExitCodes: [1] },
      ).catch(() => "");
      await git(input.missionWorktreePath, ["merge", "--abort"], {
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

  async diffFromBase(worktreePath: string, baseCommit: string): Promise<DiffFromBaseV2> {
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

  async acceptMission(input: {
    missionWorktreePath: string;
    projectPath: string;
    branch: string;
    strategy: AcceptStrategyV2;
  }): Promise<AcceptMissionV2Result> {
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
      await this.releaseWorktree(input.missionWorktreePath);
      await this.deleteBranch(input.projectPath, input.branch);
      return { headBranch: baseBranch, baseBranch };
    }
    // `keep_branch` and `pr_handoff` both hand the branch to the human; only the
    // throwaway checkout is reclaimed.
    await this.releaseWorktree(input.missionWorktreePath);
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
   * Mission checkout and recorded in the checkout's OWN `info/exclude`, so the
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
