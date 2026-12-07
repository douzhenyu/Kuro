import { useState } from "react";
import type { HarnessCapabilities, HarnessDescriptor } from "@kuro/core";
import * as Dialog from "@radix-ui/react-dialog";
import { Check, KeyRound, X } from "lucide-react";
import type { KuroApiClient } from "../../client/api";
import type { RealtimeConnectionStatus } from "../../client/wsClient";
import { cn } from "../../lib/cn";

/**
 * The lightweight settings drawer (`control-plane.md` §8.2).
 *
 * Two jobs: show what the Daemon actually discovered about each local Harness,
 * and let a browser dev session unlock human control (the Electron shell hands
 * the token over in memory, so it never needs this input).
 */
export interface SettingsDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  api: KuroApiClient;
  harnesses: HarnessDescriptor[];
  daemonUrl: string;
  connectionStatus: RealtimeConnectionStatus;
  onTokenUnlocked(token: string): void;
}

const CAPABILITY_KEYS: (keyof HarnessCapabilities)[] = [
  "streaming",
  "structuredEvents",
  "sessionResume",
  "liveInterjection",
  "gracefulCancel",
  "tokenUsage",
  "permissionControl",
  "mcpTools",
];

export function SettingsDialog(props: SettingsDialogProps) {
  const [token, setToken] = useState("");

  const unlock = () => {
    const trimmed = token.trim();
    if (trimmed.length === 0) return;
    props.api.setControlToken(trimmed);
    props.onTokenUnlocked(trimmed);
    setToken("");
    props.onOpenChange(false);
  };

  return (
    <Dialog.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/20" />
        <Dialog.Content
          className="fixed left-1/2 top-1/2 z-[90] flex max-h-[80vh] w-[560px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-[#E1E1E5] bg-white shadow-[0_20px_60px_rgba(29,29,31,0.18)]"
          aria-describedby={undefined}
        >
          <div className="flex items-center gap-2 border-b border-[#E7E7EA] px-4 py-2.5">
            <Dialog.Title className="text-[13px] font-semibold">Settings</Dialog.Title>
            <span className="font-mono text-[10.5px] text-[#9A9AA0]">
              {props.daemonUrl.length > 0 ? props.daemonUrl : "via page origin"} ·{" "}
              {props.connectionStatus}
            </span>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close settings"
                className="ml-auto flex h-6 w-6 items-center justify-center rounded-md text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
              >
                <X size={13} />
              </button>
            </Dialog.Close>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
            <p className="mb-1.5 text-[10.5px] uppercase tracking-[0.07em] text-[#9A9AA0]">
              Local Harnesses
            </p>
            <div className="space-y-1.5">
              {props.harnesses.length === 0 && (
                <p className="rounded-lg border border-dashed border-[#E1E1E5] px-3 py-4 text-center text-[11.5px] text-[#9A9AA0]">
                  还没有收到 Harness 探测结果。
                </p>
              )}
              {props.harnesses.map((descriptor) => (
                <div
                  key={descriptor.id}
                  className="rounded-lg border border-[#E7E7EA] bg-[#FCFCFD] px-3 py-2"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="text-[12px] font-medium">{descriptor.name}</span>
                    <span className="font-mono text-[10.5px] text-[#9A9AA0]">
                      {descriptor.command}
                    </span>
                    <span
                      className={cn(
                        "ml-auto rounded px-1.5 py-0.5 text-[9.5px] font-semibold uppercase",
                        descriptor.installed
                          ? "bg-[#EAF6EE] text-[#2E7D4F]"
                          : "bg-[#F0F0F2] text-[#6F6F76]",
                      )}
                    >
                      {descriptor.installed ? "installed" : "unavailable"}
                    </span>
                  </div>
                  <p className="mt-0.5 truncate font-mono text-[10px] text-[#9A9AA0]">
                    {descriptor.version ?? "version unknown"}
                    {descriptor.binaryPath !== null ? ` · ${descriptor.binaryPath}` : ""}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {CAPABILITY_KEYS.filter((key) => descriptor.capabilities[key]).map(
                      (key) => (
                        <span
                          key={key}
                          className="flex items-center gap-0.5 rounded bg-[#F5F5F7] px-1 py-0.5 text-[9.5px] text-[#6F6F76]"
                        >
                          <Check size={8} /> {key}
                        </span>
                      ),
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-4 border-t border-[#F0F0F2] pt-3">
              <p className="mb-1 flex items-center gap-1 text-[10.5px] uppercase tracking-[0.07em] text-[#9A9AA0]">
                <KeyRound size={10} /> Control token
              </p>
              <p className="mb-1.5 text-[11px] leading-relaxed text-[#6F6F76]">
                {props.api.hasControlToken
                  ? "本次会话已持有 control token（仅内存，绝不落盘）。"
                  : "浏览器开发模式下，交付合并 / 终端需要人工 control token。可在此临时解锁。"}
              </p>
              <div className="flex gap-1.5">
                <input
                  type="password"
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") unlock();
                  }}
                  placeholder="paste control token"
                  aria-label="Control token"
                  className="min-w-0 flex-1 rounded-md border border-[#E1E1E5] px-2 py-1 font-mono text-[11px] outline-none focus:border-[#1D1D1F]"
                />
                <button
                  type="button"
                  onClick={unlock}
                  disabled={token.trim().length === 0}
                  className="rounded-md bg-[#1D1D1F] px-2.5 py-1 text-[11px] text-white hover:bg-black disabled:opacity-40"
                >
                  Unlock
                </button>
              </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
