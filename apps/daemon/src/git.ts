import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { canonicalPath } from "./paths.ts";

const execFileAsync = promisify(execFile);

/** Thin Git plumbing used only against the Home Repo and read-only target checks. */
export class GitCommandError extends Error {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly stderr: string;

  constructor(
    args: readonly string[],
    cwd: string,
    stderr: string,
    cause?: unknown,
  ) {
    super(
      `git ${args.join(" ")} failed in ${cwd}${stderr ? `: ${stderr.trim()}` : ""}`,
      { cause },
    );
    this.name = "GitCommandError";
    this.args = args;
    this.cwd = cwd;
    this.stderr = stderr;
  }
}

/**
 * Environment variables that let Git resolve a repository other than `cwd`.
 * A Daemon started from a Git hook or any shell may inherit them, so they are
 * deleted from every Kuro Git call: staging and committing must only ever touch
 * the directory Kuro was explicitly given.
 */
const GIT_REPOSITORY_LOCATOR_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_SUPER_PREFIX",
] as const;

/**
 * Config-injection variables. `GIT_CONFIG_PARAMETERS`/`GIT_CONFIG_COUNT` let an
 * inherited environment override any `-c` option, and the global/system files
 * would apply a user's hooks and settings to Kuro's own commits. They are all
 * removed, then user/system config is replaced by the empty device so every
 * Kuro Git call is hermetic.
 */
const GIT_CONFIG_OVERRIDE_ENV = [
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
] as const;
const GIT_CONFIG_ENTRY_ENV = /^GIT_CONFIG_(?:KEY|VALUE)_/;

/**
 * Sanitized environment for every Git child process: repository and config
 * overrides are removed before the non-interactive, lock-free settings are
 * applied, and the locale is pinned so Git diagnostics stay parseable.
 */
export function gitEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...env };
  for (const name of GIT_REPOSITORY_LOCATOR_ENV) delete sanitized[name];
  for (const name of Object.keys(sanitized)) {
    if (
      GIT_CONFIG_ENTRY_ENV.test(name) ||
      (GIT_CONFIG_OVERRIDE_ENV as readonly string[]).includes(name)
    ) {
      delete sanitized[name];
    }
  }
  sanitized.GIT_CONFIG_NOSYSTEM = "1";
  sanitized.GIT_CONFIG_GLOBAL = devNull;
  sanitized.GIT_TERMINAL_PROMPT = "0";
  sanitized.GIT_OPTIONAL_LOCKS = "0";
  // Git diagnostics are matched to tell "not a repository" apart from a real
  // failure, so their language must never vary with the user's environment.
  sanitized.LC_ALL = "C";
  sanitized.LANG = "C";
  return sanitized;
}

export interface GitOptions {
  /**
   * `false` keeps stdout exactly as Git wrote it. NUL-separated output (`-z`)
   * must never be trimmed or line-split, or a non-ASCII path would be compared
   * against its C-quoted form.
   */
  trim?: boolean;
}

export async function git(
  cwd: string,
  args: readonly string[],
  options: GitOptions = {},
): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      env: gitEnvironment(),
    });
    return options.trim === false ? stdout : stdout.trim();
  } catch (error) {
    const stderr = readStderr(error);
    throw new GitCommandError(args, cwd, stderr, error);
  }
}

/** Commits always use an explicit identity so fresh machines work offline. */
const COMMIT_IDENTITY = [
  "-c",
  "user.name=Kuro",
  "-c",
  "user.email=kuro@localhost",
  "-c",
  "commit.gpgsign=false",
];

/**
 * `--no-verify` only skips `pre-commit` and `commit-msg`, so a repository's
 * `post-commit` hook would still execute arbitrary code inside Kuro. Pointing
 * `core.hooksPath` at the empty device disables every hook: it is a character
 * device, so it can never become a hooks directory, and Git stays silent about
 * it.
 */
const DISABLED_HOOKS_PATH = `core.hooksPath=${devNull}`;

export async function gitInit(cwd: string): Promise<void> {
  await git(cwd, ["init", "--initial-branch=main"]);
}

export async function gitTopLevel(cwd: string): Promise<string> {
  return stripLineTerminator(
    await git(cwd, ["rev-parse", "--show-toplevel"], { trim: false }),
  );
}

/**
 * Strips only the single line terminator Git ends a path with. A trailing space
 * is a meaningful part of a directory name and must never be trimmed away.
 */
function stripLineTerminator(output: string): string {
  return output.replace(/\r?\n$/, "");
}

async function gitAbsoluteGitDir(cwd: string): Promise<string> {
  return stripLineTerminator(
    await git(cwd, ["rev-parse", "--absolute-git-dir"], { trim: false }),
  );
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

export async function gitHead(cwd: string): Promise<string | null> {
  try {
    return await git(cwd, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    return null;
  }
}

/**
 * The contents of `objectPath` (for example `HEAD:kuro-home.yaml`), or `null`
 * when `HEAD` or that path does not exist. Used to prove a repository carries
 * Kuro's own marker before it is adopted as the Home Repo.
 */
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

export async function gitAdd(
  cwd: string,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  await git(cwd, ["add", "--", ...paths]);
}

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

export async function gitPathsChanged(
  cwd: string,
  paths: readonly string[],
): Promise<boolean> {
  if (paths.length === 0) return false;
  return (await git(cwd, ["status", "--porcelain", "--", ...paths])) !== "";
}

/** Splits `-z` output, which separates entries with — and ends on — a NUL. */
function splitNulSeparated(output: string): string[] {
  return output.split("\0").filter((entry) => entry !== "");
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
      ["ls-tree", "-z", "--name-only", "HEAD", "--", ...paths],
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
  const indexed = await git(cwd, ["ls-files", "-z", "--", ...paths], {
    trim: false,
  });
  for (const entry of splitNulSeparated(indexed)) known.add(entry);
  if ((await gitHead(cwd)) !== null) {
    const committed = await git(
      cwd,
      ["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...paths],
      { trim: false },
    );
    for (const entry of splitNulSeparated(committed)) known.add(entry);
  }
  return paths.filter((candidate) => known.has(candidate));
}

export async function gitResetPaths(
  cwd: string,
  paths: readonly string[],
): Promise<void> {
  try {
    await git(cwd, ["reset", "--", ...paths]);
  } catch {
    // Best-effort rollback of a failed Home Repo write.
  }
}

export interface GitWorkspaceState {
  branch: string;
  modifiedFiles: string[];
  statusSummary: string;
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
    const modifiedFiles = parsePorcelainPaths(porcelain);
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

/** Parses `git status --porcelain -z` entries, skipping rename source paths. */
function parsePorcelainPaths(output: string): string[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) paths.push(filePath);
    // In `-z` mode, rename/copy entries are followed by an extra NUL-terminated
    // original path token that must be skipped.
    if (status.includes("R") || status.includes("C")) {
      i += 1;
    }
  }
  return paths;
}

function readStderr(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "stderr" in error &&
    typeof error.stderr === "string"
  ) {
    return error.stderr;
  }
  return "";
}
