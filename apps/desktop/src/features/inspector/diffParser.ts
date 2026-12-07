/**
 * A pure unified-diff parser for the Inspector's Patch view.
 *
 * `git diff` emits one `@@ -oldStart,oldCount +newStart,newCount @@` header per
 * hunk followed by lines prefixed ` `, `+`, or `-`. This module turns that text
 * into hunk rows with exact old/new line numbers, then re-pairs each `del` run
 * with the `add` run that follows it so the Split view can render two columns.
 *
 * No React, no DOM, no I/O: the Node test runner exercises the real parser.
 */

export interface DiffRow {
  kind: "ctx" | "add" | "del";
  /** The 1-based line number in the pre-image, or `null` for an added line. */
  oldLine: number | null;
  /** The 1-based line number in the post-image, or `null` for a removed line. */
  newLine: number | null;
  /** The line's content without its `+`/`-`/space prefix. */
  text: string;
  /**
   * The pre-image's last line has no trailing newline, as `git diff` says with a
   * `\ No newline at end of file` marker after the row (B#P2-7). Only present
   * when true, so a plain row stays byte-identical to what it was before.
   */
  oldNoNewline?: boolean;
  /** The post-image's last line has no trailing newline. */
  newNoNewline?: boolean;
}

export interface DiffHunk {
  /** The raw `@@ … @@` header line, kept verbatim for display. */
  header: string;
  oldStart: number;
  newStart: number;
  rows: DiffRow[];
}

export interface SplitDiffRow {
  left: DiffRow | null;
  right: DiffRow | null;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** File-section headers that mark the end of a (truncated) hunk body. */
const SECTION_HEADER = /^(?:diff --git |index |--- |\+\+\+ |Binary files )/;

const NO_NEWLINE = "\\ No newline at end of file";

function toInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Parses a unified patch into hunks.
 *
 * Everything before the first `@@` header is discarded, which is exactly what
 * `diff --git` / `index` / `---` / `+++` noise is. A `\ No newline at end of
 * file` marker attaches to the row above it (`oldNoNewline` for a `-` row,
 * `newNoNewline` for a `+` row, both for a context row) instead of being
 * dropped, so the UI can say which side lost its trailing newline. A patch with
 * no hunks — a binary file, a mode change, or an empty patch — yields `[]`.
 *
 * The header's declared old/new counts are the authoritative hunk boundary, so
 * a removed line whose content starts with `--` is never mistaken for a `---`
 * file header.
 */
export function parseUnifiedPatch(patch: string): DiffHunk[] {
  if (patch.length === 0) return [];
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;

  const markNoNewline = (row: DiffRow | undefined): void => {
    if (row === undefined) return;
    if (row.kind === "del") row.oldNoNewline = true;
    else if (row.kind === "add") row.newNoNewline = true;
    else {
      row.oldNoNewline = true;
      row.newNoNewline = true;
    }
  };

  for (const line of patch.split("\n")) {
    const header = HUNK_HEADER.exec(line);
    if (header !== null) {
      current = {
        header: line,
        oldStart: toInt(header[1], 0),
        newStart: toInt(header[3], 0),
        rows: [],
      };
      hunks.push(current);
      oldLine = current.oldStart;
      newLine = current.newStart;
      oldLeft = toInt(header[2], 1);
      newLeft = toInt(header[4], 1);
      continue;
    }

    if (current === null) continue;
    if (line === NO_NEWLINE) {
      markNoNewline(current.rows.at(-1));
      continue;
    }
    if (oldLeft <= 0 && newLeft <= 0) {
      current = null;
      continue;
    }
    if (line.length === 0) continue;

    const marker = line[0];
    const text = line.slice(1);
    if (marker === "+") {
      current.rows.push({ kind: "add", oldLine: null, newLine, text });
      newLine += 1;
      newLeft -= 1;
      continue;
    }
    if (marker === "-") {
      current.rows.push({ kind: "del", oldLine, newLine: null, text });
      oldLine += 1;
      oldLeft -= 1;
      continue;
    }
    if (marker === " ") {
      current.rows.push({ kind: "ctx", oldLine, newLine, text });
      oldLine += 1;
      newLine += 1;
      oldLeft -= 1;
      newLeft -= 1;
      continue;
    }
    // A truncated patch or stray prose is not part of the hunk body.
    if (SECTION_HEADER.test(line)) current = null;
  }

  return hunks;
}

/**
 * Pairs a hunk for the Split view.
 *
 * A context row appears on both sides. A `del` run is zipped index-by-index
 * with the `add` run that immediately follows it, and the shorter side is
 * padded with `null` so the two columns stay aligned.
 */
export function toSplitRows(hunk: DiffHunk): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let index = 0;
  const all = hunk.rows;

  while (index < all.length) {
    const row = all[index];
    if (row === undefined) break;

    if (row.kind === "ctx") {
      rows.push({ left: row, right: row });
      index += 1;
      continue;
    }

    if (row.kind === "add") {
      rows.push({ left: null, right: row });
      index += 1;
      continue;
    }

    const removed: DiffRow[] = [];
    while (index < all.length && all[index]?.kind === "del") {
      const next = all[index];
      if (next !== undefined) removed.push(next);
      index += 1;
    }
    const added: DiffRow[] = [];
    while (index < all.length && all[index]?.kind === "add") {
      const next = all[index];
      if (next !== undefined) added.push(next);
      index += 1;
    }

    const span = Math.max(removed.length, added.length);
    for (let offset = 0; offset < span; offset += 1) {
      rows.push({
        left: removed[offset] ?? null,
        right: added[offset] ?? null,
      });
    }
  }

  return rows;
}
