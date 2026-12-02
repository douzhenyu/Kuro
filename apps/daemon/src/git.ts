import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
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
 * Removes every inherited `GIT_*` variable. A Daemon started from a Git hook
 * (or any shell) inherits repository locators (`GIT_DIR`, `GIT_WORK_TREE`, …)
 * and config overrides (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, …); a
 * Harness child process that kept them could resolve Git against an enclosing
 * repository instead of the worktree it was given, and an inherited `-c` could
 * override Kuro's own hermetic settings.
 */
export function sanitizeGitEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...env };
  for (const name of Object.keys(sanitized)) {
    if (name.startsWith("GIT_")) delete sanitized[name];
  }
  return sanitized;
}

/**
 * Sanitized environment for every Git child process: repository and config
 * overrides are removed before the non-interactive, lock-free settings are
 * applied, and the locale is pinned so Git diagnostics stay parseable.
 */
export function gitEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = sanitizeGitEnv(env);
  sanitized.GIT_CONFIG_NOSYSTEM = "1";
  sanitized.GIT_CONFIG_GLOBAL = devNull;
  // `$XDG_CONFIG_HOME/git/ignore` (and `~/.config/git/ignore`) is the HOST's
  // global excludes file, and Git reads it even when the config files are
  // disabled. A host rule such as `*.md` would make the Home Repo's initial
  // commit fail, and `*.ts` would silently drop every ChangeSet file. The XDG
  // config location is cleared and `core.excludesFile` is pinned through Git's
  // config-in-environment mechanism (appended to whatever count survived
  // sanitization), so no Kuro-managed Git invocation can inherit it. Repository
  // `.gitignore` files keep working: only the host global ignore is disabled.
  delete sanitized.XDG_CONFIG_HOME;
  const existingCount = Number.parseInt(sanitized.GIT_CONFIG_COUNT ?? "0", 10);
  const nextIndex =
    Number.isInteger(existingCount) && existingCount > 0 ? existingCount : 0;
  sanitized.GIT_CONFIG_COUNT = String(nextIndex + 1);
  sanitized[`GIT_CONFIG_KEY_${nextIndex}`] = "core.excludesFile";
  sanitized[`GIT_CONFIG_VALUE_${nextIndex}`] = devNull;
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
  /** Aborts the Git subprocess immediately when the Worker Run cancels or times out. */
  signal?: AbortSignal;
  /**
   * Exit codes that are a normal answer rather than a failure. `git config
   * --get-regexp` exits 1 when nothing matches; callers must be able to read
   * that as "no matches" instead of treating it as a Git error.
   */
  allowedExitCodes?: readonly number[];
  /**
   * Extra environment for this ONE invocation, merged AFTER sanitization. Used
   * to run Git against an isolated index file (`GIT_INDEX_FILE`) so a mutation
   * can never touch the user's real staged state.
   */
  env?: NodeJS.ProcessEnv;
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
      env: { ...gitEnvironment(), ...(options.env ?? {}) },
      signal: options.signal,
      killSignal: "SIGKILL",
    });
    return options.trim === false ? stdout : stdout.trim();
  } catch (error) {
    const exitCode = readExitCode(error);
    if (exitCode !== null && options.allowedExitCodes?.includes(exitCode)) {
      const stdout = readStdout(error);
      return options.trim === false ? stdout : stdout.trim();
    }
    const stderr = readStderr(error);
    throw new GitCommandError(args, cwd, stderr, error);
  }
}

/**
 * Neutralizes every EFFECTIVE repository-configured helper before a read-only
 * Git operation. `--no-textconv`/`--no-ext-diff` do NOT disable `.gitattributes`
 * clean/process filters or an fsmonitor hook, which are configured commands Git
 * would execute while comparing a worktree. The enumeration uses `--includes`
 * (system/global config are already neutralized by `gitEnvironment`) so
 * `[include]`/`[includeIf]` files cannot smuggle a filter in, and any
 * `git config` failure other than "no matches" fails CLOSED.
 */
