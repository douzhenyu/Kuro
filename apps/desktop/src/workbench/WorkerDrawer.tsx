import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Pause, Square, X } from "lucide-react";
import type {
  HarnessDescriptor,
  MissionDetail,
  MissionEvent,
  WorkerRunDiff,
} from "@kuro/core";
import { cn } from "../lib/cn";
import type { KuroApiClient } from "../lib/api";
import { isLiveWorkerRun, mergeMissionEvents } from "./missionStream";
import { DiffView } from "./DiffView";
import { SecondaryButton, SectionLabel } from "./ui";

interface DrawerTool {
  tool: string;
  label: string;
  status: string;
}

/**
 * The live Worker drawer: streaming output, the attempt's ChangeSet diff,
 * pause/cancel controls, and a live interjection input. Every control degrades
 * against `HarnessCapabilities` instead of pretending uniform support.
 */
export function WorkerDrawer({
  api,
  detail,
  liveEvents,
  workerRunId,
  harnesses,
  pending,
  onClose,
  onPause,
  onCancel,
  onInterject,
}: {
  api: KuroApiClient;
  detail: MissionDetail;
  liveEvents: readonly MissionEvent[];
  workerRunId: string;
  harnesses: readonly HarnessDescriptor[];
  pending: boolean;
  onClose: () => void;
  onPause: (workerRunId: string) => Promise<void>;
  onCancel: (workerRunId: string) => Promise<void>;
  onInterject: (workerRunId: string, message: string) => Promise<void>;
}) {
  const workerRun = detail.workerRuns.find((run) => run.id === workerRunId);
  const task = detail.tasks.find((entry) => entry.id === workerRun?.taskId);
  const harness = harnesses.find((entry) => entry.id === workerRun?.harnessId);
  const [diff, setDiff] = useState<WorkerRunDiff | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const outputRef = useRef<HTMLPreElement>(null);

  const { output, tools } = useMemo(() => {
    let text = "";
    const collected: DrawerTool[] = [];
    for (const event of mergeMissionEvents(detail, liveEvents)) {
      if (event.payload.workerRunId !== workerRunId) continue;
      if (event.type === "harness.output") {
        const chunk = event.payload.text;
        if (typeof chunk === "string") text += chunk;
      } else if (event.type === "harness.tool") {
        const tool = event.payload.tool;
        if (typeof tool === "string") {
          collected.push({
            tool,
            label:
              typeof event.payload.label === "string"
                ? event.payload.label
                : tool,
            status:
              typeof event.payload.status === "string"
                ? event.payload.status
                : "running",
          });
        }
      }
    }
    return { output: text, tools: collected };
  }, [detail, liveEvents, workerRunId]);

  useEffect(() => {
    const element = outputRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
  }, [output]);

  const live = workerRun !== undefined && isLiveWorkerRun(workerRun);

  useEffect(() => {
    let cancelled = false;
    setDiffError(null);
    const load = async (): Promise<void> => {
      try {
        const record = await api.getWorkerRunDiff(
          detail.mission.id,
          workerRunId,
        );
        if (!cancelled) {
          setDiff(record);
          // A successful poll always clears a previous transient error.
          setDiffError(null);
        }
      } catch (error) {
        if (!cancelled) {
          setDiffError(error instanceof Error ? error.message : String(error));
        }
      }
    };
    void load();
    // A running attempt's worktree changes continuously and a delivered attempt
    // starts answering from its ChangeSet, so the drawer refreshes the diff while
    // the Worker Run is live and once more when it settles.
    const timer =
      live && typeof window !== "undefined"
        ? window.setInterval(() => void load(), 1_500)
        : null;
    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [api, detail.mission.id, workerRunId, workerRun?.state, live]);
  const graceful = harness?.capabilities.gracefulCancel ?? false;
  const liveInterjection = harness?.capabilities.liveInterjection ?? false;

  const submitInterjection = async (): Promise<void> => {
    const trimmed = message.trim();
    if (trimmed.length === 0 || !live) return;
    await onInterject(workerRunId, trimmed);
    setMessage("");
  };

  if (workerRun === undefined) {
    return (
      <aside className="fixed inset-y-0 right-0 z-40 flex w-[520px] flex-col border-l border-[#ECECE9] bg-white shadow-2xl">
        <header className="flex items-center justify-between border-b border-[#F0F0ED] px-4 py-3">
          <SectionLabel>Worker Run</SectionLabel>
          <button type="button" onClick={onClose} aria-label="关闭 Worker 抽屉">
            <X className="h-4 w-4 text-[#86868B]" />
          </button>
        </header>
        <p className="px-4 py-6 text-[12px] text-[#86868B]">该 Worker Run 已不在 Mission 中。</p>
      </aside>
    );
  }

  return (
    <aside
      data-testid="worker-drawer"
      data-worker-run-id={workerRunId}
      className="fixed inset-y-0 right-0 z-40 flex w-[560px] max-w-[92vw] flex-col border-l border-[#ECECE9] bg-white shadow-2xl"
    >
      <header className="flex items-start justify-between gap-3 border-b border-[#F0F0ED] px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <SectionLabel>Worker Run</SectionLabel>
            <span
              data-worker-state={workerRun.state}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[10.5px] font-medium",
                live
                  ? "border-[#CDEBDF] bg-[#EFFAF5] text-[#047857]"
                  : "border-[#ECECE9] bg-[#F6F6F4] text-[#6E6E73]",
              )}
            >
              {workerRun.state}
            </span>
            <span className="text-[10.5px] text-[#9A9AA0]">
              第 {workerRun.attempt} 次尝试
            </span>
          </div>
          <p className="mt-1 truncate text-[12.5px] font-medium text-[#1D1D1F]">
            {task?.objective ?? "（Task 已归档）"}
          </p>
          <p className="mt-0.5 truncate font-mono text-[10.5px] text-[#86868B]">
            {workerRun.agentId} · {harness?.name ?? workerRun.harnessId} ·{" "}
            {workerRun.branch ?? "no branch"}
          </p>
        </div>
        <button type="button" onClick={onClose} aria-label="关闭 Worker 抽屉">
          <X className="h-4 w-4 text-[#86868B]" />
        </button>
      </header>

      <div className="flex items-center gap-2 border-b border-[#F0F0ED] px-4 py-2">
        <SecondaryButton
          testId="worker-pause"
          disabled={!live || !graceful || pending}
          onClick={() => void onPause(workerRunId)}
          className="text-[11.5px]"
        >
          <Pause className="h-3.5 w-3.5" />
          暂停
        </SecondaryButton>
        <SecondaryButton
          testId="worker-cancel"
          disabled={!live || pending}
          onClick={() => void onCancel(workerRunId)}
          className="text-[11.5px]"
        >
          <Square className="h-3.5 w-3.5" />
          取消
        </SecondaryButton>
        <span className="text-[10.5px] leading-snug text-[#9A9AA0]">
          {graceful
            ? "暂停在该 Harness 声明的安全点保留产出"
            : `${harness?.name ?? workerRun.harnessId} 未声明 gracefulCancel，因此不提供暂停`}
        </span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="border-b border-[#F0F0ED] px-4 py-2">
          <div className="flex items-center justify-between">
            <SectionLabel>流式输出</SectionLabel>
            <span className="text-[10.5px] text-[#9A9AA0]">
              {tools.length} 次工具调用
            </span>
          </div>
          {tools.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {tools.slice(-8).map((tool, index) => (
                <span
                  key={`${tool.tool}-${index}`}
                  className="rounded border border-[#EAEAE7] bg-[#FBFBFB] px-1.5 py-0.5 font-mono text-[10px] text-[#515155]"
                >
                  {tool.tool}
                </span>
              ))}
            </div>
          )}
        </div>
        <pre
          data-testid="worker-output"
          ref={outputRef}
          className="h-48 shrink-0 overflow-y-auto bg-[#FAFAF9] px-4 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-[#3A3A3D]"
        >
          {output.length > 0 ? output : "等待 Worker Run 输出…"}
        </pre>

        <div className="flex min-h-0 flex-1 flex-col border-t border-[#F0F0ED]">
          <div className="flex items-center justify-between px-4 py-2">
            <SectionLabel>Diff</SectionLabel>
            {diff !== null && diff.source !== "none" && (
              <span className="text-[10.5px] text-[#86868B]">
                {diff.source === "changeset" ? "ChangeSet" : "实时 worktree"} ·{" "}
                {diff.changedFiles.length} 文件
              </span>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
            {diffError !== null ? (
              <p className="text-[11.5px] text-[#B91C1C]">{diffError}</p>
            ) : diff === null ? (
              <p className="text-[11.5px] text-[#9A9AA0]">正在读取 Diff…</p>
            ) : diff.source === "none" ? (
              <p className="text-[11.5px] text-[#9A9AA0]">
                该 Worker Run 还没有可审阅的文件改动。
              </p>
            ) : (
              <div className="space-y-2">
                {diff.untrackedFiles.length > 0 && (
                  <div className="rounded-lg border border-[#F6E3C4] bg-[#FDF7EC] px-2.5 py-1.5">
                    <p className="text-[10.5px] font-medium text-[#B45309]">
                      未跟踪的新文件（二进制或超大文件仅在此列出）
                    </p>
                    <ul className="mt-0.5 space-y-0.5">
                      {diff.untrackedFiles.map((file) => (
                        <li
                          key={file}
                          className="font-mono text-[10px] text-[#8A5A12]"
                        >
                          {file}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <DiffView
                  patch={diff.patch}
                  emptyHint={
                    diff.untrackedFiles.length > 0
                      ? "只有未跟踪的新文件，暂无可渲染的文本 diff。"
                      : "该 Worker Run 还没有可审阅的文件改动。"
                  }
                />
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="border-t border-[#F0F0ED] px-4 py-3">
        <div className="flex items-center justify-between pb-1">
          <SectionLabel>实时插话</SectionLabel>
          <span className="text-[10.5px] text-[#9A9AA0]">
            {liveInterjection
              ? "该 Harness 支持实时插话"
              : "不支持实时插话，将按能力降级"}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <input
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void submitInterjection();
              }
            }}
            aria-label="向 Worker Run 插话"
            placeholder={
              live
                ? "插入一条指令，例如「只改 src/app.ts」"
                : "Worker Run 已结束，无法插话"
            }
            disabled={!live}
            className="flex-1 rounded-lg border border-[#E4E4E0] px-2.5 py-1.5 text-[12px] text-[#1D1D1F] placeholder-[#9A9AA0] focus:border-[#B8B8B3] focus:outline-none disabled:bg-[#FAFAF9]"
          />
          <button
            type="button"
            data-testid="worker-interject"
            disabled={!live || message.trim().length === 0 || pending}
            onClick={() => void submitInterjection()}
            aria-label="发送插话"
            className={cn(
              "flex h-8 w-8 items-center justify-center rounded-lg",
              live && message.trim().length > 0
                ? "bg-[#1D1D1F] text-white"
                : "cursor-not-allowed bg-[#F0F0ED] text-[#AEAEB2]",
            )}
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        </div>
      </div>
    </aside>
  );
}
