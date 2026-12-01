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
