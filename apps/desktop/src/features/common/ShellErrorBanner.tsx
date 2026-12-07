/**
 * The Electron shell failed to supervise the local Daemon
 * (`control-plane.md` §8.1, ADR-0014).
 *
 * A packaged app has no Daemon a user can start by hand, so silently falling
 * back to `127.0.0.1:4317` would leave the Workbench looking merely empty. The
 * banner reports the shell's own startup error verbatim and keeps the rest of
 * the app usable.
 */
export function ShellErrorBanner({ message }: { message: string }) {
  return (
    <div
      role="alert"
      data-testid="shell-error"
      className="absolute inset-x-0 top-0 z-[70] flex flex-wrap items-baseline gap-x-2 border-b border-[#F3C3C3] bg-[#FFF4F4] px-4 py-2 text-[11.5px] text-[#8A1F1F]"
    >
      <span className="font-semibold">Kuro Daemon 未启动</span>
      <span className="min-w-0 flex-1 break-words font-mono">{message}</span>
      <span className="text-[#A55555]">
        应用仍可使用，但无法连接本地 Daemon；请检查配置后重启应用。
      </span>
    </div>
  );
}
