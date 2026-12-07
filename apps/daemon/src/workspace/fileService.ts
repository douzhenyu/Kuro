import { constants as fsConstants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { DomainError } from "@kuro/core";
import type {
  WorkspaceBranchInfo,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceFileTree,
} from "@kuro/core";
import { git } from "../kernel/git/index.ts";
import { canonicalPath, isPathInside } from "../kernel/paths.ts";

/**
 * Read-only browsing of ONE Thread checkout (`control-plane.md` §8.2 inspector).
 *
 * Two operations answer "what is in this checkout" and "what does this file
 * say", plus the Project's branch list for the new-Thread form. Every path is
 * resolved against a canonical root and re-checked AFTER symlink expansion, so a
 * symlink can never be used to read a file outside the checkout the Thread owns.
 * Sizes are read with a bounded `read()` on an open handle: a multi-GB file is
 * never pulled into the Daemon's memory, only the prefix the client can use.
 */

/** A path that cannot name a file inside the checkout. */
export class InvalidWorkspacePathError extends DomainError {
  constructor(relativePath: string) {
    super(
      400,
      "invalid_workspace_path",
      `Not a checkout-relative file path: ${JSON.stringify(relativePath)}`,
    );
  }
}

/** The path is well formed but nothing (readable) lives there. */
export class WorkspaceFileNotFoundError extends DomainError {
  constructor(relativePath: string) {
    super(
      404,
      "workspace_file_not_found",
      `No such file in this checkout: ${JSON.stringify(relativePath)}`,
    );
  }
}

/**
 * Dependency and build directories are never browsed: they hold thousands of
 * files the user did not write, and listing them would swamp the tree.
 */
export const DEFAULT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-electron",
  ".next",
  "target",
  ".turbo",
  ".cache",
  "__pycache__",
]);

const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_BYTES = 128 * 1024;
/** A NUL byte in the first bytes is the industry-standard binary signal. */
const BINARY_PROBE_BYTES = 8192;

export interface ListWorkspaceFilesOptions {
  maxEntries?: number;
}

export interface ReadWorkspaceFileOptions {
  maxBytes?: number;
}

/** One resolved child of a directory, and whether the walk descends into it. */
interface WalkChild {
  entry: WorkspaceFileEntry;
  descend: boolean;
}

interface WalkState {
  root: string;
  maxEntries: number;
  entries: WorkspaceFileEntry[];
  truncated: boolean;
}

/**
 * Lists a checkout's files in tree order: depth-first, with each directory's
 * children sorted directories-before-files and then by name. Ignored dependency
 * directories are skipped, and so is every symlink whose real target leaves the
 * checkout.
 */
export async function listWorkspaceFiles(
  cwd: string,
  options: ListWorkspaceFilesOptions = {},
): Promise<WorkspaceFileTree> {
  const root = canonicalPath(cwd);
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const state: WalkState = { root, maxEntries, entries: [], truncated: false };
  await walkDirectory(state, root, "");
  return { root, truncated: state.truncated, entries: state.entries };
}

/** Adds one entry, or records truncation the moment the cap is reached. */
function push(state: WalkState, entry: WorkspaceFileEntry): boolean {
  if (state.entries.length >= state.maxEntries) {
    state.truncated = true;
    return false;
  }
  state.entries.push(entry);
  return true;
}

async function walkDirectory(
  state: WalkState,
  absoluteDir: string,
  relativeDir: string,
): Promise<void> {
  if (state.truncated) return;
  let dirents;
  try {
    dirents = await readdir(absoluteDir, { withFileTypes: true });
  } catch {
    // A directory that vanished (or is unreadable) is simply not browsable.
    return;
  }

  const children: WalkChild[] = [];
  for (const dirent of dirents) {
    const name = dirent.name;
    const absolute = path.join(absoluteDir, name);
    const relative = relativeDir.length === 0 ? name : `${relativeDir}/${name}`;

    // In a linked worktree `.git` is a FILE holding the real gitdir path, so the
    // name is skipped whatever the entry kind is: Git state is never user content.
    if (name === ".git") continue;

    if (dirent.isSymbolicLink()) {
      const entry = await symlinkedEntry(state.root, absolute, name, relative);
      // A symlinked directory is listed but never descended into: a link back
      // into its own parent would otherwise list the same subtree forever.
      if (entry !== null) children.push({ entry, descend: false });
      continue;
    }

    if (dirent.isDirectory()) {
      if (DEFAULT_IGNORED_DIRS.has(name)) continue;
      children.push({
        entry: { path: relative, name, kind: "dir" },
        descend: true,
      });
      continue;
    }

    if (!dirent.isFile()) continue;
    const info = await stat(absolute).catch(() => null);
    children.push({
      entry: {
        path: relative,
        name,
        kind: "file",
        ...(info !== null ? { sizeBytes: info.size } : {}),
      },
      descend: false,
    });
  }

  children.sort(compareChildren);
  for (const child of children) {
    if (!push(state, child.entry)) return;
    if (!child.descend) continue;
    await walkDirectory(
      state,
      path.join(absoluteDir, child.entry.name),
      child.entry.path,
    );
  }
}

/** Directories before files within one parent, then by name. */
function compareChildren(a: WalkChild, b: WalkChild): number {
  if (a.entry.kind !== b.entry.kind) return a.entry.kind === "dir" ? -1 : 1;
  if (a.entry.name === b.entry.name) return 0;
  return a.entry.name < b.entry.name ? -1 : 1;
}

/**
 * One symlink entry, or `null` when it dangles, escapes the checkout, or points
 * at something that is neither a file nor a directory.
 */
