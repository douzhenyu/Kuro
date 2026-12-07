import { useState } from "react";
import type { CheckpointTimelinePayload } from "@kuro/core";
import { GitCommitHorizontal, RotateCcw } from "lucide-react";
import { shortSha } from "./parts";

/** A Turn checkpoint divider with one-click restore. */
export function CheckpointCard({
  payload,
  onRestoreCheckpoint,
}: {
  payload: CheckpointTimelinePayload;
  onRestoreCheckpoint(checkpointId: string): void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-2 py-1 text-[10.5px] text-[#9A9AA0]">
      <span className="h-px flex-1 bg-[#E7E7EA]" />
      <GitCommitHorizontal size={11} />
      <span>checkpoint {shortSha(payload.headCommit)}</span>
      <span>· {payload.filesChanged} file(s)</span>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void Promise.resolve(onRestoreCheckpoint(payload.checkpointId)).finally(
            () => setBusy(false),
          );
        }}
        className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[#3A3A40] hover:bg-[#F2F2F4] disabled:opacity-50"
      >
        <RotateCcw size={10} /> Restore
      </button>
      <span className="h-px flex-1 bg-[#E7E7EA]" />
    </div>
  );
}
