import type { HabitDocument, ProjectNoteDocument } from "@kuro/core";
import { KuroApiError, type KuroApiClient } from "../lib/api";

/**
 * Live-Daemon helpers shared by HomeRepoView and its tests. They carry the
 * revision the UI rendered, so a stale lock toggle is refused by the Daemon
 * instead of overwriting a newer edit.
 */

export async function toggleHabitLock(
  api: KuroApiClient,
  habit: HabitDocument,
): Promise<HabitDocument> {
  return api.setHabitLocked(habit.id, !habit.locked, habit.revision);
}

export async function toggleProjectNoteLock(
  api: KuroApiClient,
  note: ProjectNoteDocument,
): Promise<ProjectNoteDocument> {
  return api.setProjectNoteLocked(
    note.projectId,
    note.id,
    !note.locked,
    note.revision,
  );
}

export function projectNoteSelectionId(
  note: Pick<ProjectNoteDocument, "projectId" | "id">,
): string {
  return `${note.projectId}::${note.id}`;
}

/** Clear, actionable copy for the two optimistic-concurrency failures. */
export function describeHomeRepoError(cause: unknown): string {
  if (cause instanceof KuroApiError) {
    if (cause.code === "document_conflict") {
      return "该文档已在你读取后被修改（revision 过期）。请刷新后重试；Kuro 没有写入任何内容。";
    }
    if (cause.code === "document_dirty") {
      return "该文档在磁盘上有未提交的修改，Kuro 不会把这些修改卷进锁定提交。请先提交或撤销后再切换锁定。";
    }
    return `${cause.code} (${cause.status}): ${cause.message}`;
  }
  return cause instanceof Error ? cause.message : String(cause);
}

/** A Markdown document split around its YAML frontmatter for the preview pane. */
export interface MarkdownPreviewParts {
  /** The YAML between the fences (without the fences), or `null`. */
  frontmatter: string | null;
  /** The Markdown body, verbatim. */
  body: string;
}

const PREVIEW_FENCES = new Set(["---", "---yaml"]);

function isPreviewFence(line: string): boolean {
  return PREVIEW_FENCES.has(line.replace(/[ \t]+$/, ""));
}

/**
 * Splits a Home Repo document for the Preview tab. It accepts the same optional
 * BOM and trailing fence whitespace the Daemon's writer preserves, so Preview
 * and Source always describe the same bytes.
 */
export function splitMarkdownPreview(markdown: string): MarkdownPreviewParts {
  const content = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const firstBreak = content.indexOf("\n");
  if (firstBreak === -1) return { frontmatter: null, body: content };
  const opening = content.slice(0, firstBreak).replace(/\r$/, "");
  if (!isPreviewFence(opening)) return { frontmatter: null, body: content };
  let position = firstBreak + 1;
  while (position <= content.length) {
    const nextBreak = content.indexOf("\n", position);
    const lineEnd = nextBreak === -1 ? content.length : nextBreak;
    const line = content.slice(position, lineEnd).replace(/\r$/, "");
    if (isPreviewFence(line)) {
      return {
        frontmatter: content.slice(firstBreak + 1, position).trimEnd(),
        body: content.slice(nextBreak === -1 ? content.length : nextBreak + 1),
      };
    }
    if (nextBreak === -1) break;
    position = nextBreak + 1;
  }
  return { frontmatter: null, body: content };
}

/** One `key: value` line of the frontmatter summary. */
export interface FrontmatterEntry {
  key: string;
  value: string;
}

/**
 * A deliberately tiny, display-only reader for the frontmatter summary. It is
 * never used for validation (the Daemon owns that); it only turns the top-level
 * `key: value` lines into readable metadata chips.
 */
export function frontmatterEntries(frontmatter: string | null): FrontmatterEntry[] {
  if (frontmatter === null) return [];
  const entries: FrontmatterEntry[] = [];
  for (const line of frontmatter.split(/\r?\n/)) {
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
    if (line.startsWith(" ") || line.startsWith("\t")) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    entries.push({
      key: line.slice(0, separator).trim(),
      value: line.slice(separator + 1).trim(),
    });
  }
  return entries;
}
