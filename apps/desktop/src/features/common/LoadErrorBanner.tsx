/**
 * The Daemon read failure strip above the Timeline.
 *
 * A failed snapshot must never look like an empty Thread, so the message stays
 * visible with the Daemon's own text plus one retry affordance.
 */
export interface LoadErrorBannerProps {
  message: string;
  onRetry(): void;
}

export function LoadErrorBanner({ message, onRetry }: LoadErrorBannerProps) {
  return (
    <div className="flex items-baseline gap-2 border-b border-[#F3C3C3] bg-[#FFF7F7] px-4 py-1.5 text-[11px] text-[#8A1F1F]">
      <span className="font-medium">请求失败</span>
      <span className="min-w-0 flex-1 truncate font-mono">{message}</span>
      <button
        type="button"
        onClick={onRetry}
        className="rounded px-1.5 py-0.5 hover:bg-[#F7E3E3]"
      >
        重试
      </button>
    </div>
  );
}
