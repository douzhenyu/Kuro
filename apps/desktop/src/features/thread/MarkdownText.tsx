import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "../../lib/cn";
import {
  parseMarkdownBlocks,
  type InlineToken,
  type MarkdownBlock,
} from "./markdown";

/**
 * Renders assistant text as readable Markdown.
 *
 * Matching the `#1D1D1F` / `#F6F6F8` light Workbench theme, each block keeps a
 * tight vertical rhythm: headings sit close to their paragraph, lists and
 * quotes get a subtle rule, and every fenced code block owns a header with a
 * one-click Copy so a snippet never needs manual selection.
 */
export interface MarkdownTextProps {
  text: string;
  /** Renders a blinking caret after the final paragraph while streaming. */
  cursor?: boolean;
  className?: string;
}

const CURSOR = (
  <span
    data-testid="markdown-stream-cursor"
    className="ml-0.5 inline-block h-3 w-[2px] translate-y-[2px] animate-pulse bg-[#1D1D1F]"
  />
);

function Inline({ tokens }: { tokens: InlineToken[] }) {
  return (
    <>
      {tokens.map((token, index) => {
        switch (token.kind) {
          case "bold":
            return (
              <strong key={index} className="font-semibold text-[#1D1D1F]">
                {token.text}
              </strong>
            );
          case "italic":
            return (
              <em key={index} className="italic">
                {token.text}
              </em>
            );
          case "code":
            return (
              <code
                key={index}
                className="rounded bg-[#F1F1F4] px-1 py-px font-mono text-[11.5px] text-[#3A3A40]"
              >
                {token.text}
              </code>
            );
          case "link":
            return (
              <a
                key={index}
                href={token.href}
                target="_blank"
                rel="noreferrer"
                className="text-[#2F5FD0] underline decoration-[#C7D5F3] underline-offset-2 hover:decoration-[#2F5FD0]"
              >
                {token.label}
              </a>
            );
          default:
            return <span key={index}>{token.text}</span>;
        }
      })}
    </>
  );
}

const HEADING_CLASS: Record<1 | 2 | 3, string> = {
  1: "text-[15px] font-semibold tracking-[-0.01em] text-[#1D1D1F]",
  2: "text-[13.5px] font-semibold tracking-[-0.005em] text-[#1D1D1F]",
  3: "text-[12.5px] font-semibold text-[#3A3A40]",
};

function CodeBlock({
  language,
  code,
  cursor = false,
}: {
  language: string;
  code: string;
  cursor?: boolean;
}) {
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
      // Only a resolved write means the snippet is really on the clipboard.
      await clipboard.writeText(code);
    } catch {
      // A non-secure context or a denied permission: the text stays selectable.
      return;
    }
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1_500);
  };

  return (
    <div className="overflow-hidden rounded-lg border border-[#E7E7EA] bg-[#FAFAFB]">
      <div className="flex items-center gap-2 border-b border-[#EFEFF2] bg-[#F4F4F6] px-2 py-1">
        <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#9A9AA0]">
          {language.length > 0 ? language : "text"}
        </span>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label="Copy code"
          title="Copy code"
          className={cn(
            "ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px]",
            copied
              ? "text-[#2E7D4F]"
              : "text-[#6F6F76] hover:bg-[#E7E7EA] hover:text-[#1D1D1F]",
          )}
        >
          {copied ? <Check size={10} /> : <Copy size={10} />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="overflow-x-auto px-2.5 py-2 font-mono text-[11px] leading-[1.55] text-[#242428]">
        {code}
        {cursor && CURSOR}
      </pre>
    </div>
  );
}

function Block({ block, cursor = false }: { block: MarkdownBlock; cursor?: boolean }) {
  switch (block.kind) {
    case "heading":
      return (
        <p className={HEADING_CLASS[block.level]}>
          <Inline tokens={block.tokens} />
          {cursor && CURSOR}
        </p>
      );
    case "code":
      return <CodeBlock language={block.language} code={block.code} cursor={cursor} />;
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Tag
          className={cn(
            "ml-4 space-y-0.5 text-[12.5px] text-[#242428]",
            block.ordered ? "list-decimal" : "list-disc",
          )}
        >
          {block.items.map((item, index) => (
            <li key={index} className="pl-0.5">
              <Inline tokens={item} />
              {cursor && index === block.items.length - 1 && CURSOR}
            </li>
          ))}
        </Tag>
      );
    }
    case "quote":
      return (
        <blockquote className="border-l-2 border-[#D8D8DE] pl-2.5 text-[12.5px] text-[#5A5A61]">
          <Inline tokens={block.tokens} />
          {cursor && CURSOR}
        </blockquote>
      );
    default:
      return (
        <p className="whitespace-pre-wrap text-[12.5px] leading-[1.6] text-[#242428]">
          <Inline tokens={block.tokens} />
          {cursor && CURSOR}
        </p>
      );
  }
}

export const MarkdownText = memo(function MarkdownText({
  text,
  cursor = false,
  className,
}: MarkdownTextProps) {
  // B#P2-8: a sibling re-render must never reparse unchanged timeline text.
  const blocks = useMemo(
    () => (text.length === 0 ? [] : parseMarkdownBlocks(text)),
    [text],
  );
  if (text.length === 0) {
    return cursor === true ? <p className="text-[12.5px]">{CURSOR}</p> : null;
  }
  return (
    <div className={cn("space-y-1.5", className)}>
      {blocks.map((block, index) => (
        <Block
          key={index}
          block={block}
          cursor={cursor && index === blocks.length - 1}
        />
      ))}
    </div>
  );
});
