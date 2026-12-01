import { useState } from "react";
import {
  ExternalLink,
  GitBranch,
  GitMerge,
  Monitor,
  Terminal,
  Wand2,
} from "lucide-react";
import type { MissionAcceptanceView, MissionIntegrationDiff } from "@kuro/core";
import { DiffView } from "./DiffView";
import { Card, PrimaryButton, SecondaryButton, SectionLabel } from "./ui";

const STRATEGY_LABELS: Record<string, string> = {
  merge: "合并到主分支",
  keep_branch: "保留分支",
  pr_handoff: "PR 交接",
  polish: "继续打磨",
};

/**
 * The final Acceptance Boundary (ADR-0011): the human sees the integrated diff,
 * can open the Integration worktree externally, and chooses between a safe merge
 * and an honest keep-branch/PR handoff when the primary checkout is dirty.
 */
export function AcceptancePanel({
  acceptance,
  diff,
  pending,
  onAccept,
  onPolish,
  onOpenExternally,
}: {
  acceptance: MissionAcceptanceView;
  diff: MissionIntegrationDiff | null;
  pending: boolean;
  onAccept: (strategy: "merge" | "keep_branch" | "pr_handoff") => void;
  onPolish: (message: string) => void;
  onOpenExternally: (target: "editor" | "terminal") => void;
}) {
  const [polish, setPolish] = useState("");
  const [copied, setCopied] = useState(false);
  const can = (action: string) => acceptance.availableActions.includes(
    action as MissionAcceptanceView["availableActions"][number],
  );
  const path = acceptance.integrationWorktreePath;

  const copyPath = async (): Promise<void> => {
    if (path === null) return;
    // The path is always visible on the button itself, so a browser without
    // the Clipboard API still gets a usable fallback instead of a false "copied".
    if (navigator.clipboard === undefined) {
      setCopied(false);
      return;
    }
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Card testId="acceptance-panel" className="overflow-hidden border-[#DCE7FB]">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7EEFB] bg-[#F5F8FE] px-3.5 py-2">
        <div className="flex items-center gap-2">
          <GitMerge className="h-3.5 w-3.5 text-[#1D4ED8]" />
          <SectionLabel>Acceptance Boundary</SectionLabel>
          {acceptance.integrationBranch !== null && (
            <span className="inline-flex items-center gap-1 rounded bg-white px-1.5 py-0.5 font-mono text-[10px] text-[#3A3A3D]">
              <GitBranch className="h-2.5 w-2.5" />
              {acceptance.integrationBranch}
            </span>
          )}
        </div>
        <span className="text-[10.5px] text-[#86868B]">
          {acceptance.changedFiles.length} 个文件已集成
        </span>
      </header>

      <div className="space-y-3 px-3.5 py-3">
        {acceptance.crossMissionOverlaps.length > 0 && (
          <div className="rounded-lg border border-[#F6E3C4] bg-[#FDF7EC] px-2.5 py-2">
            <p className="text-[11px] font-medium text-[#B45309]">
              同一 Project 的其它 Mission 也改动了这些文件：
            </p>
            <ul className="mt-1 space-y-0.5">
              {acceptance.crossMissionOverlaps.map((overlap) => (
                <li
                  key={`${overlap.missionId}-${overlap.path}`}
                  className="font-mono text-[10.5px] text-[#8A5A12]"
                >
                  {overlap.path} · Mission {overlap.missionId}
                </li>
              ))}
            </ul>
          </div>
        )}

        {acceptance.changedFiles.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {acceptance.changedFiles.map((file) => (
              <span
                key={file}
                className="rounded border border-[#EAEAE7] bg-[#FBFBFB] px-1.5 py-0.5 font-mono text-[10px] text-[#515155]"
              >
                {file}
              </span>
            ))}
          </div>
        )}

        <div className="max-h-[360px] overflow-y-auto">
          {diff === null ? (
            <p className="text-[11.5px] text-[#9A9AA0]">
              {acceptance.integrationState === "merged"
                ? "Integration Diff 不可用：该 worktree 已被回收或无法读取。"
                : "正在等待 Integration Branch 的整合 Diff…"}
            </p>
          ) : (
            <DiffView patch={diff.patch} emptyHint="Integration Branch 没有文本差异。" />
          )}
        </div>

        {acceptance.blockedReasons.length > 0 && (
          <ul className="space-y-0.5 rounded-lg border border-[#F0F0ED] bg-[#FAFAF9] px-2.5 py-2">
            {acceptance.blockedReasons.map((reason) => (
              <li key={reason} className="text-[11px] text-[#86868B]">
                · {reason}
              </li>
            ))}
          </ul>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <PrimaryButton
            testId="acceptance-merge"
            disabled={!can("merge") || pending}
            onClick={() => onAccept("merge")}
          >
            <GitMerge className="h-3.5 w-3.5" />
            安全合并
          </PrimaryButton>
          <SecondaryButton
            testId="acceptance-keep-branch"
            disabled={!can("keep_branch") || pending}
            onClick={() => onAccept("keep_branch")}
          >
            <GitBranch className="h-3.5 w-3.5" />
            保留分支
          </SecondaryButton>
          <SecondaryButton
            testId="acceptance-pr"
            disabled={!can("pr_handoff") || pending}
            onClick={() => onAccept("pr_handoff")}
          >
            <ExternalLink className="h-3.5 w-3.5" />
            PR 交接
          </SecondaryButton>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-[#F0F0ED] pt-2.5">
          <span className="text-[10.5px] text-[#86868B]">在外部打开：</span>
          <SecondaryButton
            testId="acceptance-open-editor"
            disabled={path === null || pending}
            onClick={() => onOpenExternally("editor")}
            className="text-[11.5px]"
          >
            <Monitor className="h-3.5 w-3.5" />
            编辑器
          </SecondaryButton>
          <SecondaryButton
            testId="acceptance-open-terminal"
            disabled={path === null || pending}
            onClick={() => onOpenExternally("terminal")}
            className="text-[11.5px]"
          >
            <Terminal className="h-3.5 w-3.5" />
            终端
          </SecondaryButton>
          {path !== null && (
            <button
              type="button"
              onClick={() => void copyPath()}
              title="复制 Integration worktree 路径"
              className="max-w-[280px] truncate rounded border border-[#EAEAE7] bg-[#FBFBFB] px-1.5 py-0.5 font-mono text-[10px] text-[#515155] hover:bg-[#F4F4F2]"
            >
              {copied ? "已复制路径" : path}
            </button>
          )}
        </div>

        <div className="border-t border-[#F0F0ED] pt-2.5">
          <div className="flex items-center gap-1.5 pb-1">
            <Wand2 className="h-3 w-3 text-[#7E22CE]" />
            <SectionLabel>在 Mission 内继续打磨</SectionLabel>
          </div>
          <div className="flex items-center gap-2">
            <input
              value={polish}
              onChange={(event) => setPolish(event.target.value)}
              aria-label="继续打磨的要求"
              placeholder="例如：补齐错误分支的测试覆盖"
              className="flex-1 rounded-lg border border-[#E4E4E0] px-2.5 py-1.5 text-[12px] text-[#1D1D1F] placeholder-[#9A9AA0] focus:border-[#B8B8B3] focus:outline-none"
            />
            <SecondaryButton
              testId="acceptance-polish"
              disabled={!can("polish") || pending || polish.trim().length === 0}
              onClick={() => {
                onPolish(polish.trim());
                setPolish("");
              }}
            >
              继续打磨
            </SecondaryButton>
          </div>
        </div>
        <p className="text-[10.5px] text-[#9A9AA0]">
          可执行动作：{acceptance.availableActions.map((action) => STRATEGY_LABELS[action] ?? action).join(" · ")}
        </p>
      </div>
    </Card>
  );
}
