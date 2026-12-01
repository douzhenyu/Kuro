import { parseDiff, type FileData } from "react-diff-view";

export type PatchInspection =
  | { ok: true; files: FileData[] }
  | { ok: false; error: string };

const EMPTY_SHA1 = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const EMPTY_SHA256 =
  "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813";

/** A Git zero hash uses any abbreviation length (4..64). */
function isZeroHash(hash: string): boolean {
  return /^0{4,64}$/.test(hash);
}

/** A prefix (4..40 SHA-1 / 4..64 SHA-256) of a known empty-blob hash. */
function isEmptyBlobHash(hash: string): boolean {
  return (
    (hash.length >= 4 && hash.length <= 40 && EMPTY_SHA1.startsWith(hash)) ||
    (hash.length >= 4 && hash.length <= 64 && EMPTY_SHA256.startsWith(hash))
  );
}

/**
 * Raw `---`/`+++` headers append a TAB (never spaces) after a spaced path.
 * Strip exactly one trailing TAB and decode C-quoting; never trim spaces.
 */
export function decodeDiffPath(raw: string): string {
  const value = raw.endsWith("\t") ? raw.slice(0, -1) : raw;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return decodeCQuoted(value.slice(1, -1));
  }
  return value;
}

function decodeCQuoted(body: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let index = 0; index < body.length; ) {
    const character = body[index]!;
    if (character !== "\\") {
      // Iterate by CODE POINT: a surrogate pair (emoji) must be encoded once,
      // never as two replacement characters.
      const codePoint = body.codePointAt(index);
      const text =
        codePoint === undefined ? character : String.fromCodePoint(codePoint);
      bytes.push(...encoder.encode(text));
      index += text.length;
      continue;
    }
    const next = body[index + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      break;
    }
    index += 2;
    switch (next) {
      case "\\":
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      default:
        if (/[0-7]/.test(next)) {
          let octal = next;
          while (octal.length < 3 && /[0-7]/.test(body[index] ?? "")) {
            octal += body[index]!;
            index += 1;
          }
          bytes.push(Number.parseInt(octal, 8) & 0xff);
        } else {
          bytes.push(...encoder.encode(next));
        }
    }
  }
  return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
}

function readQuotedToken(
  text: string,
  start: number,
): { token: string; end: number } | null {
  if (text[start] !== '"') return null;
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    if (text[index] === '"') {
      return { token: text.slice(start, index + 1), end: index + 1 };
    }
    index += 1;
  }
  return null;
}

function stripDiffPrefix(path: string): string {
  if (path === "/dev/null") return path;
  return path.startsWith("a/") || path.startsWith("b/") ? path.slice(2) : path;
}

function markerPath(line: string, prefix: string): string {
  return stripDiffPrefix(decodeDiffPath(line.slice(prefix.length)));
}

/**
 * Paths from a `diff --git` header where both sides are identical (empty new or
 * deleted files, binary/mode-only blocks). A quoted header is scanned as two
 * proper C-quoted tokens; an unquoted header is `a/<P> b/<P>`, so the midpoint
 * is computed exactly instead of naively splitting on `" b/"` (a real path may
 * contain that sequence, e.g. `section b/summary.md`).
 */
function exactHeaderPaths(
  block: string,
): { oldPath: string; newPath: string } | null {
  const line = block.split("\n")[0] ?? "";
  if (!line.startsWith("diff --git ")) return null;
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const first = readQuotedToken(rest, 0);
    if (first === null) return null;
    let cursor = first.end;
    while (rest[cursor] === " ") cursor += 1;
    const second = readQuotedToken(rest, cursor);
    if (second === null) return null;
    return {
      oldPath: stripDiffPrefix(decodeDiffPath(first.token)),
      newPath: stripDiffPrefix(decodeDiffPath(second.token)),
    };
  }
  const mid = (rest.length - 5) / 2;
  if (!Number.isInteger(mid) || mid <= 0 || !rest.startsWith("a/")) {
    return null;
  }
  const path = rest.slice(2, 2 + mid);
  if (rest.slice(2 + mid, 5 + mid) !== " b/") return null;
  if (rest.slice(2, 2 + mid) !== rest.slice(5 + mid)) return null;
  return { oldPath: path, newPath: path };
}

/**
 * Authoritative old/new paths for one block. `---`/`+++` markers and
 * `rename`/`copy` lines are single-path lines and win outright; only blocks
 * without them fall back to the exact `diff --git` header.
 */
