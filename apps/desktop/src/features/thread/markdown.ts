/**
 * A tiny, deterministic Markdown subset parser for the Timeline.
 *
 * The Daemon hands the Workbench plain assistant text (`AssistantTextPayload`),
 * never HTML, so this module is the one place that decides what a paragraph,
 * heading, list, quote, or fenced code block is. It is deliberately pure — no
 * React, no DOM, no I/O — so the Node test runner exercises the real parser.
 *
 * Two rules make it safe for live streaming:
 *   1. An unterminated fence still yields a `code` block with `closed: false`,
 *      so a half-streamed fence never flickers into a paragraph.
 *   2. Only `http://` and `https://` links become links. Anything else
 *      (`javascript:`, `data:`, `file:`) degrades to plain text.
 */

export type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "italic"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; label: string; href: string };

export type MarkdownBlock =
  | { kind: "heading"; level: 1 | 2 | 3; tokens: InlineToken[] }
  | { kind: "code"; language: string; code: string; closed: boolean }
  | { kind: "list"; ordered: boolean; items: InlineToken[][] }
  | { kind: "quote"; tokens: InlineToken[] }
  | { kind: "paragraph"; tokens: InlineToken[] };

/** The only href schemes a rendered link may use. */
const SAFE_HREF = /^https?:\/\//i;

const HEADING = /^(#{1,3})\s+(.*)$/;
const FENCE = /^\s{0,3}```(.*)$/;
const FENCE_CLOSE = /^\s{0,3}```\s*$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const ORDERED = /^\s{0,3}\d{1,9}[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;

interface LinkMatch {
  label: string;
  href: string;
  end: number;
}

function matchLink(text: string, start: number): LinkMatch | null {
  const closeBracket = text.indexOf("]", start + 1);
  if (closeBracket < 0) return null;
  if (text[closeBracket + 1] !== "(") return null;
  const closeParen = text.indexOf(")", closeBracket + 2);
  if (closeParen < 0) return null;
  const label = text.slice(start + 1, closeBracket);
  const href = text.slice(closeBracket + 2, closeParen).trim();
  if (label.trim().length === 0 || href.length === 0) return null;
  return { label, href, end: closeParen + 1 };
}

/** `true` for the four characters that can open an inline token. */
function isInlineMarker(char: string | undefined): boolean {
  return char === "`" || char === "*" || char === "[";
}

/**
 * Splits one line (or paragraph) into bold / italic / inline-code / link runs.
 *
 * Inline code is matched first and never re-scanned, so `` `**a**` `` stays
 * literal — the same rule every CommonMark implementation follows.
 */
export function parseInlineMarkdown(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];

  const pushText = (value: string): void => {
    if (value.length === 0) return;
    const last = tokens.at(-1);
    if (last !== undefined && last.kind === "text") {
      tokens[tokens.length - 1] = { kind: "text", text: last.text + value };
      return;
    }
    tokens.push({ kind: "text", text: value });
  };

  let index = 0;
  while (index < text.length) {
    const char = text[index];

    if (char === "`") {
      const close = text.indexOf("`", index + 1);
      if (close > index + 1) {
        tokens.push({ kind: "code", text: text.slice(index + 1, close) });
        index = close + 1;
        continue;
      }
    }

    if (char === "*") {
      if (text.startsWith("**", index)) {
        const close = text.indexOf("**", index + 2);
        if (close > index + 2) {
          tokens.push({ kind: "bold", text: text.slice(index + 2, close) });
          index = close + 2;
          continue;
        }
      } else {
        const close = text.indexOf("*", index + 1);
        if (close > index + 1) {
          tokens.push({ kind: "italic", text: text.slice(index + 1, close) });
          index = close + 1;
          continue;
        }
      }
    }

    if (char === "[") {
      const link = matchLink(text, index);
      if (link !== null) {
        if (SAFE_HREF.test(link.href)) {
          tokens.push({ kind: "link", label: link.label, href: link.href });
        } else {
          // An unsafe scheme never becomes a link: the raw source stays visible.
          pushText(text.slice(index, link.end));
        }
        index = link.end;
        continue;
      }
    }

    let next = index + 1;
    while (next < text.length && !isInlineMarker(text[next])) next += 1;
    pushText(text.slice(index, next));
    index = next;
  }

  return tokens;
}

function headingLevel(hashes: string): 1 | 2 | 3 {
  if (hashes.length <= 1) return 1;
  return hashes.length === 2 ? 2 : 3;
}

function isBlockStart(line: string): boolean {
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    BULLET.test(line) ||
    ORDERED.test(line) ||
    QUOTE.test(line)
  );
}

/**
 * Parses a whole assistant message into renderable blocks.
 *
 * Consecutive bullet or numbered lines collapse into one `list`; consecutive
 * `>` lines collapse into one `quote`; everything else becomes a `paragraph`
 * that preserves its own line breaks.
 */
export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const lines = text.split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";

    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence !== null) {
      const language = (fence[1] ?? "").trim().split(/\s+/)[0] ?? "";
      const body: string[] = [];
      let closed = false;
      index += 1;
      while (index < lines.length) {
        const candidate = lines[index] ?? "";
        if (FENCE_CLOSE.test(candidate)) {
          closed = true;
          index += 1;
          break;
        }
        body.push(candidate);
        index += 1;
      }
      blocks.push({
        kind: "code",
        language,
        code: body.join("\n"),
        closed,
      });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push({
        kind: "heading",
        level: headingLevel(heading[1] ?? "#"),
        tokens: parseInlineMarkdown(heading[2] ?? ""),
      });
      index += 1;
      continue;
    }

    const orderedItem = ORDERED.exec(line);
    const bulletItem = orderedItem === null ? BULLET.exec(line) : null;
    if (orderedItem !== null || bulletItem !== null) {
      const ordered = orderedItem !== null;
      const items: InlineToken[][] = [];
      while (index < lines.length) {
        const candidate = lines[index] ?? "";
        const next = ordered ? ORDERED.exec(candidate) : BULLET.exec(candidate);
        if (next === null) break;
        items.push(parseInlineMarkdown(next[1] ?? ""));
        index += 1;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    const quote = QUOTE.exec(line);
    if (quote !== null) {
      const quoted: string[] = [quote[1] ?? ""];
      index += 1;
      while (index < lines.length) {
        const next = QUOTE.exec(lines[index] ?? "");
        if (next === null) break;
        quoted.push(next[1] ?? "");
        index += 1;
      }
      blocks.push({
        kind: "quote",
        tokens: parseInlineMarkdown(quoted.join(" ")),
      });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const candidate = lines[index] ?? "";
      if (candidate.trim().length === 0) break;
      if (paragraph.length > 0 && isBlockStart(candidate)) break;
      paragraph.push(candidate);
      index += 1;
    }
    // A leading marker that matched no rule still needs to be consumed, so a
    // paragraph can never loop forever on an unparsable line.
    if (paragraph.length === 0) {
      paragraph.push(line);
      index += 1;
    }
    blocks.push({
      kind: "paragraph",
      tokens: parseInlineMarkdown(paragraph.join("\n")),
    });
  }

  return blocks;
}
