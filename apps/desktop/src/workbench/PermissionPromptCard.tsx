import { useState } from "react";
import { AlertTriangle, Check, X } from "lucide-react";
import type { PermissionRequestRecord } from "@kuro/core";
import { Card, PrimaryButton, SecondaryButton, SectionLabel } from "./ui";

const KIND_LABELS: Record<string, string> = {
  command: "命令执行",
  path: "文件路径",
  network: "网络访问",
  git: "Git 操作",
};

/**
 * An independent Permission Gate (ADR-0012). It is deliberately NOT batched with
 * Dispatch Plan approval: a Worker Run that escapes its worktree pauses here
 * until the human allows or denies this one action.
 */
export function PermissionPromptCard({
  request,
  agentName,
  pending,
  onDecide,
}: {
  request: PermissionRequestRecord;
  agentName: string;
  pending: boolean;
  onDecide: (decision: "allow" | "deny", note?: string) => void;
}) {
  const [note, setNote] = useState("");
  const decided = request.state !== "pending";

  return (
    <Card testId="permission-prompt" className="overflow-hidden border-[#F3D9D9]">
      <header className="flex items-center justify-between gap-2 border-b border-[#F7E4E4] bg-[#FDF5F5] px-3.5 py-2">
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-3.5 w-3.5 text-[#B91C1C]" />
          <SectionLabel>权限请求</SectionLabel>
          <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-medium text-[#B91C1C]">
            {KIND_LABELS[request.kind] ?? request.kind}
          </span>
        </div>
        <span className="text-[10.5px] text-[#86868B]">
          {decided
            ? request.state === "allowed"
              ? "已允许"
              : request.state === "denied"
                ? "已拒绝"
                : "已过期"
            : "等待你的决定"}
        </span>
      </header>
      <div className="space-y-2 px-3.5 py-3">
        <p className="text-[11px] text-[#86868B]">
          {agentName} · {request.permissionMode === "read-only" ? "只读" : "可写"}
        </p>
        <p className="break-words rounded-lg border border-[#F0F0ED] bg-[#FAFAF9] px-2.5 py-2 font-mono text-[11.5px] text-[#1D1D1F]">
          {request.action}
        </p>
        <p className="text-[11.5px] leading-relaxed text-[#515155]">
          {request.reason}
        </p>
        {decided ? (
          request.decisionNote !== null && (
            <p className="text-[11.5px] text-[#86868B]">
              备注：{request.decisionNote}
            </p>
          )
        ) : (
          <>
            <input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              aria-label="权限决定备注"
              placeholder="可选：说明允许或拒绝的原因"
              className="w-full rounded-lg border border-[#E4E4E0] px-2.5 py-1.5 text-[12px] text-[#1D1D1F] placeholder-[#9A9AA0] focus:border-[#B8B8B3] focus:outline-none"
            />
            <div className="flex items-center gap-2">
              <PrimaryButton
                testId="permission-allow"
                disabled={pending}
                onClick={() => onDecide("allow", note.trim() || undefined)}
              >
                <Check className="h-3.5 w-3.5" />
                允许这一次
              </PrimaryButton>
              <SecondaryButton
                testId="permission-deny"
                disabled={pending}
                onClick={() => onDecide("deny", note.trim() || undefined)}
              >
                <X className="h-3.5 w-3.5" />
                拒绝
              </SecondaryButton>
            </div>
          </>
        )}
      </div>
    </Card>
  );
}
