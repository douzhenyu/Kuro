import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  LITERAL_PATHSPECS,
  git,
  gitWithStdin,
  splitNulSeparated,
} from "./exec.ts";
import { gitHead, gitShowFile } from "./workspace.ts";

export async function gitAdd(
  cwd: string,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  await git(cwd, [LITERAL_PATHSPECS, "add", "--", ...paths]);
}

/**
 * Removes exactly the given paths from the index and the working tree. Used by
 * Home Repo document deletion so the following pathspec commit contains only
 * the document the user asked to delete.
 */
export async function gitRm(
  cwd: string,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  await git(cwd, [LITERAL_PATHSPECS, "rm", "--", ...paths]);
}


export async function gitPathsChanged(
  cwd: string,
  paths: readonly string[],
): Promise<boolean> {
  if (paths.length === 0) return false;
  // A repo-local `status.showUntrackedFiles=no` (a common dotfiles setting)
  // would otherwise hide an untracked document from every dirty check. The
  // explicit `--untracked-files=all` and the `-c` override both win over the
  // repository's own configuration, and every file inside a new directory is
  // listed so a path is never missed.
  const status = await git(cwd, [
    "-c",
    "status.showUntrackedFiles=all",
    LITERAL_PATHSPECS,
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    ...paths,
  ]);
  if (status !== "") return true;
  // `assume-unchanged` and `skip-worktree` deliberately make `git status`
  // silent about a file whose bytes differ from `HEAD`. A mutation must still
  // see the user's edit, so those paths are compared against `HEAD` directly.
  for (const relativePath of paths) {
    const flags = await gitIndexFlags(cwd, relativePath);
    if (!flags.assumeUnchanged && !flags.skipWorktree) continue;
    const [onDisk, inHead] = await Promise.all([
      readTextFile(path.join(cwd, relativePath)),
      gitShowFile(cwd, `HEAD:${relativePath}`),
    ]);
    if (onDisk !== inHead) return true;
  }
  return false;
}

/** The index-only flags that hide a working-tree change from `git status`. */
export interface GitIndexFlags {
  assumeUnchanged: boolean;
  skipWorktree: boolean;
}

/**
 * Reads the flags of exactly one path. `ls-files -v` prints a lowercase tag for
 * an `assume-unchanged` entry and `S` for a `skip-worktree` entry, so both are
 * recognized from the same listing. A path Git does not track has no flags.
 */
export async function gitIndexFlags(
  cwd: string,
  relativePath: string,
): Promise<GitIndexFlags> {
  const output = await git(
    cwd,
    [LITERAL_PATHSPECS, "ls-files", "-v", "-z", "--", relativePath],
    { trim: false },
  );
  for (const entry of splitNulSeparated(output)) {
    // `-v -z` records are `<tag> <path>\0`.
    if (entry.length < 3 || entry[1] !== " ") continue;
    const tag = entry[0]!;
    return {
      assumeUnchanged: tag !== tag.toUpperCase(),
      skipWorktree: tag.toUpperCase() === "S",
    };
  }
  return { assumeUnchanged: false, skipWorktree: false };
}

/** Clears `assume-unchanged` so a following `git add` stages Kuro's write. */
export async function gitClearAssumeUnchanged(
  cwd: string,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  await git(cwd, [
    LITERAL_PATHSPECS,
    "update-index",
    "--no-assume-unchanged",
    "--",
    ...paths,
  ]);
}

/** Restores an `assume-unchanged` flag a rollback must leave exactly as found. */
export async function gitSetAssumeUnchanged(
  cwd: string,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  await git(cwd, [
    LITERAL_PATHSPECS,
    "update-index",
    "--assume-unchanged",
    "--",
    ...paths,
  ]);
}

