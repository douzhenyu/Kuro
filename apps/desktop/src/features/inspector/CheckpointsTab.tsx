import type { CheckpointRecord } from "@kuro/core";
import { RotateCcw } from "lucide-react";

/** Turn-level snapshots, newest first, each restorable in one click. */
export function CheckpointsTab({
  checkpoints,
  busy,
  onRestore,
}: {
  checkpoints: CheckpointRecord[];
  busy: boolean;
  onRestore(checkpointId: string): void;
}) {
  if (checkpoints.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-[#E1E1E5] px-3 py-6 text-center text-[11.5px] text-[#9A9AA0]">
        还没有 Turn Checkpoint。完成一个 Turn 后会自动生成可回退快照。
      </p>
    );
  }
  return (
    <div className="space-y-1.5">
      {[...checkpoints]
        .sort((left, right) => (left.createdAt < right.createdAt ? 1 : -1))
        .map((checkpoint) => (
          <div
            key={checkpoint.id}
            className="flex items-center gap-2 rounded-lg border border-[#E7E7EA] bg-white px-2 py-1.5"
          >
            <div className="min-w-0">
              <p className="font-mono text-[11px]">{checkpoint.headCommit.slice(0, 7)}</p>
              <p className="text-[10px] text-[#9A9AA0]">
                {checkpoint.filesChanged} file(s) ·{" "}
                {new Date(checkpoint.createdAt).toLocaleString()}
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => onRestore(checkpoint.id)}
              className="ml-auto flex items-center gap-1 rounded-md border border-[#E7E7EA] px-2 py-1 text-[11px] text-[#3A3A40] hover:bg-[#F5F5F7] disabled:opacity-50"
            >
              <RotateCcw size={11} /> Restore
            </button>
          </div>
        ))}
    </div>
  );
}
