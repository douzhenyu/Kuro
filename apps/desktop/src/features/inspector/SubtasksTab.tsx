import type { SubtaskRecord } from "@kuro/core";
import { shortId } from "../../lib/subtaskView";
import { groupSubtasksByBatch, type SubtaskBatchGroup } from "./subtaskGroups";
import { SubtaskRecordCard } from "./SubtaskRecordCard";

/**
 * The Inspector's `subtasks` tab: one card per `delegate` batch, newest first.
 *
 * The daemon already streams every state change as `subtask.updated`, so this
 * reads the store's `detail.subtasks` and groups it — no fetching, no polling.
 * Cancel is the only write, and it cancels ONE sub-task, never the whole batch.
 */
export interface SubtasksTabProps {
  subtasks: readonly SubtaskRecord[];
  onCancelSubtask(subtaskId: string): void | Promise<void>;
}

function counts(group: SubtaskBatchGroup): string {
  const parts = [`${group.done}/${group.total} done`];
  if (group.running > 0) parts.push(`${group.running} running`);
  if (group.queued > 0) parts.push(`${group.queued} queued`);
  if (group.failed > 0) parts.push(`${group.failed} failed`);
  if (group.cancelled > 0) parts.push(`${group.cancelled} cancelled`);
  return parts.join(" · ");
}

function BatchHeader({ group }: { group: SubtaskBatchGroup }) {
  const percent = group.total === 0 ? 0 : Math.round((group.done / group.total) * 100);
  return (
    <div className="mb-1">
      <div className="flex items-center gap-1.5">
        <span className="font-mono text-[10.5px] text-[#6F6F76]">
          {shortId(group.batchId)}
        </span>
        <span className="text-[10px] text-[#9A9AA0]">{counts(group)}</span>
        {group.active === 0 && (
          <span className="ml-auto text-[10px] text-[#9A9AA0]">settled</span>
        )}
      </div>
      <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-[#EFEFF2]">
        <div
          className="h-1 rounded-full bg-[#2E9E5B] transition-[width]"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

export function SubtasksTab({ subtasks, onCancelSubtask }: SubtasksTabProps) {
  if (subtasks.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-[#E1E1E5] px-3 py-6 text-center text-[11.5px] leading-relaxed text-[#9A9AA0]">
        这个 Thread 还没有子 Agent。`delegate` 派生的 Sub-agent
        会出现在这里，带实时状态、写入范围、产物，以及一键取消。
      </p>
    );
  }
  return (
    <div className="space-y-3">
      {groupSubtasksByBatch(subtasks).map((group) => (
        <section key={group.batchId}>
          <BatchHeader group={group} />
          <div className="space-y-1.5">
            {group.subtasks.map((subtask) => (
              <SubtaskRecordCard
                key={subtask.id}
                subtask={subtask}
                onCancel={onCancelSubtask}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
