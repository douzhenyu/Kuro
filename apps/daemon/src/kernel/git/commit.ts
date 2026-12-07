import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  COMMIT_IDENTITY,
  DISABLED_HOOKS_PATH,
  LITERAL_PATHSPECS,
  git,
  type GitOptions,
} from "./exec.ts";
import { gitHead } from "./workspace.ts";

/**
 * Commits only the given paths (when supplied) so user-staged changes in a
 * pre-existing Home Repo are never swept into a Kuro commit.
 */
export async function gitCommit(
  cwd: string,
  message: string,
  paths: readonly string[] = [],
): Promise<string> {
  const pathspec = paths.length > 0 ? ["--only", "--", ...paths] : [];
  await git(cwd, [
    ...COMMIT_IDENTITY,
    LITERAL_PATHSPECS,
    "-c",
    DISABLED_HOOKS_PATH,
    "commit",
    "--no-verify",
    "-m",
    message,
    ...pathspec,
  ]);
  const head = await gitHead(cwd);
  if (!head) throw new Error(`git commit did not produce a HEAD in ${cwd}`);
  return head;
}

/**
 * Commits exactly the current index, with no pathspec. Used for disposable
 * worker checkouts, where a deleted path (the source side of a rename) makes a
 * pathspec commit fail with `pathspec ... did not match any files` — which would
 * silently drop the deletion from the delivery.
 */
export async function gitCommitStaged(
  cwd: string,
  message: string,
  options: GitOptions = {},
): Promise<string> {
  await git(
    cwd,
    [
      ...COMMIT_IDENTITY,
      "-c",
      DISABLED_HOOKS_PATH,
      "commit",
      "--no-verify",
      "-m",
      message,
    ],
    options,
  );
  const head = await gitHead(cwd, options);
  if (!head) throw new Error(`git commit did not produce a HEAD in ${cwd}`);
  return head;
}

/**
 * Reverts one commit in the Home Repo with a REAL revert commit, without ever
 * touching the user's staged state.
 *
 * `git revert --no-commit` writes the reverse diff into the index AND the
 * working tree, so running it against the real index would (a) sweep unrelated
 * pre-staged Home Repo edits into the revert commit and (b) destroy them when a
 * conflict forces `--abort`. The whole operation therefore runs against a
 * throwaway index file copied from `HEAD`:
 *
 * - the revert and the commit only ever see the reverted paths, so a user's
 *   staged edit to any other document is never committed and never discarded;
 * - a conflict aborts against the throwaway index, restoring the touched path
 *   to `HEAD` and leaving the real index byte-identical;
 * - afterwards ONLY the reverted paths' real-index entries are re-pointed at
 *   the new `HEAD` (`git reset <tree> -- <path>` is index-only), so the worktree
 *   reports one clean revert instead of a phantom staged change.
 */
export async function gitRevert(input: {
  cwd: string;
  /** The commit to revert. */
  commit: string;
  /** The exact paths that commit may touch (one Evolution document). */
  paths: readonly string[];
  message: string;
}): Promise<string> {
  if (input.paths.length === 0) {
    throw new Error("git revert requires at least one path to revert");
  }
  const directory = await mkdtemp(path.join(tmpdir(), "kuro-revert-"));
  const env = { GIT_INDEX_FILE: path.join(directory, "index") };
  try {
    await git(input.cwd, ["read-tree", "HEAD"], { env });
    // Everything the revert reverse-applies, so a failure can restore exactly
    // that and nothing else.
    let appliedPaths: string[] = [];
    try {
      await git(
        input.cwd,
        [
          ...COMMIT_IDENTITY,
          "-c",
          DISABLED_HOOKS_PATH,
          "revert",
          "--no-commit",
          "--no-edit",
          input.commit,
        ],
        { env },
      );
      appliedPaths = (await git(input.cwd, ["diff", "--cached", "--name-only"], { env }))
        .split("\n")
        .map((path) => path.trim())
        .filter((path) => path.length > 0);
      // A revert may only ever commit what the reverted commit really changed:
      // `commit --only` takes a path's WORKING-TREE content, so a caller that
      // named a different document could otherwise sweep it into the revert.
      const foreign = appliedPaths.filter((path) => !input.paths.includes(path));
      if (foreign.length > 0) {
        throw new Error(
          `git revert ${input.commit} changed ${foreign.join(", ")}, outside the declared paths ${input.paths.join(", ")}`,
        );
      }
      if (appliedPaths.length === 0) {
        throw new Error(`git revert ${input.commit} changed nothing`);
      }
      // Commit ONLY the paths the revert actually applied, so a future
      // multi-path caller can never sweep an un-reverted path into the commit.
      await git(
        input.cwd,
        [
          ...COMMIT_IDENTITY,
          "-c",
          DISABLED_HOOKS_PATH,
          LITERAL_PATHSPECS,
          "commit",
          "--no-verify",
          "--only",
          "-m",
          input.message,
          "--",
          ...appliedPaths,
        ],
        { env },
      );
    } catch (error) {
      // Whether the revert conflicted or the commit step failed, undo the
      // reverse-applied worktree change. The throwaway index means this can only
      // touch the paths the revert applied, and the user's real index (plus
      // every unrelated document) stays exactly as they left it.
      await git(input.cwd, ["revert", "--abort"], { env }).catch(() => {
        // No sequencer state: the commit step failed after a clean revert.
      });
      // Restore ONLY what the revert actually applied. A caller-declared path
      // the commit never touched keeps the user's working-tree bytes intact.
      if (appliedPaths.length > 0) {
        await git(
          input.cwd,
          [
            "-c",
            DISABLED_HOOKS_PATH,
            LITERAL_PATHSPECS,
            "checkout",
            "HEAD",
            "--",
            ...appliedPaths,
          ],
          { env },
        ).catch(() => {
          // The original failure is the one worth reporting.
        });
      }
      throw error;
    }
    const head = await gitHead(input.cwd);
    if (!head) {
      throw new Error(`git revert did not produce a HEAD in ${input.cwd}`);
    }
    await git(
      input.cwd,
      [
        "-c",
        DISABLED_HOOKS_PATH,
        LITERAL_PATHSPECS,
        "reset",
        "-q",
        "HEAD",
        "--",
        ...appliedPaths,
      ],
      { trim: false },
    );
    return head;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {
      // A leftover temp directory outside the repository is harmless.
    });
  }
}

/**
 * One commit-trailer VALUE: a single line with no ASCII control character. The
 * hydration framing uses U+001E/U+001F, so a value must never be able to carry
 * one — nor a newline, which would split the trailer into two lines.
 */
export function commitTrailerValue(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Every path under `prefix` in one commit, NUL-separated so names stay exact. */
export async function gitPathsAtCommit(
  cwd: string,
  commit: string,
  prefix: string,
): Promise<string[]> {
  const output = await git(
    cwd,
    ["ls-tree", "-r", "--name-only", "-z", commit, "--", prefix],
    { trim: false },
  );
  return output
    .split("\u0000")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export async function gitCommitPaths(
  cwd: string,
  commitHash: string,
): Promise<string[]> {
  const output = await git(cwd, [
    "-c",
    DISABLED_HOOKS_PATH,
    "show",
    "--name-only",
    "--format=",
    commitHash,
  ]);
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** The exact unified diff of one commit, with no commit header noise. */
export async function gitShowCommitPatch(
  cwd: string,
  commit: string,
): Promise<string> {
  return git(cwd, [
    "-c",
    DISABLED_HOOKS_PATH,
    "show",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--format=",
    "--patch",
    commit,
  ], { trim: false });
}