function blockPaths(
  block: string,
  file?: FileData,
): { oldPath: string; newPath: string } {
  const lines = block.split("\n");
  const oldLine = lines.find((line) => line.startsWith("--- "));
  const newLine = lines.find((line) => line.startsWith("+++ "));
  if (oldLine !== undefined && newLine !== undefined) {
    return {
      oldPath: markerPath(oldLine, "--- "),
      newPath: markerPath(newLine, "+++ "),
    };
  }
  const renameFrom = lines.find((line) => line.startsWith("rename from "));
  const renameTo = lines.find((line) => line.startsWith("rename to "));
  if (renameFrom !== undefined && renameTo !== undefined) {
    return {
      oldPath: decodeDiffPath(renameFrom.slice("rename from ".length)),
      newPath: decodeDiffPath(renameTo.slice("rename to ".length)),
    };
  }
  const copyFrom = lines.find((line) => line.startsWith("copy from "));
  const copyTo = lines.find((line) => line.startsWith("copy to "));
  if (copyFrom !== undefined && copyTo !== undefined) {
    return {
      oldPath: decodeDiffPath(copyFrom.slice("copy from ".length)),
      newPath: decodeDiffPath(copyTo.slice("copy to ".length)),
    };
  }
  const header = exactHeaderPaths(block);
  if (header !== null) return header;
  return {
    oldPath: file === undefined ? "" : decodeDiffPath(file.oldPath),
    newPath: file === undefined ? "" : decodeDiffPath(file.newPath),
  };
}

/** True when the block's index line is a zero hash plus an empty-blob hash. */
function isEmptyBlobIndex(block: string): boolean {
  for (const match of block.matchAll(/^index ([0-9a-f]+)\.\.([0-9a-f]+)$/gm)) {
    const oldHash = match[1]!;
    const newHash = match[2]!;
    if (
      (isZeroHash(oldHash) && isEmptyBlobHash(newHash)) ||
      (isEmptyBlobHash(oldHash) && isZeroHash(newHash))
    ) {
      return true;
    }
  }
  return false;
}

function hasIndexLine(body: readonly string[]): boolean {
  return body.some((line) => line.startsWith("index "));
}

function isBinaryBlock(body: readonly string[]): boolean {
  return body.some(
    (line) =>
      line.includes("Binary files") || line.includes("GIT binary patch"),
  );
}

function isModeOnlyBlock(body: readonly string[]): boolean {
  return (
    !hasIndexLine(body) &&
    body.some((line) => line.startsWith("old mode ")) &&
    body.some((line) => line.startsWith("new mode "))
  );
}

function isPureRenameCopyBlock(body: readonly string[]): boolean {
  const similarity = body.some(
    (line) => line.trim() === "similarity index 100%",
  );
  if (!similarity) return false;
  const rename =
    body.some((line) => line.startsWith("rename from ")) &&
    body.some((line) => line.startsWith("rename to "));
  const copy =
    body.some((line) => line.startsWith("copy from ")) &&
    body.some((line) => line.startsWith("copy to "));
  return rename || copy;
}

function diffBlocks(patch: string): string[] {
  const blocks: string[][] = [];
  let current: string[] | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (current !== null) blocks.push(current);
      current = [line];
    } else if (current !== null) {
      current.push(line);
    }
  }
  if (current !== null) blocks.push(current);
  return blocks.map((lines) => lines.join("\n"));
}

