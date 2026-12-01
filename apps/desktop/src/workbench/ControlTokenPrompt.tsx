import { useState } from "react";
import { KeyRound, X } from "lucide-react";
import { PrimaryButton, SecondaryButton, SectionLabel } from "./ui";
import { useModalA11y } from "./useModalA11y";

/**
 * An in-memory-only unlock for the Daemon's human control token (ADR-0012).
 * The token is never persisted (no localStorage, no URL) and never logged; it
 * exists only for this session so a human-control call can be retried.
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
  const ref = useModalA11y(onClose);
  const [token, setToken] = useState("");
  const submit = async (): Promise<void> => {
    const trimmed = token.trim();
    if (trimmed.length === 0) return;
    await onSubmit(trimmed);
    setToken("");
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1D1D1F]/20 px-4">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby="control-token-title"
        data-testid="control-token-prompt"
        className="w-full max-w-[440px] overflow-hidden rounded-2xl border border-[#ECECE9] bg-white shadow-2xl"
      >
        <header className="flex items-center justify-between border-b border-[#F0F0ED] px-4 py-3">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[#1D1D1F]" />
            <span
              id="control-token-title"
              className="text-[13px] font-semibold text-[#1D1D1F]"
            >
              需要 Control Token
            </span>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭解锁窗口">
            <X className="h-4 w-4 text-[#86868B]" />
          </button>
        </header>
        <div className="space-y-2.5 px-4 py-3">
          <p className="text-[11.5px] leading-relaxed text-[#515155]">
            该操作属于人类控制面，需要 Daemon 的 control token（默认位于
            runtime store 旁的 <code>control.token</code>）。Token 只保存在本次会话的内存中。
          </p>
          <label className="block">
            <SectionLabel>Control Token</SectionLabel>
            <input
              type="password"
              value={token}
              autoComplete="off"
              onChange={(event) => setToken(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void submit();
                }
              }}
              aria-label="Control Token"
              placeholder="粘贴 control.token 的内容"
              className="mt-1 w-full rounded-lg border border-[#E4E4E0] px-2.5 py-1.5 font-mono text-[11.5px] text-[#1D1D1F] placeholder-[#9A9AA0] focus:border-[#B8B8B3] focus:outline-none"
            />
          </label>
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-[#F0F0ED] px-4 py-3">
          <SecondaryButton onClick={onClose}>取消</SecondaryButton>
          <PrimaryButton
            testId="unlock-control"
            disabled={pending || token.trim().length === 0}
            onClick={() => void submit()}
          >
            解锁并重试
          </PrimaryButton>
        </footer>
      </div>
    </div>
  );
}
