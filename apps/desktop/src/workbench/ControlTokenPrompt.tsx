import { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { KeyRound, X } from "lucide-react";

/**
 * An in-memory-only unlock for the Daemon's human control token (ADR-0012).
 * Radix owns Escape, the focus trap, and focus restoration; the token itself is
 * never persisted (no localStorage, no URL) and never logged.
 */
export function ControlTokenPrompt({
  pending,
  onSubmit,
  onClose,
}: {
  pending: boolean;
  onSubmit: (token: string) => Promise<void>;
  onClose: () => void;
}) {
  const [token, setToken] = useState("");
  const submit = async (): Promise<void> => {
    const trimmed = token.trim();
    if (trimmed.length === 0) return;
    await onSubmit(trimmed);
    setToken("");
  };
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Overlay className="fixed inset-0 z-[60] bg-[#1D1D1F]/20" />
      <Dialog.Content
        aria-modal="true"
        aria-describedby={undefined}
        data-testid="control-token-prompt"
        className="fixed left-1/2 top-1/2 z-[60] w-full max-w-[420px] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-2xl border border-[#ECECE9] bg-white shadow-2xl"
      >
        <header className="flex items-center justify-between border-b border-[#F0F0ED] px-4 py-3">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[#1D1D1F]" />
            <Dialog.Title className="text-[13px] font-semibold text-[#1D1D1F]">解锁控制权</Dialog.Title>
          </div>
          <Dialog.Close asChild>
            <button type="button" aria-label="关闭解锁窗口"><X className="h-4 w-4 text-[#86868B]" /></button>
          </Dialog.Close>
        </header>
        <div className="space-y-2 px-4 py-3">
          <p className="text-[11.5px] leading-relaxed text-[#515155]">
            验收与合并属于人类控制面，需要 Daemon 的 control token（默认位于 runtime store 旁的
            <code className="mx-1 font-mono">control.token</code>）。Token 只保存在本次会话内存中。
          </p>
          <input
            type="password"
            value={token}
            autoComplete="off"
            aria-label="Control Token"
            placeholder="粘贴 control.token 的内容"
            onChange={(event) => setToken(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); void submit(); }
            }}
            className="w-full rounded-lg border border-[#E4E4E0] px-2.5 py-1.5 font-mono text-[11.5px] text-[#1D1D1F] placeholder-[#9A9AA0] focus:border-[#B8B8B3] focus:outline-none"
          />
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-[#F0F0ED] px-4 py-3">
          <button type="button" onClick={onClose}
            className="rounded-lg border border-[#E4E4E0] bg-white px-3 py-1.5 text-[12px] text-[#515155] hover:bg-[#F4F4F2]">
            取消
          </button>
          <button type="button" disabled={pending || token.trim().length === 0}
            onClick={() => void submit()}
            className="rounded-lg bg-[#1D1D1F] px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-40">
            解锁并重试
          </button>
        </footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}