/** Declared counts from the hunk header itself (`@@ -a,b +c,d @@`). */
function declaredHunkCounts(content: string): {
  oldLines: number;
  newLines: number;
} | null {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(
    content.trim(),
  );
  if (match === null) return null;
  return {
    oldLines: match[2] === undefined ? 1 : Number(match[2]),
    newLines: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function hunkCounts(hunk: FileData["hunks"][number]): {
  oldLines: number;
  newLines: number;
} {
  let oldLines = 0;
  let newLines = 0;
  for (const change of hunk.changes) {
    if (change.type === "normal") {
      oldLines += 1;
      newLines += 1;
    } else if (change.type === "insert") {
      newLines += 1;
    } else {
      oldLines += 1;
    }
  }
  return { oldLines, newLines };
}

/** Mode and binary indicators per diff block, for the review UI. */
export interface DiffFileMetadata {
  oldMode: string | null;
  newMode: string | null;
  binary: boolean;
}

export function diffFileMetadata(patch: string): DiffFileMetadata[] {
  return diffBlocks(patch).map((block) => {
    const lines = block.split("\n");
    const oldMode =
      lines
        .find((line) => line.startsWith("old mode "))
        ?.slice("old mode ".length)
        .trim() ?? null;
    const newMode =
      lines
        .find((line) => line.startsWith("new mode "))
        ?.slice("new mode ".length)
        .trim() ?? null;
    return { oldMode, newMode, binary: isBinaryBlock(lines) };
  });
}

/** Display paths (decoded new path, or old for a deletion) per block. */
export function diffDisplayPaths(
  patch: string,
  files: readonly FileData[] = [],
): string[] {
  return diffBlocks(patch).map((block, index) => {
    const { oldPath, newPath } = blockPaths(block, files[index]);
    return newPath === "/dev/null" ? oldPath : newPath;
  });
}

/**
 * Parses a unified diff into renderable files and verifies it is COMPLETE. A
 * truncated or corrupted patch must never look like "no changes": acceptance is
 * only offered on a diff the human could actually review.
 */
export function inspectPatch(
  patch: string,
  expectedFiles?: readonly string[],
): PatchInspection {
  if (patch.trim().length === 0) {
    if (expectedFiles !== undefined && expectedFiles.length > 0) {
      return {
        ok: false,
        error: "交付包含文件，但没有可审阅的文本 diff。",
      };
    }
    return { ok: true, files: [] };
  }
  if (!/^diff --git /m.test(patch)) {
    return {
      ok: false,
      error: "不是标准 unified diff（缺少 diff --git 文件头）。",
    };
  }
  let files: FileData[];
  try {
    files = parseDiff(patch, { nearbySequences: "zip" });
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const blocks = diffBlocks(patch);
  if (files.length < blocks.length) {
    return {
      ok: false,
      error: `diff 声明了 ${blocks.length} 个文件，但只能解析出 ${files.length} 个（可能被截断）。`,
    };
  }
  for (const [index, block] of blocks.entries()) {
    const file = files[index];
    if (file === undefined) {
      return { ok: false, error: "diff 文件块无法与解析结果对应。" };
    }
    const blockPathValues = blockPaths(block, file);
    if (blockPathValues.oldPath === "" && blockPathValues.newPath === "") {
      return { ok: false, error: "diff 中的文件缺少可识别的路径。" };
    }
    const body = block
      .split("\n")
      .slice(1)
      .filter((line) => line.trim().length > 0);
    const hasHunkHeader = body.some((line) => line.startsWith("@@"));
    const hasFileMarkers = body.some(
      (line) => line.startsWith("--- ") || line.startsWith("+++ "),
    );
    if (file.hunks.length === 0) {
      if (hasHunkHeader) {
        return {
          ok: false,
          error: "diff 含有 hunk 头但无法解析出任何 hunk（可能被截断）。",
        };
      }
      if (body.length === 0) {
        return { ok: false, error: "diff 文件块只有头部，内容被截断。" };
      }
      // Any ---/+++ line promises content hunks; a hunk-less block is truncated.
      if (hasFileMarkers) {
        return {
          ok: false,
          error: "diff 文件块缺少 hunk（非空交付被截断）。",
        };
      }
      const legitimatelyHunkless =
        isEmptyBlobIndex(block) ||
        isBinaryBlock(body) ||
        isModeOnlyBlock(body) ||
        isPureRenameCopyBlock(body);
      if (!legitimatelyHunkless) {
        return {
          ok: false,
          error: "diff 文件块缺少 hunk，也没有可识别的元数据（可能被截断）。",
        };
      }
    }
    for (const hunk of file.hunks) {
      // `gitdiff-parser` coerces an explicit `,0` to 1, so the declared counts
      // must be read from the hunk header text, not from the parsed object.
      const declared = declaredHunkCounts(hunk.content);
      if (declared === null) {
        return {
          ok: false,
          error: `hunk 头无法识别：${hunk.content.split("\n")[0] ?? ""}`,
        };
      }
      const counts = hunkCounts(hunk);
      if (
        counts.oldLines !== declared.oldLines ||
        counts.newLines !== declared.newLines
      ) {
        return {
          ok: false,
          error: `hunk 行数与声明不符（声明 ${declared.oldLines}/${declared.newLines}，实际 ${counts.oldLines}/${counts.newLines}）。`,
        };
      }
    }
  }
  if (expectedFiles !== undefined && expectedFiles.length > 0) {
    const covered = new Set<string>();
    for (const [index, block] of blocks.entries()) {
      const paths = blockPaths(block, files[index]);
      for (const path of [paths.oldPath, paths.newPath]) {
        if (path !== "" && path !== "/dev/null") covered.add(path);
      }
    }
    const missing = expectedFiles.find((path) => !covered.has(path));
    if (missing !== undefined) {
      return {
        ok: false,
        error: `diff 缺少预期文件 ${missing}（交付不完整）。`,
      };
    }
  }
  return { ok: true, files };
}
