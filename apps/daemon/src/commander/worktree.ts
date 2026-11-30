import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { ChangeSetRecord } from "@kuro/core";
import { git, gitCommit, gitEnvironment, gitHead } from "../git.ts";
import { canonicalPath, isPathInside } from "../paths.ts";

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

/** An isolated checkout the Daemon prepared for one writable Worker Run. */
export interface WorktreeProvision {
  worktreePath: string;
  branch: string;
  baseCommit: string;
}

export interface WorktreeCommit {
  headCommit: string;
  changedFiles: string[];
  diffStat: ChangeSetRecord["diffStat"];
  patch: string;
}

export interface WorktreeManagerOptions {
  /** Daemon-owned root; never inside a Project repository. */
  root: string;
  setupTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_SETUP_TIMEOUT_MS = 120_000;
const SETUP_KILL_ESCALATION_MS = 2_000;
/** A branch component must be a valid, shell-safe Git ref segment. */
function refComponent(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 60) || "agent"
  );
}

/**
 * Owns Git worktrees for writable Worker Runs (ADR-0007). Every checkout lives
 * under one Daemon-owned root keyed by Mission, so concurrent Missions in the
 * same Project can never share a branch, a tree, or an index. The target
 * repository's own working tree is only ever read.
 */
export class WorktreeManager {
  readonly root: string;
  private readonly setupTimeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: WorktreeManagerOptions) {
    this.root = path.resolve(options.root);
    this.setupTimeoutMs = options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
    this.env = options.env ?? process.env;
  }

  /** The Mission-scoped worktree tree, so parallel Missions never overlap. */
  missionRoot(missionId: string): string {
    return path.join(this.root, refComponent(missionId));
  }

  /**
   * Creates `kuro/<mission>/<agent>-<attempt>` from the Project's current HEAD
   * and runs the Project's setup hook inside the fresh checkout.
   */
  async provision(input: {
    repoPath: string;
    missionId: string;
    workerRunId: string;
    agentId: string;
    attempt: number;
    setupHook?: string;
    signal?: AbortSignal;
  }): Promise<WorktreeProvision> {
    const worktreePath = path.join(
      this.missionRoot(input.missionId),
      `${refComponent(input.agentId)}-${input.attempt}`,
    );
    this.assertIsolated(worktreePath, input.repoPath);

    const baseCommit = (await gitHead(input.repoPath)) ?? null;
    if (baseCommit === null) {
      throw new Error(
        `Project repository has no HEAD commit to branch a worktree from: ${input.repoPath}`,
      );
    }
    const branch = `kuro/${refComponent(input.missionId)}/${refComponent(
      input.agentId,
    )}-${input.attempt}`;

    await mkdir(path.dirname(worktreePath), { recursive: true });
    // A reused attempt number (restored runtime store) must never inherit a
    // half-cleaned checkout from an interrupted boot.
    await rm(worktreePath, { recursive: true, force: true });
    await git(input.repoPath, ["worktree", "prune"]);
    await this.deleteBranchIfPresent(input.repoPath, branch);

    await git(input.repoPath, [
      "worktree",
      "add",
      "--force",
      "-b",
      branch,
      worktreePath,
      baseCommit,
    ]);

    if (input.setupHook) {
      try {
        await this.runSetupHook(worktreePath, input.setupHook, input.signal);
      } catch (error) {
        // A hook that fails must not leave a half-prepared checkout or branch:
        // the attempt never reaches the Agent, so nothing here is a delivery.
        await this.discard({ repoPath: input.repoPath, worktreePath, branch });
        throw error;
      }
    }

    return { worktreePath, branch, baseCommit };
  }

  /**
   * Commits everything the Agent wrote on its dedicated branch. Returns `null`
   * when the Run produced no change, so a no-op attempt never fabricates an
   * empty ChangeSet.
   */
  async commit(
    provision: WorktreeProvision,
    message: string,
  ): Promise<WorktreeCommit | null> {
    if (!(await this.hasChanges(provision.worktreePath))) return null;
    await git(provision.worktreePath, ["add", "--all"]);
    const headCommit = await gitCommit(provision.worktreePath, message);
    const base = provision.baseCommit;

    const listed = await git(
      provision.worktreePath,
      ["diff", "--name-only", "-z", base, headCommit],
      { trim: false },
    );
    const changedFiles = listed.split("\0").filter((entry) => entry !== "");

    const numstat = await git(
      provision.worktreePath,
      ["diff", "--numstat", base, headCommit],
      { trim: false },
    );
    let insertions = 0;
    let deletions = 0;
    for (const line of numstat.split("\n")) {
      const [added, removed] = line.split("\t");
      if (added === undefined || removed === undefined) continue;
      insertions += Number.parseInt(added, 10) || 0;
      deletions += Number.parseInt(removed, 10) || 0;
    }

    const patch = await git(
      provision.worktreePath,
      ["diff", base, headCommit],
      { trim: false },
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
   * Removes the disposable checkout but keeps the branch, so a committed
   * ChangeSet stays verifiable in the target repository's object store.
   */
  async release(input: {
    repoPath: string;
    worktreePath: string;
  }): Promise<void> {
    await git(input.repoPath, [
      "worktree",
      "remove",
      "--force",
      input.worktreePath,
    ]).catch(() => {
      // Already released by an interrupted cleanup: nothing left to remove.
    });
    await rm(input.worktreePath, { recursive: true, force: true }).catch(() => {
      // Best effort; the branch is what carries the delivery.
    });
    await git(input.repoPath, ["worktree", "prune"]).catch(() => {
      // Pruning is housekeeping only.
    });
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
    await git(input.repoPath, [
      "worktree",
      "remove",
      "--force",
      input.worktreePath,
    ]).catch(() => {
      // A checkout already removed (or never registered) needs no cleanup.
    });
    await rm(input.worktreePath, { recursive: true, force: true }).catch(() => {
      // Best effort: the branch cleanup below still prevents stale reuse.
    });
    await this.deleteBranchIfPresent(input.repoPath, input.branch);
    await git(input.repoPath, ["worktree", "prune"]).catch(() => {
      // Pruning is housekeeping; the run's terminal state is authoritative.
    });
  }

  /**
   * Boot-time housekeeping (ADR-0009): a Daemon killed mid-run leaves checkout
   * directories and Git worktree registrations behind. Only the Daemon-owned
   * root is cleared; Project branches are preserved so recorded ChangeSets stay
   * inspectable.
   */
  async sweep(projectPaths: readonly string[]): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
    for (const repoPath of projectPaths) {
      await git(repoPath, ["worktree", "prune"]).catch(() => {
        // A Project that is not a repository any more is skipped.
      });
    }
  }

  private assertIsolated(worktreePath: string, repoPath: string): void {
    const canonicalWorktree = canonicalPath(worktreePath);
    const canonicalRepo = canonicalPath(repoPath);
    if (
      canonicalWorktree === canonicalRepo ||
      isPathInside(canonicalWorktree, canonicalRepo) ||
      isPathInside(canonicalRepo, this.root)
    ) {
      throw new WorktreeIsolationError(worktreePath, repoPath);
    }
  }

  private async hasChanges(worktreePath: string): Promise<boolean> {
    const status = await git(worktreePath, ["status", "--porcelain"], {
      trim: false,
    });
    return status.trim() !== "";
  }

  private async deleteBranchIfPresent(
    repoPath: string,
    branch: string,
  ): Promise<void> {
    await git(repoPath, ["branch", "-D", branch]).catch(() => {
      // The branch did not exist (first attempt) or is already gone.
    });
  }

  /**
   * Runs the Project's setup hook inside the fresh checkout with the same
   * sanitized Git environment Kuro uses everywhere else: a hook that shells out
   * to Git can never be redirected into another repository. Output is captured
   * as structured failure evidence instead of leaking to the Daemon's console.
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
      });
      let output = "";
      const capture = (chunk: Buffer | string): void => {
        output = `${output}${chunk.toString()}`.slice(-8000);
      };
      child.stdout?.on("data", capture);
      child.stderr?.on("data", capture);

      let settled = false;
      let escalation: NodeJS.Timeout | null = null;
      const kill = (): void => {
        try {
          child.kill("SIGTERM");
        } catch {
          // The hook may have exited already.
        }
        escalation ??= setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }, SETUP_KILL_ESCALATION_MS);
        escalation.unref?.();
      };
      const timer = setTimeout(kill, this.setupTimeoutMs);
      const onAbort = (): void => kill();
      signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (error: Error | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (escalation) clearTimeout(escalation);
        signal?.removeEventListener("abort", onAbort);
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (error) reject(error);
        else resolve();
      };

      child.once("error", (error) => {
        finish(
          new WorktreeSetupError(worktreePath, hook, `${output}${error.message}`),
        );
      });
      child.once("close", (code, exitSignal) => {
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
