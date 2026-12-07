import { constants as fsConstants } from "node:fs";
import { lstat, open, readlink, unlink } from "node:fs/promises";
import path from "node:path";
import { DomainError } from "@kuro/core";
import type { DiffFileEntry, DiffFileStatus, WorkspaceDiff } from "@kuro/core";
import {
  DISABLED_HOOKS_PATH,
  LITERAL_PATHSPECS,
  git,
  gitHead,
  parseGitPorcelainZ,
  safeReadConfigArgs,
  splitNulSeparated,
} from "../kernel/git/index.ts";
import { canonicalPath, isPathInside } from "../kernel/paths.ts";

/**
 * Real-time workspace inspection (`control-plane.md` §1.1.4, §8.2 inspector).
 *
 * Two operations only, both scoped to ONE checkout the Daemon already owns:
 *
 * - `computeWorkspaceDiff` answers "what did this Thread change", with a unified
 *   patch per file so the Desktop never shells out to Git itself;
 * - `revertWorkspaceFile` discards one file's uncommitted change, which is the
 *   smallest safe unit of recovery (a whole-turn revert is a Checkpoint).
 *
 * Every Git call runs through the kernel wrapper, so a repository's diff config,
 * textconv filter, external diff driver, or hook can never change what the user
 * sees — or execute code — while a patch is being produced.
 */

/** A path that is not a safe repository-relative file name. */
export class InvalidDiffPathError extends DomainError {
  constructor(relativePath: string) {
    super(
      400,
      "invalid_diff_path",
      `Not a repository-relative file path: ${JSON.stringify(relativePath)}`,
    );
  }
}

/** Untracked files above this size are reported without a full patch. */
const MAX_UNTRACKED_PATCH_BYTES = 64 * 1024;

export interface ComputeWorkspaceDiffInput {
  cwd: string;
  /** The Thread's base commit, or `null` for a checkout with no baseline. */
  baseCommit: string | null;
}

export async function computeWorkspaceDiff(
  input: ComputeWorkspaceDiffInput,
): Promise<WorkspaceDiff> {
  const { cwd, baseCommit } = input;
  const branch = await currentBranch(cwd);
  const head = await gitHead(cwd);
  const hasCommits = baseCommit !== null && head !== null && head !== baseCommit;

  const configArgs = await safeReadConfigArgs(cwd);
  const statusOutput = await git(
    cwd,
    [...configArgs, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { trim: false },
  ).catch(() => "");
  const porcelain = parseGitPorcelainZ(statusOutput);
  const hasUncommitted = statusOutput.length > 0;

  const files: DiffFileEntry[] = [];
  const diffBase = baseCommit ?? (head === null ? null : "HEAD");
  if (diffBase !== null) {
    files.push(...(await trackedEntries(cwd, diffBase)));
  }
  files.push(...(await untrackedEntries(cwd, porcelain)));

  return { branch, baseCommit, hasUncommitted, hasCommits, files };
}

/**
 * Discards one file's uncommitted change.
 *
 * A tracked file is restored from `HEAD`; an untracked file is deleted. Both
 * paths validate the name first, so a caller can never turn a revert request into
 * a write outside the checkout it belongs to.
 */
export async function revertWorkspaceFile(
  cwd: string,
  relativePath: string,
): Promise<void> {
  assertRelativePath(relativePath);
  const root = canonicalPath(cwd);
  const resolved = path.resolve(cwd, relativePath);
  if (!isPathInside(resolved, root)) throw new InvalidDiffPathError(relativePath);

  const head = await gitHead(cwd);
  let tracked = false;
  if (head !== null) {
    const listed = await git(
      cwd,
      [LITERAL_PATHSPECS, "ls-tree", "-z", "--name-only", "HEAD", "--", relativePath],
      { trim: false },
    ).catch(() => "");
    tracked = splitNulSeparated(listed).length > 0;
  }

  if (tracked) {
    await git(cwd, [
      "-c",
      DISABLED_HOOKS_PATH,
      LITERAL_PATHSPECS,
      "checkout",
      "HEAD",
      "--",
      relativePath,
    ]);
    return;
  }

  // An untracked file is deleted only after proving its PARENT directory is the
  // checkout itself (or inside it): a symlinked directory cannot be used to
  // delete a file somewhere else on the host.
  const parent = canonicalPath(path.dirname(resolved));
  if (parent !== root && !isPathInside(parent, root)) {
    throw new InvalidDiffPathError(relativePath);
  }
  try {
    await unlink(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
}

/** `detached`/`unborn` rather than a failure when Git has no branch to report. */
async function currentBranch(cwd: string): Promise<string> {
  try {
    const resolved = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (resolved === "HEAD") return "detached";
    return resolved.length > 0 ? resolved : "unborn";
  } catch {
    return "unborn";
  }
}

interface NameStatusEntry {
  status: DiffFileStatus;
  path: string;
  oldPath: string | null;
}

/** Parses `git diff --name-status -z`, including rename/copy source pairs. */
function parseNameStatusZ(output: string): NameStatusEntry[] {
  const tokens = splitNulSeparated(output);
  const entries: NameStatusEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) break;
    const match = /^([ACDMRTUX])\d*$/.exec(token);
    if (match === null) continue;
    const letter = match[1] ?? "";
    const first = tokens[index + 1];
    if (first === undefined) break;
    index += 1;
    if (letter === "R" || letter === "C") {
      const second = tokens[index + 1];
      if (second === undefined) break;
      index += 1;
      entries.push({
        status: letter === "R" ? "renamed" : "added",
        path: second,
        oldPath: first,
      });
      continue;
    }
    entries.push({ status: statusFromLetter(letter), path: first, oldPath: null });
  }
  return entries;
}

function statusFromLetter(letter: string): DiffFileStatus {
  switch (letter) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "added";
    default:
      return "modified";
  }
}