export async function safeReadConfigArgs(cwd: string): Promise<string[]> {
  const keys = await git(
    cwd,
    [
      "config",
      "--includes",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|process|smudge|required)$",
    ],
    // Exit 1 means "no matching keys"; any other failure is fatal.
    { allowedExitCodes: [1] },
  );
  const filters = new Set<string>();
  for (const line of keys.split("\n")) {
    const match = /^filter\.(.+)\.(clean|process|smudge|required)$/.exec(
      line.trim(),
    );
    if (match !== null) filters.add(match[1]!);
  }
  const args = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    `core.hooksPath=${devNull}`,
    "-c",
    "diff.external=",
    // Emit UTF-8 paths unquoted so review/coverage matching sees the real name.
    "-c",
    "core.quotePath=false",
    // Never let a repository's diff config strip or alter the a/ b/ prefixes,
    // blank-context whitespace, or relative-path rendering.
    "-c",
    "diff.noprefix=false",
    "-c",
    "diff.mnemonicPrefix=false",
    "-c",
    "diff.srcPrefix=a/",
    "-c",
    "diff.dstPrefix=b/",
    "-c",
    "diff.suppressBlankEmpty=false",
    "-c",
    "diff.relative=false",
  ];
  for (const name of [...filters].sort()) {
    for (const attribute of ["clean", "process", "smudge"]) {
      args.push("-c", `filter.${name}.${attribute}=`);
    }
    args.push("-c", `filter.${name}.required=false`);
  }
  return args;
}

/**
 * Stops Git from interpreting pathspec magic. `--` only ends option parsing:
 * `*`, `?`, `[...]`, and `:(...)` in a hand-authored file name would still act
 * as globs, so staging (or deleting) `notes/[draft].md` could silently touch a
 * sibling file. Passing this global flag before the subcommand makes every path
 * Kuro hands Git a literal file name.
 */
const LITERAL_PATHSPECS = "--literal-pathspecs";

/** Kuro's fallback identity, used whenever a repository has none of its own. */
const KURO_IDENTITY_NAME = "Kuro";
const KURO_IDENTITY_EMAIL = "kuro@localhost";

/** Commits always use an explicit identity so fresh machines work offline. */
const COMMIT_IDENTITY = [
  "-c",
  `user.name=${KURO_IDENTITY_NAME}`,
  "-c",
  `user.email=${KURO_IDENTITY_EMAIL}`,
  "-c",
  "commit.gpgsign=false",
];

/**
 * The identity flags a Git WRITE must carry when the repository does not have one.
 *
 * `merge`, `revert`, `cherry-pick`, and `commit` all create a commit. With
 * `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1` (the hermetic
 * environment every Kuro Git call runs in), a repository with no local
 * `user.name`/`user.email` has NO identity at all. macOS used to mask this by
 * falling back to the OS user's GECOS name; Linux CI runners (`runner`) have an
 * empty GECOS, so every such commit failed with
 * `Committer identity unknown / empty ident name ... not allowed`.
 *
 * A repository's OWN configured identity is honoured (Kuro must not rewrite the
 * author of a user's commits); only a missing one is filled with Kuro's.
 */
export async function writeIdentityArgs(
  cwd: string,
  options: GitOptions = {},
): Promise<string[]> {
  const read = async (key: string): Promise<string | null> => {
    try {
      // `--includes` honours an identity that a repository defines through an
      // `[include] path = ...` entry in `.git/config` instead of inline.
      const value = await git(
        cwd,
        ["config", "--local", "--includes", "--get", key],
        { ...options, allowedExitCodes: [1] },
      );
      return value.trim().length > 0 ? value.trim() : null;
    } catch {
      return null;
    }
  };
  const [name, email] = await Promise.all([read("user.name"), read("user.email")]);
  return [
    ...(name === null ? ["-c", `user.name=${KURO_IDENTITY_NAME}`] : []),
    ...(email === null ? ["-c", `user.email=${KURO_IDENTITY_EMAIL}`] : []),
    // A repository-local `commit.gpgsign=true` would otherwise make a merge fail
    // in the hermetic environment, exactly like the commit path.
    "-c",
    "commit.gpgsign=false",
  ];
}

/**
 * `--no-verify` only skips `pre-commit` and `commit-msg`, so a repository's
 * `post-commit` hook would still execute arbitrary code inside Kuro. Pointing
 * `core.hooksPath` at the empty device disables every hook: it is a character
 * device, so it can never become a hooks directory, and Git stays silent about
 * it.
 */
