import type { ReactNode } from "react";
import type { MissionState } from "@kuro/core";
import { cn } from "../lib/cn";
import { missionStateLabel } from "./missionStream";

const STATE_TONES: Record<MissionState, string> = {
  created: "border-[#E6E6E3] bg-[#F6F6F4] text-[#515155]",
  planning: "border-[#DCE7FB] bg-[#F2F7FF] text-[#1D4ED8]",
  awaiting_approval: "border-[#F6E3C4] bg-[#FDF7EC] text-[#B45309]",
  executing: "border-[#CDEBDF] bg-[#EFFAF5] text-[#047857]",
  verifying: "border-[#DCAFE8] bg-[#FBF2FE] text-[#7E22CE]",
  awaiting_acceptance: "border-[#F6E3C4] bg-[#FDF7EC] text-[#B45309]",
  completed: "border-[#CDEBDF] bg-[#EFFAF5] text-[#047857]",
  failed: "border-[#F5C6C6] bg-[#FDF2F2] text-[#B91C1C]",
  interrupted: "border-[#E6E6E3] bg-[#F6F6F4] text-[#6E6E73]",
};

export function MissionStateBadge({ state }: { state: MissionState }) {
  return (
    <span
      data-mission-state={state}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium",
        STATE_TONES[state],
      )}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current opacity-70" />
      {missionStateLabel(state)}
    </span>
  );
}

export function ModeBadge({ mode }: { mode: "solo" | "squad" }) {
  return (
    <span className="inline-flex items-center rounded-md border border-[#E6E6E3] bg-white px-1.5 py-0.5 text-[10.5px] font-medium text-[#515155]">
      {mode === "squad" ? "Squad" : "Solo"}
    </span>
  );
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <span className="text-[10.5px] font-semibold tracking-[0.06em] text-[#9A9AA0] uppercase">
      {children}
    </span>
  );
}

export function Card({
  children,
  className,
  testId,
}: {
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      className={cn(
        "rounded-xl border border-[#ECECE9] bg-white shadow-[0_1px_2px_rgba(0,0,0,0.03)]",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function PrimaryButton({
  children,
  onClick,
  disabled,
  type = "button",
  className,
  testId,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  type?: "button" | "submit";
  className?: string;
  testId?: string;
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-all",
        disabled
          ? "cursor-not-allowed bg-[#F0F0ED] text-[#AEAEB2]"
          : "bg-[#1D1D1F] text-white hover:bg-[#3A3A3D] active:scale-[0.98]",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function SecondaryButton({
  children,
  onClick,
  disabled,
  className,
  testId,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition-all",
        disabled
          ? "cursor-not-allowed border-[#ECECE9] bg-[#FAFAFA] text-[#AEAEB2]"
          : "border-[#E4E4E0] bg-white text-[#515155] hover:bg-[#F6F6F4] hover:text-[#1D1D1F] active:scale-[0.98]",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function EmptyState({
  title,
  hint,
  action,
}: {
  title: string;
  hint: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
      <p className="text-[13px] font-medium text-[#1D1D1F]">{title}</p>
      <p className="max-w-[420px] text-[12px] leading-relaxed text-[#86868B]">
        {hint}
      </p>
      {action}
    </div>
  );
}
