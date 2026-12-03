import { mkdir } from "node:fs/promises";
import { canonicalPath } from "../paths.ts";
import {
  gitAdd,
  gitCommit,
  gitCommitPaths,
  gitRm,
  gitHead,
  gitInit,
  gitPathsChanged,
  gitRevert,
  gitShowFile,
  gitTopLevel,
} from "../git.ts";

/**
 * Thin Git plumbing for the Brain v2 Home Repo (`home/store.ts`).
 *
 * Every WRITE goes through one instance-level queue: Git's index and refs are
 * not safe for concurrent mutators, and the Daemon may commit a Squad blueprint
 * while a migration commit is still in flight. Reads never queue.
 */
export class HomeGit {
  readonly path: string;
  private tail: Promise<void> = Promise.resolve();

  constructor(homeRepoPath: string) {
    this.path = homeRepoPath;
  }

  /** Serializes one mutation behind every earlier mutation of this repo. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(operation, operation);
    // The queue itself must never stay rejected on behalf of a caller.
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The current `HEAD`, or `null` for an unborn repository. */
  head(): Promise<string | null> {
    return gitHead(this.path);
  }

  /**
   * Commits exactly `paths`, or returns the current `HEAD` when they are
   * unchanged. A user's pre-staged work outside `paths` is never swept in.
   */
  commitPaths(
    paths: readonly string[],
    message: string,
  ): Promise<string | null> {
    return this.enqueue(async () => {
      if (paths.length === 0) return gitHead(this.path);
      if (!(await gitPathsChanged(this.path, paths))) return gitHead(this.path);
      await gitAdd(this.path, paths);
      return gitCommit(this.path, message, paths);
    });
  }

  /** Deletes exactly `paths` and commits the deletion. */
  removePaths(paths: readonly string[], message: string): Promise<string | null> {
    return this.enqueue(async () => {
      if (paths.length === 0) return gitHead(this.path);
      await gitRm(this.path, paths);
      return gitCommit(this.path, message, paths);
    });
  }

  /** Creates a real revert commit for `commitHash` (never a history rewrite). */
  revert(commitHash: string): Promise<string> {
    return this.enqueue(async () => {
      const paths = await gitCommitPaths(this.path, commitHash);
      if (paths.length === 0) {
        throw new Error(`commit ${commitHash} changed no path to revert`);
      }
      return gitRevert({
        cwd: this.path,
        commit: commitHash,
        paths,
        message: `revert(brain-v2): undo ${commitHash.slice(0, 12)}`,
      });
    });
  }

  /** One file's bytes at one commit, or `null` when absent. */
  showFile(commit: string, relativePath: string): Promise<string | null> {
    return gitShowFile(this.path, `${commit}:${relativePath}`);
  }

  /** Initializes this directory as its own repository when it is not one yet. */
  async ensureRepo(): Promise<void> {
    // `git` cannot even start in a directory that does not exist yet.
    await mkdir(this.path, { recursive: true });
    const top = await gitTopLevel(this.path).catch(() => null);
    if (top !== null && canonicalPath(top) === canonicalPath(this.path)) return;
    await gitInit(this.path);
  }
}
