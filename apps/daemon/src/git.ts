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
 * applied.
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
  return sanitized;
}

export async function git(
  cwd: string,
  args: readonly string[],
): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      env: gitEnvironment(),
    });
    return stdout.trim();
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
  return git(cwd, ["rev-parse", "--show-toplevel"]);
}

async function gitAbsoluteGitDir(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "--absolute-git-dir"]);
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
 * Nearest Git repository containing `target`, walking up past path segments
 * that do not exist yet. Returns `null` when no ancestor is a repository, and
 * the `kind` tells a work tree apart from Git's own metadata directory.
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
  } catch {
    // Not a work tree: fall through to the Git directory itself.
  }
  try {
    return {
      root: canonicalPath(await gitAbsoluteGitDir(cwd)),
      kind: "git-dir",
    };
  } catch {
    return null;
  }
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

/**
 * The subset of `paths` that no commit in `HEAD` mentions yet — whether the file
 * is untracked (`?? `) or was staged (`A `) before an interrupted commit. A
 * file already committed in `HEAD` is never returned, so a user's manual edit to
 * a tracked document can never be swept into a Kuro repair commit.
 *
 * Callers always pass concrete file paths, so `ls-tree` answers with those paths
 * rather than collapsing a wholly untracked directory into `dir/`.
 */
export async function gitPathsNotInHead(
  cwd: string,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const inHead = new Set<string>();
  if ((await gitHead(cwd)) !== null) {
    const listed = await git(cwd, [
      "ls-tree",
      "--name-only",
      "HEAD",
      "--",
      ...paths,
    ]);
    for (const line of listed.split("\n")) {
      const entry = line.trim();
      if (entry !== "") inHead.add(entry);
    }
  }
  return paths.filter((candidate) => !inHead.has(candidate));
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
