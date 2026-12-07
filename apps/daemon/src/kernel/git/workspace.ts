import { stat } from "node:fs/promises";
import path from "node:path";
import { canonicalPath } from "../paths.ts";
import {
  GitCommandError,
  LITERAL_PATHSPECS,
  git,
  stripLineTerminator,
  type GitOptions,
} from "./exec.ts";

export async function gitTopLevel(
  cwd: string,
  options: GitOptions = {},
): Promise<string> {
  return stripLineTerminator(
    await git(cwd, ["rev-parse", "--show-toplevel"], {
      ...options,
      trim: false,
    }),
  );
}

async function gitAbsoluteGitDir(cwd: string): Promise<string> {
  return stripLineTerminator(
    await git(cwd, ["rev-parse", "--absolute-git-dir"], { trim: false }),
  );
}

/**
 * The Git directory that owns `cwd`'s index and refs, resolved to an absolute
 * path. In a linked worktree `.git` is a *file* holding `gitdir: …`, and Git
 * answers the real per-worktree directory here — so a caller that locks Git
 * state never skips locking merely because `.git` is not a directory.
 */
export async function gitGitDirectory(cwd: string): Promise<string | null> {
  let output: string;
  try {
    output = await git(cwd, ["rev-parse", "--git-dir"], { trim: false });
  } catch {
    return null;
  }
  const raw = stripLineTerminator(output);
  if (raw.length === 0) return null;
  return path.resolve(cwd, raw);
}

/**
 * How `target` belongs to a repository. A `worktree` is a checkout whose files
 * are versioned; a `git-dir` is Git's own metadata directory (`<repo>/.git`) or
 * a bare repository — neither may ever receive Kuro's documentation files.
 */
export type EnclosingRepositoryKind = "worktree" | "git-dir";

export interface EnclosingRepository {
  root: string;
  kind: EnclosingRepositoryKind;
}

/**
 * Git states these two failures when the directory simply is not versioned.
 * Every other failure (a corrupt `.git/config`, a permission error, a broken
 * object store) is a real error and must be reported instead of being answered
 * with "no repository here" — otherwise SQLite state could be written into a
 * Git-tracked tree Kuro could not even read. The patterns are anchored to a
 * whole `fatal:` line so a diagnostic that merely quotes the phrase somewhere
 * in the middle can never be mistaken for "not a repository".
 */
const NOT_A_REPOSITORY_ERROR = /^fatal: not a git repository\b/m;
const NOT_A_WORK_TREE_ERROR = /^fatal: this operation must be run in a work tree\b/m;

/**
 * Nearest Git repository containing `target`, walking up past path segments
 * that do not exist yet. Returns `null` only when Git says the directory is not
 * versioned; any other Git failure is rethrown, and the `kind` tells a work tree
 * apart from Git's own metadata directory.
 *
 * `--show-toplevel` only answers inside a work tree, so a `.git` metadata
 * directory or a bare repository is resolved through `--absolute-git-dir`
 * instead: both must still be reported as a repository, otherwise SQLite state
 * could be written into Git-tracked data.
 */
export async function gitEnclosingRepository(
  target: string,
): Promise<EnclosingRepository | null> {
  const cwd = await nearestExistingDirectory(target);
  try {
    return { root: canonicalPath(await gitTopLevel(cwd)), kind: "worktree" };
  } catch (error) {
    // Not a work tree: `.git` and bare repositories land here, and so does a
    // directory outside any repository. Both fall through to the Git directory
    // probe, which makes the final not-a-repository decision.
    if (
      !stderrMatches(error, NOT_A_WORK_TREE_ERROR) &&
      !stderrMatches(error, NOT_A_REPOSITORY_ERROR)
    ) {
      throw error;
    }
  }
  try {
    return {
      root: canonicalPath(await gitAbsoluteGitDir(cwd)),
      kind: "git-dir",
    };
  } catch (error) {
    if (stderrMatches(error, NOT_A_REPOSITORY_ERROR)) return null;
    throw error;
  }
}

function stderrMatches(error: unknown, pattern: RegExp): boolean {
  return error instanceof GitCommandError && pattern.test(error.stderr);
}

/**
 * A configured path may not exist yet while Git still needs an existing
 * directory to answer `rev-parse`, so walk up until one resolves.
 */