/** File contents as UTF-8, or `null` when the file (or parent) is missing. */
async function readTextFile(target: string): Promise<string | null> {
  try {
    return await readFile(target, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * The subset of `paths` that no commit in `HEAD` mentions yet — whether the file
 * is untracked (`?? `) or was staged (`A `) before an interrupted commit. A
 * file already committed in `HEAD` is never returned, so a user's manual edit to
 * a tracked document can never be swept into a Kuro repair commit.
 *
 * Callers always pass concrete file paths, so `ls-tree` answers with those paths
 * rather than collapsing a wholly untracked directory into `dir/`. `-z` keeps
 * non-ASCII names byte-identical to the paths the caller asked about, which a
 * quoted listing would never match.
 */
export async function gitPathsNotInHead(
  cwd: string,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const inHead = new Set<string>();
  if ((await gitHead(cwd)) !== null) {
    const listed = await git(
      cwd,
      [
        LITERAL_PATHSPECS,
        "ls-tree",
        "-z",
        "--name-only",
        "HEAD",
        "--",
        ...paths,
      ],
      { trim: false },
    );
    for (const entry of splitNulSeparated(listed)) inHead.add(entry);
  }
  return paths.filter((candidate) => !inHead.has(candidate));
}

/**
 * The subset of `paths` that Git already knows about — either through the index
 * (`ls-files`) or through `HEAD` (`ls-tree`). Used to guarantee a sweep of
 * leftover temp files never deletes a file that belongs to Git: a tracked file
 * is its owner's, whatever its name looks like.
 *
 * Both sources are required: a committed file staged for removal
 * (`git rm --cached`, or a `git rm` whose deletion the user then reverted by
 * recreating the file) is absent from the index while still recorded in `HEAD`.
 */
export async function gitTrackedPaths(
  cwd: string,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const known = new Set<string>();
  const indexed = await git(
    cwd,
    [LITERAL_PATHSPECS, "ls-files", "-z", "--", ...paths],
    { trim: false },
  );
  for (const entry of splitNulSeparated(indexed)) known.add(entry);
  if ((await gitHead(cwd)) !== null) {
    const committed = await git(
      cwd,
      [
        LITERAL_PATHSPECS,
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        "HEAD",
        "--",
        ...paths,
      ],
      { trim: false },
    );
    for (const entry of splitNulSeparated(committed)) known.add(entry);
  }
  return paths.filter((candidate) => known.has(candidate));
}

/**
 * One path's exact Git index entry: the POSIX mode, the blob it points at, and
 * the merge stage it belongs to (`0` for a normal entry, `1`–`3` for the
 * base/ours/theirs entries of an unmerged path). A caller that mutates a
 * document snapshots every entry before touching disk so a rollback can restore
 * the user's own staged version instead of discarding it.
 */
export interface GitIndexEntry {
  mode: string;
  sha: string;
  stage: number;
}

/**
 * Reads EVERY index entry for exactly one path. A path in the middle of a merge
 * conflict has no stage-0 entry at all: Git records stages 1/2/3 instead, and a
 * reader that only looks for stage 0 would report "untracked" while silently
 * collapsing the conflict on the next write. `--literal-pathspecs` keeps a
 * hand-authored name such as `notes/[a].md` from matching a sibling, and `-z`
 * keeps non-ASCII names byte-identical.
 */
export async function gitIndexEntries(
  cwd: string,
  relativePath: string,
): Promise<GitIndexEntry[]> {
  const output = await git(
    cwd,
    [LITERAL_PATHSPECS, "ls-files", "--stage", "-z", "--", relativePath],
    { trim: false },
  );
  const entries: GitIndexEntry[] = [];
  for (const entry of splitNulSeparated(output)) {
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const [mode, sha, stage] = entry.slice(0, tab).split(" ");
    // A SHA-1 repository writes 40 hex characters and a SHA-256 repository 64,
    // so both object formats must be accepted by the same reader.
    if (!mode || !sha || !/^[0-9a-f]{40,64}$/.test(sha) || stage === undefined) {
      continue;
    }
    const parsedStage = Number.parseInt(stage, 10);
    if (!Number.isInteger(parsedStage) || parsedStage < 0 || parsedStage > 3) {
      continue;
    }
    entries.push({ mode, sha, stage: parsedStage });
  }
  return entries;
}

/** True when Git reports the path as an unresolved merge conflict. */
export function hasUnmergedEntries(entries: readonly GitIndexEntry[]): boolean {
  return entries.some((entry) => entry.stage !== 0);
}

/**
 * Restores exactly one path's prior index state.
 *
 * `git reset HEAD -- <path>` is deliberately never used: it resets the path to
 * `HEAD`, which silently destroys a staged version the user had already built
 * up before Kuro touched the file. `update-index --index-info` puts every saved
 * entry back verbatim — including all three merge-conflict stages — and a path
 * Git did not track is removed from the index again.
 *
 * The path is first cleared with `git rm --cached`, which works identically in
 * SHA-1 and SHA-256 repositories: the old form hardcoded a 40-zero blob id,
 * which a SHA-256 index rejects. `--force` (and `--ignore-unmatch` for a path
 * that is not in the index) is required for an untracked rollback to leave the
 * path completely unstaged.
 *
 * The saved entries are then fed back NUL-terminated with `-z`, so a hand-named
 * file containing a newline stays one record instead of being split in two.
 */
export async function gitRestoreIndexEntries(
  cwd: string,
  relativePath: string,
  entries: readonly GitIndexEntry[],
): Promise<void> {
  await git(cwd, [
    LITERAL_PATHSPECS,
    "rm",
    "--cached",
    "--force",
    "--ignore-unmatch",
    "--",
    relativePath,
  ]);
  if (entries.length === 0) return;
  const records = entries
    .map(
      (entry) =>
        `${entry.mode} ${entry.sha} ${entry.stage}\t${relativePath}\0`,
    )
    .join("");
  await gitWithStdin(cwd, ["update-index", "-z", "--index-info"], records);
}
