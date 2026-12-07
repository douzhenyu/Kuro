import { useState } from "react";
import type { SubtaskRecord } from "@kuro/core";
import { Loader2, X } from "lucide-react";
import { cn } from "../../lib/cn";
import { Pills } from "../thread/timeline/parts";
import { SUBTASK_TONE, isCancellable } from "../../lib/subtaskView";

/** One stored `SubtaskRecord` as the Inspector shows it: dense, no chrome. */
export interface SubtaskRecordCardProps {
  subtask: SubtaskRecord;
  onCancel(subtaskId: string): void | Promise<void>;
}

export function SubtaskRecordCard({ subtask, onCancel }: SubtaskRecordCardProps) {
  const [busy, setBusy] = useState(false);
  const tone = SUBTASK_TONE[subtask.state];
  const cancellable = isCancellable(subtask.state);

  return (
    <div className="rounded-lg border border-[#E7E7EA] bg-white px-2.5 py-2">
      <div className="flex items-center gap-1.5">
        <span
          className={cn(
            "flex items-center gap-1 rounded border px-1 py-px text-[10px] font-medium",
            tone.badge,
          )}
        >
          {subtask.state === "running" ? (
            <Loader2 size={9} className="animate-spin" />
          ) : (
            <span className={cn("h-1.5 w-1.5 rounded-full", tone.dot)} />
          )}
          {subtask.state}
        </span>
        <span className="truncate text-[11.5px] font-medium">{subtask.agentLabel}</span>
        <span className="font-mono text-[10px] text-[#9A9AA0]">{subtask.harnessId}</span>
        {cancellable && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void Promise.resolve(onCancel(subtask.id)).finally(() =>
                setBusy(false),
              );
            }}
            title="Cancel this sub-task"
            className="ml-auto flex items-center gap-0.5 rounded border border-[#E7E7EA] px-1 py-px text-[10px] text-[#6F6F76] hover:border-[#F0C6C6] hover:text-[#8A1F1F] disabled:opacity-50"
          >
            {busy ? <Loader2 size={9} className="animate-spin" /> : <X size={9} />}
            Cancel
          </button>
        )}
      </div>

      <p className="mt-1 whitespace-pre-wrap text-[11px] leading-relaxed text-[#4A4A50]">
        {subtask.objective}
      </p>
      {subtask.outcome?.summary ? (
        <p className="mt-1 whitespace-pre-wrap text-[11px] leading-relaxed text-[#3A3A40]">
          {subtask.outcome.summary}
        </p>
      ) : null}
      <div className="mt-1 space-y-1">
        <Pills label="writes" items={subtask.writeScope} mono />
        <Pills label="artifacts" items={subtask.outcome?.artifacts ?? []} mono />
        {(subtask.outcome?.decisions ?? []).length > 0 && (
          <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-[#4A4A50]">
            {(subtask.outcome?.decisions ?? []).map((decision, index) => (
              <li key={`${index}:${decision}`}>{decision}</li>
            ))}
          </ul>
        )}
        {subtask.outcome?.verification ? (
          <p className="text-[10.5px] text-[#2E7D4F]">
            verify: {subtask.outcome.verification}
          </p>
        ) : null}
        {subtask.outcome?.commit ? (
          <p className="font-mono text-[10px] text-[#9A9AA0]">
            commit {subtask.outcome.commit.slice(0, 7)}
          </p>
        ) : null}
        {subtask.error ? (
          <p className="rounded bg-[#FFF7F7] px-1.5 py-1 text-[10.5px] text-[#8A1F1F]">
            {subtask.error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
