import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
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

/**
 * Resolves a repo-relative untracked path without following a symlink at ANY
 * depth. Every segment is lstat-checked (intermediate segments must be real
 * directories, the leaf a real regular file) and the final realpath must remain
 * inside the worktree.
 */
async function resolveSafeFile(
  root: string,
  file: string,
): Promise<string | null> {
  const segments = file.split("/");
  let current = root;
  for (const [index, segment] of segments.entries()) {
    if (segment === "" || segment === "." || segment === "..") return null;
    current = path.join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (info === null || info.isSymbolicLink()) return null;
    if (index < segments.length - 1) {
      if (!info.isDirectory()) return null;
    } else if (!info.isFile()) {
      return null;
    }
  }
  const real = await realpath(current).catch(() => null);
  if (real === null || !isPathInside(real, root)) return null;
  return real;
}

/** Test seam: runs after open/fstat and before the post-open identity re-check. */
export interface UntrackedDiffOptions {
  beforeRead?: () => Promise<void> | void;
}

/**
 * Builds standard `new file` unified-diff blocks for untracked files by reading
 * them directly in Node. Every read is FD-bound: the path is walked without
 * symlinks, opened with `O_NOFOLLOW | O_NONBLOCK`, type/size are checked on the
 * open handle, the opened inode is re-verified against a fresh symlink-free
 * path walk, and only that handle is read. This closes the parent-directory
 * swap TOCTOU window: if the path now names a different inode (or an outside
 * symlink), zero bytes are read. FIFOs, binary files, capped files, and
 * diff-hostile paths are skipped; they still appear in `untrackedFiles`.
 */
export async function untrackedFilePatches(
  root: string,
  files: readonly string[],
  options: UntrackedDiffOptions = {},
): Promise<string> {
  const blocks: string[] = [];
  let remainingLines = MAX_UNTRACKED_TOTAL_LINES;
  let remainingBytes = MAX_UNTRACKED_TOTAL_BYTES;
  for (const file of files) {
    if (remainingLines <= 0 || remainingBytes <= 0) break;
    if (file.length === 0 || /[\s"\\]/.test(file)) continue;
    const safe = await resolveSafeFile(root, file);
    if (safe === null) continue;
    const handle = await open(
      safe,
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
      const afterSafe = await resolveSafeFile(root, file);
      const afterInfo =
        afterSafe === null ? null : await lstat(afterSafe).catch(() => null);
      if (
        afterInfo === null ||
        afterInfo.dev !== info.dev ||
        afterInfo.ino !== info.ino
      ) {
        continue;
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
