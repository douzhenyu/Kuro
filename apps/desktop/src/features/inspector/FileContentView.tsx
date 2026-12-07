import { useEffect, useRef, useState } from "react";
import type { WorkspaceFileContent } from "@kuro/core";
import { Check, Copy, ExternalLink, FileWarning } from "lucide-react";
import { cn } from "../../lib/cn";

/**
 * A read-only, line-numbered view of one checkout file.
 *
 * The Daemon answers with at most a bounded prefix, so `truncated` and `binary`
 * are first-class states here rather than errors: the reader still shows what it
 * has, and "Open in OS" hands the real file to the user's own editor.
 */
export interface FileContentViewProps {
  file: WorkspaceFileContent;
  /** Absolute path used by "Open in OS" (the checkout root + `file.path`). */
  absolutePath: string;
  canOpenPath: boolean;
  onOpenPath(path: string): void;
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function FileContentView({
  file,
  absolutePath,
  canOpenPath,
  onOpenPath,
}: FileContentViewProps) {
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
      // B#P3-1: the label flips only once the write really resolved.
      await clipboard.writeText(file.content);
    } catch {
      // No clipboard outside a secure context; the text stays selectable.
      return;
    }
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1_500);
  };

  const lines = file.binary ? [] : file.content.split("\n");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-1.5 flex items-center gap-1.5 text-[10px] text-[#9A9AA0]">
        <span className="font-mono">{formatBytes(file.sizeBytes)}</span>
        <span className="ml-auto" />
        <button
          type="button"
          onClick={() => void copy()}
          disabled={file.binary}
          title="Copy file contents"
          aria-label="Copy file contents"
          className={cn(
            "flex items-center gap-1 rounded px-1.5 py-0.5 disabled:opacity-40",
            copied
              ? "text-[#2E7D4F]"
              : "hover:bg-[#EFEFF2] hover:text-[#1D1D1F]",
          )}
        >
          {copied ? <Check size={10} /> : <Copy size={10} />}
          {copied ? "Copied" : "Copy"}
        </button>
        {canOpenPath && (
          <button
            type="button"
            onClick={() => onOpenPath(absolutePath)}
            title="Open in OS"
            aria-label="Open in OS"
            className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[#EFEFF2] hover:text-[#1D1D1F]"
          >
            <ExternalLink size={10} /> Open
          </button>
        )}
      </div>

      {file.binary && (
        <p className="flex items-center gap-1.5 rounded-md bg-[#FFF7F7] px-2 py-1.5 text-[11px] text-[#8A1F1F]">
          <FileWarning size={11} /> 二进制文件，无法以文本预览。
        </p>
      )}
      {file.truncated && (
        <p className="mb-1.5 rounded-md bg-[#FFF9EC] px-2 py-1.5 text-[11px] text-[#8A5A1F]">
          文件较大，仅显示开头部分（共 {formatBytes(file.sizeBytes)}）。
        </p>
      )}

      {!file.binary && (
        <div className="min-h-0 flex-1 overflow-auto rounded-md border border-[#EFEFF2] bg-[#FAFAFB] font-mono text-[10.5px] leading-[1.55]">
          {lines.map((line, index) => (
            <div key={index} className="flex whitespace-pre">
              <span className="w-9 shrink-0 select-none pr-2 text-right text-[#B0B0B6]">
                {index + 1}
              </span>
              <span className="pr-2 text-[#3A3A40]">
                {line.length === 0 ? " " : line}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