async function trackedEntries(
  cwd: string,
  diffBase: string,
): Promise<DiffFileEntry[]> {
  const configArgs = await safeReadConfigArgs(cwd);
  const nameStatus = await git(
    cwd,
    [...configArgs, "diff", "--name-status", "-z", diffBase, "--"],
    { trim: false, allowedExitCodes: [128] },
  ).catch(() => "");
  const entries = parseNameStatusZ(nameStatus);

  const result: DiffFileEntry[] = [];
  for (const entry of entries) {
    const paths = entry.oldPath === null ? [entry.path] : [entry.oldPath, entry.path];
    const patch = await git(
      cwd,
      [
        ...configArgs,
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        diffBase,
        "--",
        ...paths,
      ],
      { trim: false, allowedExitCodes: [128] },
    ).catch(() => "");
    const counts = countPatchLines(patch);
    result.push({
      path: entry.path,
      status: entry.status,
      oldPath: entry.oldPath,
      additions: counts.additions,
      deletions: counts.deletions,
      patch,
    });
  }
  return result;
}

async function untrackedEntries(
  cwd: string,
  porcelain: ReturnType<typeof parseGitPorcelainZ>,
): Promise<DiffFileEntry[]> {
  const result: DiffFileEntry[] = [];
  for (const entry of porcelain) {
    if (entry.status !== "??") continue;
    result.push(await untrackedEntry(cwd, entry.path));
  }
  return result;
}

/**
 * One untracked entry.
 *
 * A symlink is NEVER followed: `readFile` would copy whatever it points at, which
 * may be a file outside the checkout (a host secret, a device, or a FIFO that
 * never ends). It is rendered as a one-line link diff instead. A regular file is
 * contained to the checkout's canonical root and read with a BOUNDED `read()` on
 * an open handle, so a multi-GB file is never pulled into memory.
 */
async function untrackedEntry(
  cwd: string,
  relativePath: string,
): Promise<DiffFileEntry> {
  const empty: DiffFileEntry = {
    path: relativePath,
    status: "untracked",
    additions: 0,
    deletions: 0,
    patch: "",
  };
  const absolute = path.join(cwd, relativePath);
  const info = await lstat(absolute).catch(() => null);
  if (info === null) return empty;

  if (info.isSymbolicLink()) {
    // The link TARGET is reported, never its content.
    const target = await readlink(absolute).catch(() => null);
    if (target === null) return empty;
    return {
      path: relativePath,
      status: "untracked",
      additions: 1,
      deletions: 0,
      patch: [
        "--- /dev/null",
        `+++ b/${relativePath}`,
        "@@ -0,0 +1 @@",
        `+symlink -> ${target}`,
      ].join("\n") + "\n",
    };
  }
  if (!info.isFile()) return empty;

  // A regular file can still sit behind a symlinked PARENT directory.
  const root = canonicalPath(cwd);
  const canonicalTarget = canonicalPath(absolute);
  if (!isPathInside(canonicalTarget, root)) return empty;

  const buffer = Buffer.alloc(MAX_UNTRACKED_PATCH_BYTES + 1);
  let bytesRead = 0;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    // Canonical path + `O_NOFOLLOW` closes the lstat/open race.
    handle = await open(
      canonicalTarget,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
    const opened = await handle.stat();
    if (!opened.isFile()) return empty;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
  } catch {
    return empty;
  } finally {
    await handle?.close().catch(() => undefined);
  }

  const truncated = bytesRead > MAX_UNTRACKED_PATCH_BYTES;
  const slice = buffer.subarray(0, Math.min(bytesRead, MAX_UNTRACKED_PATCH_BYTES));
  if (slice.includes(0)) {
    // Binary content has no meaningful unified diff.
    return {
      path: relativePath,
      status: "untracked",
      additions: 0,
      deletions: 0,
      patch: truncated
        ? `Binary file ${relativePath} added (truncated)\n`
        : `Binary file ${relativePath} added\n`,
    };
  }

  const text = slice.toString("utf8");
  const lines = text.split("\n");
  // A file that ends in a newline has no extra empty line.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const body = lines.map((line) => `+${line}`).join("\n");
  const patch = [
    "--- /dev/null",
    `+++ b/${relativePath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...(body.length > 0 ? [body] : []),
    ...(truncated ? ["[kuro: diff truncated at 64 KB]"] : []),
  ].join("\n");
  return {
    path: relativePath,
    status: "untracked",
    additions: lines.length,
    deletions: 0,
    patch: `${patch}\n`,
  };
}

/** Counts real `+`/`-` lines, ignoring the `+++`/`---` file headers. */
function countPatchLines(patch: string): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

/**
 * Refuses anything that is not a plain repository-relative file name: absolute
 * paths, `..` segments, a NUL byte, and every `.git` component (which holds Git's
 * own state, never a user file).
 */
function assertRelativePath(relativePath: string): void {
  if (relativePath.trim().length === 0) throw new InvalidDiffPathError(relativePath);
  if (relativePath.includes("\0")) throw new InvalidDiffPathError(relativePath);
  if (path.isAbsolute(relativePath)) throw new InvalidDiffPathError(relativePath);
  if (/^[A-Za-z]:[\\/]/.test(relativePath)) throw new InvalidDiffPathError(relativePath);
  const segments = relativePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) throw new InvalidDiffPathError(relativePath);
  if (segments.includes("..")) throw new InvalidDiffPathError(relativePath);
  if (segments.includes(".git")) throw new InvalidDiffPathError(relativePath);
}
