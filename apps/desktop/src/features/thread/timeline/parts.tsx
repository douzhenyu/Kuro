import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "../../../lib/cn";

/** Shared chrome for every Timeline card (`control-plane.md` §3.3). */
export function Card({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "rounded-xl border border-[#E7E7EA] bg-white px-3.5 py-2.5 text-[12.5px] leading-relaxed",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function Label({ children }: { children: ReactNode }) {
  return (
    <div className="mb-1 flex items-center gap-1.5 text-[10.5px] uppercase tracking-[0.07em] text-[#9A9AA0]">
      {children}
    </div>
  );
}

export function Collapsible({
  summary,
  children,
  defaultOpen = false,
}: {
  summary: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  return (
    <details open={defaultOpen} className="group">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[12px] text-[#3A3A40] [&::-webkit-details-marker]:hidden">
        <ChevronDown
          size={12}
          className="text-[#9A9AA0] transition-transform group-open:rotate-180"
        />
        {summary}
      </summary>
      <div className="mt-1.5 border-t border-[#F0F0F2] pt-1.5">{children}</div>
    </details>
  );
}

export const shortSha = (sha: string): string => sha.slice(0, 7);
