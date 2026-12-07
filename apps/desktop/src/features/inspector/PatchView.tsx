import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "../../lib/cn";
import {
  parseUnifiedPatch,
  toSplitRows,
  type DiffHunk,
  type DiffRow,
} from "./diffParser";

/**
 * The Inspector's diff renderer (`control-plane.md` §8.2).
 *
 * A compact toolbar switches between the classic Unified patch and a two-column
 * Split view where a removed line sits directly opposite the line that replaced
 * it. Both modes share one parser (`diffParser.ts`) and one set of gutters, so
 * the line numbers can never disagree between them.
 */
export type PatchViewMode = "unified" | "split";

export interface PatchViewProps {
  patch: string;
  /** Shows a Copy Path affordance in the toolbar when present. */
  filePath?: string;
}

const ROW_BG: Record<DiffRow["kind"], string> = {
  ctx: "bg-transparent",
  add: "bg-[#EDF9F1]",
  del: "bg-[#FDEEEE]",
};

const ROW_TEXT: Record<DiffRow["kind"], string> = {
  ctx: "text-[#4A4A50]",
  add: "text-[#22643F]",
  del: "text-[#8A1F1F]",
};

const MARKER: Record<DiffRow["kind"], string> = {
  ctx: " ",
  add: "+",
  del: "-",
};

function Gutter({ value }: { value: number | null }) {
  return (
    <span className="w-8 shrink-0 select-none pr-1.5 text-right text-[#B0B0B6]">
      {value === null ? "" : value}
    </span>
  );
}

function CopyPathButton({ filePath }: { filePath: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    const clipboard = navigator.clipboard;
    if (clipboard === undefined) return;
    try {
      // The badge may only claim success once the write really resolved.
      await clipboard.writeText(filePath);
    } catch {
      // No clipboard outside a secure context; the path stays readable.
      return;
    }
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1_500);
  };

  return (
    <button
      type="button"
      title="Copy file path"
      aria-label="Copy file path"
      onClick={() => void copy()}
      className={cn(
        "flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px]",
        copied
          ? "text-[#2E7D4F]"
          : "text-[#9A9AA0] hover:bg-[#EFEFF2] hover:text-[#1D1D1F]",
      )}
    >
      {copied ? <Check size={10} /> : <Copy size={10} />}
      {copied ? "Copied" : "Path"}
    </button>
  );
}

function NoNewline({ title }: { title: string }) {
  return (
    <span
      title={title}
      aria-label={title}
      className="ml-1 shrink-0 select-none rounded bg-[#FFF1DC] px-1 text-[9px] text-[#8A5A12]"
    >
      no newline
    </span>
  );
}

function UnifiedHunk({ hunk }: { hunk: DiffHunk }) {
  return (
    <div>
      <div className="whitespace-pre px-2 py-0.5 text-[#5A4FCF]">{hunk.header}</div>
      {hunk.rows.map((row, index) => (
        <div
          key={index}
          className={cn("flex whitespace-pre", ROW_BG[row.kind], ROW_TEXT[row.kind])}
        >
          <Gutter value={row.oldLine} />
          <Gutter value={row.newLine} />
          <span className="w-3 shrink-0 select-none text-[#B0B0B6]">
            {MARKER[row.kind]}
          </span>
          <span className="pr-2">{row.text.length === 0 ? " " : row.text}</span>
          {(row.oldNoNewline === true || row.newNoNewline === true) && (
            <NoNewline title="No newline at end of file" />
          )}
        </div>
      ))}
    </div>
  );
}

function SplitCell({
  row,
  noNewline = false,
}: {
  row: DiffRow | null;
  noNewline?: boolean;
}) {
  if (row === null) {
    return (
      <div className="flex min-w-0 flex-1 bg-[#F7F7F9]">
        <Gutter value={null} />
        <span className="w-3 shrink-0" />
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex min-w-0 flex-1 whitespace-pre-wrap break-all",
        ROW_BG[row.kind],
        ROW_TEXT[row.kind],
      )}
    >
      <Gutter value={row.kind === "add" ? row.newLine : row.oldLine} />
      <span className="w-3 shrink-0 select-none text-[#B0B0B6]">
        {MARKER[row.kind]}
      </span>
      {/* Split mode wraps instead of truncating, so a long changed line is never
          hidden behind an ellipsis (B#P2-7). */}
      <span className="min-w-0 flex-1 pr-2">
        {row.text.length === 0 ? " " : row.text}
      </span>
      {noNewline && (
        <NoNewline title="No newline at end of file on this side" />
      )}
    </div>
  );
}

function SplitHunk({ hunk }: { hunk: DiffHunk }) {
  const rows = toSplitRows(hunk);
  return (
    <div>
      <div className="whitespace-pre px-2 py-0.5 text-[#5A4FCF]">{hunk.header}</div>
      {rows.map((row, index) => (
        <div key={index} className="flex">
          <SplitCell row={row.left} noNewline={row.left?.oldNoNewline === true} />
          <span className="w-px shrink-0 bg-[#E7E7EA]" />
          <SplitCell row={row.right} noNewline={row.right?.newNoNewline === true} />
        </div>
      ))}
    </div>
  );
}

export function PatchView({ patch, filePath }: PatchViewProps) {
  const [mode, setMode] = useState<PatchViewMode>("unified");
  const hunks = parseUnifiedPatch(patch);

  if (patch.trim().length === 0 || hunks.length === 0) {
    return (
      <p className="px-2 py-1 font-mono text-[10.5px] text-[#9A9AA0]">
        (binary or empty)
      </p>
    );
  }

  return (
    <div className="overflow-hidden rounded-md border border-[#EFEFF2] bg-[#FAFAFB]">
      <div className="flex items-center gap-1 border-b border-[#EFEFF2] bg-[#F4F4F6] px-1.5 py-0.5">
        {(["unified", "split"] as const).map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => setMode(value)}
            aria-pressed={mode === value}
            className={cn(
              "rounded px-1.5 py-0.5 text-[10px] capitalize",
              mode === value
                ? "bg-white font-medium text-[#1D1D1F] shadow-[0_1px_2px_rgba(29,29,31,0.08)]"
                : "text-[#9A9AA0] hover:text-[#1D1D1F]",
            )}
          >
            {value}
          </button>
        ))}
        <span className="ml-auto font-mono text-[9.5px] text-[#B0B0B6]">
          {hunks.length} hunk{hunks.length === 1 ? "" : "s"}
        </span>
        {filePath !== undefined && <CopyPathButton filePath={filePath} />}
      </div>
      <div className="max-h-72 overflow-auto font-mono text-[10.5px] leading-[1.5]">
        {hunks.map((hunk, index) =>
          mode === "unified" ? (
            <UnifiedHunk key={index} hunk={hunk} />
          ) : (
            <SplitHunk key={index} hunk={hunk} />
          ),
        )}
      </div>
    </div>
  );
}