async function nearestExistingDirectory(target: string): Promise<string> {
  let current = path.resolve(target);
  while (true) {
    if (await directoryExists(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

export async function gitHead(
  cwd: string,
  options: GitOptions = {},
): Promise<string | null> {
  try {
    return await git(cwd, ["rev-parse", "--verify", "HEAD"], options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return null;
  }
}

/**
 * The contents of `objectPath` (for example `HEAD:kuro-home.yaml`), or `null`
 * when `HEAD` or that path does not exist. Used to prove a repository carries
 * Kuro's own marker before it is adopted as the Home Repo.
 */
/**
 * True when any commit reachable from `HEAD` ever contained `relativePath`.
 * A starter asset that is absent from `HEAD` but present in history was
 * deliberately deleted and must never be recreated (a user's decision outlives
 * a Daemon restart).
 */
export async function gitPathInHistory(
  cwd: string,
  relativePath: string,
): Promise<boolean> {
  if ((await gitHead(cwd)) === null) return false;
  try {
    const found = await git(cwd, [
      LITERAL_PATHSPECS,
      "rev-list",
      "-n",
      "1",
      "HEAD",
      "--",
      relativePath,
    ]);
    return found.length > 0;
  } catch {
    return false;
  }
}

export async function gitShowFile(
  cwd: string,
  objectPath: string,
): Promise<string | null> {
  try {
    return await git(cwd, ["show", objectPath], { trim: false });
  } catch {
    return null;
  }
}

export interface GitWorkspaceState {
  branch: string;
  modifiedFiles: string[];
  statusSummary: string;
}

/** One record of `git status --porcelain=v1 -z`. */
export interface GitPorcelainEntry {
  /** The two-letter `XY` status code. */
  status: string;
  /** The working-tree path; the destination of a rename or copy. */
  path: string;
  /** The source of a rename or copy, when Git recorded one. */
  originalPath: string | null;
}

/**
 * The single decoder for `git status --porcelain[=v1] -z` output. In `-z` mode a
 * rename or copy is TWO NUL-terminated tokens (`XY <new-path>\0<old-path>\0`),
 * so a parser that only looks at the first token silently turns a staged rename
 * into an unrelated copy and loses the deleted source path. Both `git.ts` and
 * the worktree manager decode through this function so they can never drift.
 */
export function parseGitPorcelainZ(output: string): GitPorcelainEntry[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const entries: GitPorcelainEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    // `XY <path>` is the shortest well-formed record.
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const path = token.slice(3);
    if (!path) continue;
    let originalPath: string | null = null;
    if (status.includes("R") || status.includes("C")) {
      const original = tokens[index + 1];
      if (original !== undefined && original !== "") {
        originalPath = original;
        index += 1;
      }
    }
    entries.push({ status, path, originalPath });
  }
  return entries;
}

const MAX_WORKSPACE_MODIFIED_FILES = 20;

/**
 * Read-only Git inspection of a Project's working tree for the Mission Brief
 * and Handoff Packets. Runs with `GIT_OPTIONAL_LOCKS=0` so it never writes to
 * or locks the target business repository.
 */
export async function gitWorkspaceState(
  cwd: string,
): Promise<GitWorkspaceState> {
  let branch = "unknown";
  try {
    const resolved = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    branch = resolved === "HEAD" ? "detached" : resolved || "unknown";
  } catch {
    // An unborn repository (no commits yet) has no HEAD; read symbolic-ref.
    try {
      const symbolic = await git(cwd, ["symbolic-ref", "--short", "HEAD"]);
      branch = symbolic || "unborn";
    } catch {
      branch = "unknown";
    }
  }

  try {
    const porcelain = await git(cwd, ["status", "--porcelain", "-z"], {
      trim: false,
    });
    const modifiedFiles = parseGitPorcelainZ(porcelain).map(
      (entry) => entry.path,
    );
    const total = modifiedFiles.length;
    const capped = modifiedFiles.slice(0, MAX_WORKSPACE_MODIFIED_FILES);
    const statusSummary =
      total === 0
        ? "clean"
        : total === 1
          ? "1 modified file"
          : `${total} modified files`;
    return { branch, modifiedFiles: capped, statusSummary };
  } catch {
    return {
      branch,
      modifiedFiles: [],
      statusSummary: "unavailable",
    };
  }
}
