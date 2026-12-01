import { useState } from "react";
import { ArrowUp, Lock } from "lucide-react";
import type { MissionState } from "@kuro/core";
import { cn } from "../lib/cn";

const INFLIGHT: readonly MissionState[] = ["created", "planning", "executing"];

/**
 * The Mission composer. A Leader Session is only addressable when the Mission is
 * not already in flight (the Daemon refuses a second concurrent turn), so the
 * composer explains the real interaction channel instead of failing at submit.
 */
export function MissionComposer({
  state,
  pending,
  pendingPermissions,
  onSend,
}: {
  state: MissionState;
  pending: boolean;
  pendingPermissions: number;
  onSend: (message: string) => void;
}) {
  const [input, setInput] = useState("");
  const inflight = INFLIGHT.includes(state);

  const submit = (): void => {
    const trimmed = input.trim();
    if (trimmed.length === 0 || inflight || pending) return;
    onSend(trimmed);
    setInput("");
  };

  if (inflight) {
    return (
      <div
        data-testid="mission-composer-locked"
        className="mx-auto flex w-full max-w-[760px] items-center gap-2 rounded-xl border border-[#ECECE9] bg-[#FAFAF9] px-3.5 py-2.5 text-[11.5px] text-[#6E6E73]"
      >
        <Lock className="h-3.5 w-3.5 shrink-0 text-[#86868B]" />
        <span>
          Mission 正在运行：请批准 Dispatch Plan
          {pendingPermissions > 0
            ? `、处理 ${pendingPermissions} 个权限请求`
            : ""}
          ，或在 Squad 进度卡中打开 Worker 抽屉插话。
        </span>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-[760px]">
      <div className="rounded-2xl border border-[#DFDFDC] bg-white shadow-[0_2px_10px_rgba(0,0,0,0.03)] transition-all focus-within:border-[#B8B8B3]">
        <textarea
          rows={2}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          aria-label="Mission follow-up"
          placeholder="给 Leader Session 发送后续指令…"
          className="w-full resize-none bg-transparent px-4 pt-3 pb-1 text-[13px] leading-relaxed text-[#1D1D1F] placeholder-[#9A9AA0] focus:outline-none"
        />
        <div className="flex items-center justify-between px-3 pb-2.5 pt-1">
          <span className="text-[10.5px] text-[#9A9AA0]">
            后续指令会写入 Mission 的 canonical transcript 并保持 Harness 连续性
          </span>
          <button
            type="button"
            data-testid="mission-send"
            disabled={pending || input.trim().length === 0}
            onClick={submit}
            aria-label="发送后续指令"
            className={cn(
              "flex h-8 w-8 items-center justify-center rounded-xl transition-all",
              input.trim().length > 0 && !pending
                ? "bg-[#1D1D1F] text-white hover:bg-[#3A3A3D] active:scale-95"
                : "cursor-not-allowed bg-[#F0F0ED] text-[#AEAEB2]",
            )}
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
