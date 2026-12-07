import type { RealtimeConnectionStatus } from "../../client/wsClient";

/**
 * The middle pane before any Thread is selected.
 *
 * It answers the only two questions worth answering here: what do I do next, and
 * is the Daemon actually reachable?
 */
export interface WorkbenchEmptyStateProps {
  projectCount: number;
  connectionStatus: RealtimeConnectionStatus;
  onNewThread(): void;
}

export function WorkbenchEmptyState({
  projectCount,
  connectionStatus,
  onNewThread,
}: WorkbenchEmptyStateProps) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="max-w-md text-center">
        <p className="text-[13px] font-medium">Kuro 统一 Agent 控制面</p>
        <p className="mt-1.5 text-[11.5px] leading-relaxed text-[#9A9AA0]">
          {projectCount === 0
            ? "先注册一个本地 Git 仓库，然后在左侧创建 Thread。"
            : "从左侧选择一个 Thread，或为项目创建新的 Thread。"}
        </p>
        {projectCount > 0 && (
          <button
            type="button"
            onClick={onNewThread}
            className="mt-3 rounded-md bg-[#1D1D1F] px-3 py-1 text-[11.5px] text-white hover:bg-black"
          >
            New Thread
          </button>
        )}
        {connectionStatus !== "connected" && (
          <p className="mt-2 text-[11px] text-[#B45309]">
            Daemon 实时连接：{connectionStatus}。可在左下角设置中查看 Harness
            与解锁 control token。
          </p>
        )}
      </div>
    </div>
  );
}
