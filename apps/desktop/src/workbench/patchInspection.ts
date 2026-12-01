import { parseDiff, type FileData } from "react-diff-view";

export type PatchInspection =
  | { ok: true; files: FileData[] }
  | { ok: false; error: string };

/** Metadata-only Git blocks that legitimately carry no `@@` hunks. */
const METADATA_ONLY_MARKERS = [
  "Binary files",
  "GIT binary patch",
  "old mode",
  "new mode",
  "similarity index",
  "rename from",
  "rename to",
  "copy from",
  "copy to",
  "deleted file mode",
  "new file mode",
];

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
    if (file.oldPath === "" && file.newPath === "") {
      return { ok: false, error: "diff 中的文件缺少可识别的路径。" };
    }
    const body = block
      .split("\n")
      .slice(1)
      .filter((line) => line.trim().length > 0);
    const hasHunkHeader = body.some((line) => line.startsWith("@@"));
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
      if (!body.some((line) => METADATA_ONLY_MARKERS.some((m) => line.includes(m)))) {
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
    for (const file of files) {
      if (file.oldPath !== "" && file.oldPath !== "/dev/null") {
        covered.add(file.oldPath);
      }
      if (file.newPath !== "" && file.newPath !== "/dev/null") {
        covered.add(file.newPath);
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
