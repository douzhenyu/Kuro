import { execFile, spawn } from "node:child_process";
import { devNull } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Thin, hermetic Git plumbing shared by every Daemon module: sanitized
 * environment, disabled hooks, literal pathspecs, and an explicit identity so a
 * fresh machine works offline.
 */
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
export const LITERAL_PATHSPECS = "--literal-pathspecs";

/** Kuro's fallback identity, used whenever a repository has none of its own. */
const KURO_IDENTITY_NAME = "Kuro";
const KURO_IDENTITY_EMAIL = "kuro@localhost";

/** Commits always use an explicit identity so fresh machines work offline. */
export const COMMIT_IDENTITY = [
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
export const DISABLED_HOOKS_PATH = `core.hooksPath=${devNull}`;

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

/**
 * Strips only the single line terminator Git ends a path with. A trailing space
 * is a meaningful part of a directory name and must never be trimmed away.
 */
export function stripLineTerminator(output: string): string {
  return output.replace(/\r?\n$/, "");
}

/** Splits `-z` output, which separates entries with — and ends on — a NUL. */
export function splitNulSeparated(output: string): string[] {
  return output.split("\0").filter((entry) => entry !== "");
}

/**
 * Runs a Git subcommand with a payload on stdin. `update-index --index-info`
 * reads index records from stdin, which `execFile` cannot supply without a
 * shell — and a shell would make a hand-authored path an injection vector.
 */
export async function gitWithStdin(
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
