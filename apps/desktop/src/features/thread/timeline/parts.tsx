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

/**
 * A labelled row inside a card body. The label is the same 10.5px uppercase
 * micro-type as `Label`, so a stack of fields reads as one column.
 */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-2">
      <span className="w-[68px] shrink-0 pt-px text-[10px] uppercase tracking-[0.06em] text-[#9A9AA0]">
        {label}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** A wrapping row of small chips: write scopes, artifacts, touched paths. */
export function Pills({
  label,
  items,
  mono = false,
}: {
  label?: string;
  items: readonly string[];
  mono?: boolean;
}) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {label !== undefined && (
        <span className="text-[10px] uppercase tracking-[0.06em] text-[#9A9AA0]">
          {label}
        </span>
      )}
      {items.map((item) => (
        <span
          key={item}
          className={cn(
            "rounded border border-[#E7E7EA] bg-[#F5F5F7] px-1.5 py-px text-[10.5px] text-[#4A4A50]",
            mono && "font-mono break-all",
          )}
        >
          {item}
        </span>
      ))}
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
          className="shrink-0 text-[#9A9AA0] transition-transform group-open:rotate-180"
        />
        {summary}
      </summary>
      <div className="mt-1.5 border-t border-[#F0F0F2] pt-1.5">{children}</div>
    </details>
  );
}

export const shortSha = (sha: string): string => sha.slice(0, 7);