const DISABLED_HOOKS_PATH = `core.hooksPath=${devNull}`;

export interface GitProbeResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs Git and returns its exit code plus both streams. Read-only existence
 * probes use this instead of `git()` so a permission/ref-corruption warning on
 * stderr is never mistaken for a genuinely empty result.
 */
export async function gitProbe(
  cwd: string,
  args: readonly string[],
  options: GitOptions = {},
): Promise<GitProbeResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      env: gitEnvironment(),
      signal: options.signal,
      killSignal: "SIGKILL",
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const exitCode = readExitCode(error);
    if (exitCode === null) {
      throw new GitCommandError(args, cwd, readStderr(error), error);
    }
    return {
      code: exitCode,
      stdout: readStdout(error),
      stderr: readStderr(error),
    };
  }
}

export async function gitInit(cwd: string): Promise<void> {
  await git(cwd, ["init", "--initial-branch=main"]);
}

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

/** One Home Repo commit that carries an Evolution's own Git trailers. */
export interface GitEvolutionCommit {
  commitHash: string;
  /** The `Kuro-Evolution-Id` trailer value (the Evolution's SQLite id). */
  evolutionId: string;
  missionId: string | null;
  projectId: string | null;
  /** The `Kuro-Evolution-Signal` trailer (a core `EvolutionSignal`). */
  signal: string | null;
  /** The cadence trailer (a core `EvolutionOrigin`), null for legacy commits. */
  origin: string | null;
  /** The action trailer (a core `EvolutionAction`), null for legacy commits. */
  action: string | null;
  /** The single rule line a Dream/onboarding commit touched, when recorded. */
  rule: string | null;
  /** True when the commit archived a whole Habit document. */
  archived: boolean;
  /** Redaction categories applied to an onboarding seed before persistence. */
  redactions: string[];
  /** Local history attribution recorded by an onboarding seed. */
  historySource: string | null;
  historyProject: string | null;
  historyTranscript: string | null;
  /** The exact ISO instant the Evolution was applied (author date is seconds). */
  appliedAt: string | null;
  /** The exact ISO instant a revert happened. */
  revertedAt: string | null;
  title: string | null;
  /** Set when this commit is itself a REVERT of another Evolution commit. */
  revertOf: string | null;
  /** The `Kuro-Evolution-Reason` trailer of a revert commit. */
  reason: string | null;
  frictionIds: string[];
  contextSnapshotIds: string[];
  parents: string[];
  /** The author date, ISO-8601, so hydration keeps the real applied time. */
  committedAt: string | null;
  subject: string;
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

/** Record and field separators: no printable character can shift a field. */
const EVOLUTION_RECORD_SEPARATOR = "\u001e";
const EVOLUTION_FIELD_SEPARATOR = "\u001f";

/** One `Kuro-Evolution-*` trailer line of a commit message. */
const EVOLUTION_TRAILER_LINE = /^Kuro-Evolution-([A-Za-z][A-Za-z-]*):[ \t]*(.*)$/;

/** The trailer map of one commit message, parsed line by line. */
function evolutionTrailers(body: string): Record<string, string> {
  const trailers: Record<string, string> = {};
  for (const line of body.split("\n")) {
    const match = EVOLUTION_TRAILER_LINE.exec(line.trimEnd());
    if (match === null) continue;
    trailers[match[1]!] = match[2]!.trim();
  }
  return trailers;
}

/** The values of a comma-separated id trailer. */
function trailerIds(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Recent commits whose message carries a `Kuro-Evolution-Id` trailer, newest
 * first. ONE bounded `git log` call: records are separated by `%x1e`, the fixed
 * fields by `%x1f`, and the rest is the RAW commit body (`%B`), whose trailers
 * are parsed line by line. No printable character — `|`, `:`, `,`, a quote — in
 * any title or reason can therefore shift a field or corrupt hydration.
 *
 * Paths are read separately (`gitCommitPaths`) and only for a commit that is
 * actually about to be hydrated, so a long history costs one `git log`.
 *
 * Used at boot to HYDRATE SQLite from the Home Repo (ADR-0003, ADR-0009): the
 * Home Repo is the portable source of truth, so a fresh runtime store must be
 * rebuilt from it rather than rewriting history to match an empty database.
 */
export async function gitEvolutionCommits(
  cwd: string,
  limit = 500,
): Promise<GitEvolutionCommit[]> {
  if ((await gitHead(cwd)) === null) return [];
  const output = await git(cwd, [
    "-c",
    DISABLED_HOOKS_PATH,
    "log",
    `-n${limit}`,
    "--grep=Kuro-Evolution-Id:",
    `--format=${EVOLUTION_RECORD_SEPARATOR}%H${EVOLUTION_FIELD_SEPARATOR}%P${EVOLUTION_FIELD_SEPARATOR}%aI${EVOLUTION_FIELD_SEPARATOR}%B`,
  ], { trim: false });
  const commits: GitEvolutionCommit[] = [];
  for (const record of output.split(EVOLUTION_RECORD_SEPARATOR)) {
    if (record.trim().length === 0) continue;
    const [commitHash, parents, committedAt, ...bodyParts] = record
      .replace(/^\n+/, "")
      .split(EVOLUTION_FIELD_SEPARATOR);
    if (commitHash === undefined || commitHash.trim().length === 0) continue;
    const body = bodyParts.join(EVOLUTION_FIELD_SEPARATOR);
    const trailers = evolutionTrailers(body);
    if (trailers.Id === undefined) continue;
    const subject =
      body
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "";
    commits.push({
      commitHash: commitHash.trim(),
      evolutionId: trailers.Id.trim(),
      missionId: trailers.Mission?.trim() || null,
      projectId: trailers.Project?.trim() || null,
      signal: trailers.Signal?.trim() || null,
      origin: trailers.Origin?.trim() || null,
      action: trailers.Action?.trim() || null,
      rule: trailers.Rule?.trim() || null,
      archived: trailers.Archived?.trim() === "true",
      redactions: trailerIds(trailers.Redactions),
      historySource: trailers["History-Source"]?.trim() || null,
      historyProject: trailers["History-Project"]?.trim() || null,
      historyTranscript: trailers["History-Transcript"]?.trim() || null,
      appliedAt: trailers["Applied-At"]?.trim() || null,
      revertedAt: trailers["Reverted-At"]?.trim() || null,
      title: trailers.Title?.trim() || null,
      revertOf: trailers["Revert-Of"]?.trim() || null,
      reason: trailers.Reason?.trim() || null,
      frictionIds: trailerIds(trailers.Friction),
      contextSnapshotIds: trailerIds(trailers.Snapshots),
      parents: (parents ?? "")
        .trim()
        .split(" ")
        .filter((parent) => parent.length > 0),
      committedAt: (committedAt ?? "").trim() || null,
      subject,
    });
  }
  return commits;
}

export interface GitRevertEvent {
  commitHash: string;
  /** The commit this event reverts (Evolution commit or a previous revert). */
  revertsCommit: string;
  committedAt: string | null;
  subject: string;
  /** `kuro` for a `Kuro-Evolution-Revert-Of` trailer, `plain` for git revert. */
  source: "kuro" | "plain";
}

/**
 * ALL revert commits in true history order (oldest first), in ONE `git log`
 * pass: Kuro Undo commits (`Kuro-Evolution-Revert-Of`) and plain Git reverts
 * (`This reverts commit <sha>`), deduplicated by commit hash. Evaluating the
 * chain in this exact order makes arbitrary interleavings deterministic.
 */
export async function gitRevertEvents(
  cwd: string,
  limit = 500,
): Promise<GitRevertEvent[]> {
  if ((await gitHead(cwd)) === null) return [];
  const output = await git(cwd, [
    "-c",
    DISABLED_HOOKS_PATH,
    "log",
    `-n${limit}`,
    "--grep=Kuro-Evolution-Revert-Of:",
    "--grep=This reverts commit ",
    `--format=${EVOLUTION_RECORD_SEPARATOR}%H${EVOLUTION_FIELD_SEPARATOR}%aI${EVOLUTION_FIELD_SEPARATOR}%B`,
  ], { trim: false });
  const events: GitRevertEvent[] = [];
  const seen = new Set<string>();
  for (const record of output.split(EVOLUTION_RECORD_SEPARATOR)) {
    if (record.trim().length === 0) continue;
    const [commitHash, committedAt, ...bodyParts] = record
      .replace(/^\n+/, "")
      .split(EVOLUTION_FIELD_SEPARATOR);
    const hash = (commitHash ?? "").trim();
    if (hash.length === 0 || seen.has(hash)) continue;
    const body = bodyParts.join(EVOLUTION_FIELD_SEPARATOR);
    const trailer = /^Kuro-Evolution-Revert-Of:[ \t]*(.*)$/m.exec(body);
    const plain = /This reverts commit ([0-9a-f]{7,40})/i.exec(body);
    const revertsCommit = trailer?.[1]?.trim() || plain?.[1]?.trim() || "";
    if (revertsCommit.length === 0) continue;
    seen.add(hash);
    events.push({
      commitHash: hash,
      revertsCommit,
      committedAt: (committedAt ?? "").trim() || null,
      subject:
        body
          .split("\n")
          .map((line) => line.trim())
          .find((line) => line.length > 0) ?? "",
      source: trailer !== null ? "kuro" : "plain",
    });
  }
  // `git log` is newest-first; reverse for true chronological order.
  return events.reverse();
}

/** True when a full commit hash equals or starts with a recorded short hash. */
export function commitHashesMatch(full: string, short: string): boolean {
  return full === short || full.startsWith(short) || short.startsWith(full);
}

/**
 * Net effect of a UNIFIED revert chain, applied strictly in the supplied
 * history order. A revert of a revert toggles the original Evolution back on,
 * regardless of whether each hop was Kuro's Undo or plain `git revert`.
 */
export function resolveRevertChain(
  events: readonly GitRevertEvent[],
  evolutionCommitHashes: readonly string[],
): {
  reverted: Set<string>;
  lastRevertByEvolution: Map<string, string>;
  touched: Set<string>;
} {
  const reverted = new Set<string>();
  const lastRevertByEvolution = new Map<string, string>();
  const touched = new Set<string>();
  const revertTargets = new Map<string, string>();
  const findEvolution = (target: string): string | undefined =>
    evolutionCommitHashes.find((hash) => commitHashesMatch(hash, target));
  const findRevertTarget = (target: string): string | undefined => {
    for (const [revert, original] of revertTargets) {
      if (commitHashesMatch(revert, target)) return original;
    }
    return undefined;
  };
  for (const event of events) {
    const direct = findEvolution(event.revertsCommit);
    const original = direct ?? findRevertTarget(event.revertsCommit);
    if (original === undefined) continue;
    touched.add(original);
    if (direct !== undefined || !reverted.has(original)) {
      reverted.add(original);
      lastRevertByEvolution.set(original, event.commitHash);
    } else {
      reverted.delete(original);
      lastRevertByEvolution.delete(original);
    }
    revertTargets.set(event.commitHash, original);
  }
  return { reverted, lastRevertByEvolution, touched };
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

/** True when `ancestor` is an ancestor of (or equal to) `descendant`. */
export async function gitIsAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  try {
    await git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

/** Every path one commit touched, in Git's own order. */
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
 * Runs a Git subcommand with a payload on stdin. `update-index --index-info`
 * reads index records from stdin, which `execFile` cannot supply without a
 * shell — and a shell would make a hand-authored path an injection vector.
 */
async function gitWithStdin(
  cwd: string,
  args: readonly string[],
  input: string,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd,
      env: gitEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(new GitCommandError(args, cwd, stderr, error));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve(stdout);
      else reject(new GitCommandError(args, cwd, stderr));
    });
    child.stdin.on("error", () => {
      // A Git that exits before reading stdin reports the real failure on
      // `close`; an EPIPE here must never mask it.
    });
    child.stdin.end(input, "utf8");
  });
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

function readExitCode(error: unknown): number | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "number" ? code : null;
  }
  return null;
}

function readStdout(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "stdout" in error &&
    typeof error.stdout === "string"
  ) {
    return error.stdout;
  }
  return "";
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