async function symlinkedEntry(
  root: string,
  absolute: string,
  name: string,
  relative: string,
): Promise<WorkspaceFileEntry | null> {
  const real = await realpath(absolute).catch(() => null);
  if (real === null) return null;
  // The realpath, not the link, is what must stay inside the checkout.
  if (!isPathInside(canonicalPath(real), root)) return null;
  const info = await stat(real).catch(() => null);
  if (info === null) return null;
  if (info.isDirectory()) return { path: relative, name, kind: "dir" };
  if (!info.isFile()) return null;
  return { path: relative, name, kind: "file", sizeBytes: info.size };
}

/**
 * Reads one checkout file. The returned prefix is bounded by `maxBytes`, and a
 * binary file answers with `content: ""` plus its true size instead of throwing:
 * the inspector can render a placeholder and let the user open it externally.
 */
export async function readWorkspaceFile(
  cwd: string,
  relativePath: string,
  options: ReadWorkspaceFileOptions = {},
): Promise<WorkspaceFileContent> {
  const normalizedPath = assertRelativePath(relativePath);
  const root = canonicalPath(cwd);
  const target = path.resolve(root, normalizedPath);
  // `canonicalPath` follows every symlink that exists, so a link pointing out of
  // the checkout is refused exactly like a `..` traversal.
  if (!isPathInside(canonicalPath(target), root)) {
    throw new InvalidWorkspacePathError(relativePath);
  }

  // Resolve the REAL file and re-check containment on it: opening the lexical
  // path would let a link created between the check and the open escape.
  const real = await realpath(target).catch(() => null);
  if (real === null) throw new WorkspaceFileNotFoundError(relativePath);
  const canonicalReal = canonicalPath(real);
  if (!isPathInside(canonicalReal, root)) {
    throw new InvalidWorkspacePathError(relativePath);
  }
  const info = await stat(canonicalReal).catch(() => null);
  if (info === null || !info.isFile()) {
    throw new WorkspaceFileNotFoundError(relativePath);
  }

  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const buffer = Buffer.alloc(maxBytes + 1);
  let bytesRead = 0;
  const handle = await open(
    canonicalReal,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
  );
  try {
    // `fstat` on the OPEN handle, not the earlier `stat`: only a regular file is
    // readable here, so a device/FIFO swapped in after the check cannot hang.
    const opened = await handle.stat();
    if (!opened.isFile()) throw new WorkspaceFileNotFoundError(relativePath);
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
  } finally {
    await handle.close();
  }

  const probeLength = Math.min(bytesRead, BINARY_PROBE_BYTES);
  for (let index = 0; index < probeLength; index += 1) {
    if (buffer[index] === 0) {
      return {
        path: normalizedPath,
        content: "",
        sizeBytes: info.size,
        truncated: false,
        binary: true,
      };
    }
  }

  const truncated = bytesRead > maxBytes;
  let content = buffer.subarray(0, Math.min(bytesRead, maxBytes)).toString("utf8");
  // The cut may land inside a multi-byte sequence; its replacement character is
  // an artifact of the read, not part of the file.
  if (truncated) content = content.replace(/\uFFFD+$/u, "");
  return {
    path: normalizedPath,
    content,
    sizeBytes: info.size,
    truncated,
    binary: false,
  };
}

/**
 * The Project's local branches, current one first. A repository with no commit
 * yet answers with its unborn branch name instead of failing.
 */
export async function listWorkspaceBranches(
  cwd: string,
): Promise<WorkspaceBranchInfo> {
  const current = await currentBranch(cwd);
  const listed = await git(cwd, ["branch", "--format=%(refname:short)"], {
    allowedExitCodes: [1, 128],
  }).catch(() => "");
  const names = [
    ...new Set(
      listed
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    ),
  ];
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const branches =
    names.includes(current) ? [current, ...names.filter((name) => name !== current)] : names;
  return { current, branches };
}

/** `detached`/`unborn` rather than a failure when Git has no branch to report. */
async function currentBranch(cwd: string): Promise<string> {
  try {
    const resolved = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (resolved.length > 0) return resolved === "HEAD" ? "detached" : resolved;
  } catch {
    // An unborn repository has no `HEAD` commit to resolve.
  }
  try {
    const symbolic = await git(cwd, ["symbolic-ref", "--short", "HEAD"]);
    if (symbolic.trim().length > 0) return symbolic.trim();
  } catch {
    // No symbolic ref either: Git cannot name a branch at all.
  }
  return "unborn";
}

/**
 * Refuses anything that is not a plain checkout-relative file name: empty or
 * blank, a NUL byte, a Windows-style escape, an absolute path, a `..` segment, or
 * any `.git` component (Git's own state is never a user file).
 */
function assertRelativePath(relativePath: string): string {
  if (relativePath.trim().length === 0) throw new InvalidWorkspacePathError(relativePath);
  if (relativePath.includes("\0")) throw new InvalidWorkspacePathError(relativePath);
  if (relativePath.includes("\\")) throw new InvalidWorkspacePathError(relativePath);
  if (path.isAbsolute(relativePath)) throw new InvalidWorkspacePathError(relativePath);
  if (/^[A-Za-z]:/.test(relativePath)) throw new InvalidWorkspacePathError(relativePath);
  const segments = relativePath
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0) throw new InvalidWorkspacePathError(relativePath);
  if (segments.includes("..")) throw new InvalidWorkspacePathError(relativePath);
  // Compared case-insensitively: a case-insensitive filesystem would otherwise
  // let `.GIT/config` reach Git's own state.
  if (segments.some((segment) => segment.toLowerCase() === ".git")) {
    throw new InvalidWorkspacePathError(relativePath);
  }
  return segments.join("/");
}
