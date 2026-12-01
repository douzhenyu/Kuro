import { constants as fsConstants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "./paths.ts";

/**
 * Upper bounds for inlining untracked files into a review diff. The total byte
 * budget counts every byte READ, including files that are later skipped as
 * binary or line-capped, so one diff response can never read more than this.
 */
export const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
export const MAX_UNTRACKED_TOTAL_BYTES = 512 * 1024;
export const MAX_UNTRACKED_TOTAL_LINES = 20_000;
const UNTRACKED_READ_CHUNK_BYTES = 64 * 1024;
/** Atomically refuse symlinks on platforms that support O_NOFOLLOW. */
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
/** A FIFO must never block the open before its type can be checked. */
const NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

interface SafeFile {
  path: string;
  info: Awaited<ReturnType<typeof lstat>>;
}

/**
 * Resolves a repo-relative untracked path without following a symlink at ANY
 * depth. Every segment is lstat-checked (intermediate segments must be real
 * directories, the leaf a real regular file); the final realpath must remain
 * inside the canonical root. The returned Stats are the exact ones from this
 * walk, so the post-open identity check needs no second lstat.
 */
async function resolveSafeFile(
  root: string,
  file: string,
): Promise<SafeFile | null> {
  const segments = file.split("/");
  let current = root;
  let info: Awaited<ReturnType<typeof lstat>> | null = null;
  for (const [index, segment] of segments.entries()) {
    if (segment === "" || segment === "." || segment === "..") return null;
    current = path.join(current, segment);
    const currentInfo = await lstat(current).catch(() => null);
    if (currentInfo === null || currentInfo.isSymbolicLink()) return null;
    if (index < segments.length - 1) {
      if (!currentInfo.isDirectory()) return null;
    } else if (!currentInfo.isFile()) {
      return null;
    }
    info = currentInfo;
  }
  if (info === null) return null;
  const real = await realpath(current).catch(() => null);
  if (real === null || !isPathInside(real, root)) return null;
  return { path: real, info };
}

/** Test seam: runs after open/fstat and before the post-open identity re-check. */
export interface UntrackedDiffOptions {
  beforeRead?: () => Promise<void> | void;
}

/**
 * Builds standard `new file` unified-diff blocks for untracked files by reading
 * them directly in Node. This is DEFENCE IN DEPTH, not a sandbox: the Worker Run
 * and the Daemon run as the same OS user, so a determined process can still race
 * the filesystem. Node has no `openat(dirfd)` primitive, so the checks below
 * narrow rather than eliminate the race:
 *
 * - the canonical root is resolved once and every path segment is lstat-walked
 *   without following any symlink;
 * - the file is opened with `O_NOFOLLOW | O_NONBLOCK` (a FIFO cannot block);
 * - type/size are validated on the open FD;
 * - the opened inode is re-verified against a fresh symlink-free walk (and, on
 *   Linux, `/proc/self/fd/<fd>` must remain inside the canonical root) BEFORE a
 *   single byte is read;
 * - the read is bounded by per-file, line, and total-byte budgets.
 *
 * Symlinks, FIFOs, binary files, capped files, and diff-hostile paths are
 * skipped; they still appear in `untrackedFiles`.
 */
export async function untrackedFilePatches(
  root: string,
  files: readonly string[],
  options: UntrackedDiffOptions = {},
): Promise<string> {
  const canonicalRoot = await realpath(root).catch(() => null);
  if (canonicalRoot === null) return "";
  const blocks: string[] = [];
  let remainingLines = MAX_UNTRACKED_TOTAL_LINES;
  let remainingBytes = MAX_UNTRACKED_TOTAL_BYTES;
  for (const file of files) {
    if (remainingLines <= 0 || remainingBytes <= 0) break;
    if (file.length === 0 || /[\s"\\]/.test(file)) continue;
    const safe = await resolveSafeFile(canonicalRoot, file);
    if (safe === null) continue;
    const handle = await open(
      safe.path,
      fsConstants.O_RDONLY | NOFOLLOW | NONBLOCK,
    ).catch(() => null);
    if (handle === null) continue;
    try {
      const info = await handle.stat().catch(() => null);
      if (info === null || !info.isFile() || info.size === 0) continue;
      const limit = Math.min(MAX_UNTRACKED_FILE_BYTES, remainingBytes);
      if (info.size > limit) continue;
      // Re-walk the path and compare the opened FD's inode with the current
      // path's inode BEFORE reading: a parent directory swapped to a symlink (or
      // the file replaced) is detected here with zero bytes read.
      await options.beforeRead?.();
      const after = await resolveSafeFile(canonicalRoot, file);
      if (
        after === null ||
        after.info.dev !== info.dev ||
        after.info.ino !== info.ino
      ) {
        continue;
      }
      if (process.platform === "linux") {
        const descriptorPath = await readlink(
          `/proc/self/fd/${handle.fd}`,
        ).catch(() => null);
        if (
          descriptorPath === null ||
          !isPathInside(descriptorPath, canonicalRoot)
        ) {
          continue;
        }
      }
      const chunks: Buffer[] = [];
      let total = 0;
      // Read exactly the size observed on this FD: no over-read past the budget.
      while (total < info.size) {
        const chunk = Buffer.alloc(
          Math.min(UNTRACKED_READ_CHUNK_BYTES, info.size - total),
        );
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        chunks.push(chunk.subarray(0, bytesRead));
        total += bytesRead;
      }
      if (total === 0) continue;
      // EVERY byte read counts against the global budget, even if this file is
      // skipped as binary or over the per-file/line caps.
      remainingBytes = Math.max(0, remainingBytes - total);
      const buffer = Buffer.concat(chunks, total);
      if (buffer.subarray(0, 8000).includes(0)) continue;
      const lines = buffer.toString("utf8").split("\n");
      if (lines[lines.length - 1] === "") lines.pop();
      const shown = lines.slice(0, Math.max(0, remainingLines));
      if (shown.length === 0) continue;
      remainingLines -= shown.length;
      blocks.push(
        [
          `diff --git a/${file} b/${file}`,
          "new file mode 100644",
          "--- /dev/null",
          `+++ b/${file}`,
          `@@ -0,0 +1,${shown.length} @@`,
          ...shown.map((line) => `+${line}`),
          "",
        ].join("\n"),
      );
    } finally {
      await handle.close().catch(() => {
        // The read outcome is authoritative; a close failure changes nothing.
      });
    }
  }
  return blocks.join("");
}
