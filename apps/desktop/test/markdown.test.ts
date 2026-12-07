import assert from "node:assert/strict";
import test from "node:test";
import {
  parseInlineMarkdown,
  parseMarkdownBlocks,
  type InlineToken,
} from "../src/features/thread/markdown.ts";

/**
 * The Timeline renders assistant text, not HTML (`control-plane.md` §3.3), so
 * `markdown.ts` is the whole "rich text" contract. These tests pin the block
 * shapes and — crucially — that an unsafe link scheme never becomes a link.
 */

const FENCE = "```";

test("headings parse at all three supported levels", () => {
  const blocks = parseMarkdownBlocks("# One\n## Two\n### Three");
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ["heading", "heading", "heading"],
  );
  assert.deepEqual(
    blocks.map((block) => (block.kind === "heading" ? block.level : 0)),
    [1, 2, 3],
  );
  const first = blocks[0];
  assert.ok(first?.kind === "heading");
  assert.deepEqual(first.tokens, [{ kind: "text", text: "One" }]);
});

test("bullet and numbered lists collapse into one block each", () => {
  const blocks = parseMarkdownBlocks("- alpha\n- beta\n- gamma\n\n1. one\n2. two");
  assert.deepEqual(blocks, [
    {
      kind: "list",
      ordered: false,
      items: [
        [{ kind: "text", text: "alpha" }],
        [{ kind: "text", text: "beta" }],
        [{ kind: "text", text: "gamma" }],
      ],
    },
    {
      kind: "list",
      ordered: true,
      items: [
        [{ kind: "text", text: "one" }],
        [{ kind: "text", text: "two" }],
      ],
    },
  ]);
});

test("blockquote lines join into one quote block", () => {
  const blocks = parseMarkdownBlocks("> first line\n> second line");
  assert.equal(blocks.length, 1);
  const quote = blocks[0];
  assert.ok(quote?.kind === "quote");
  assert.deepEqual(quote.tokens, [
    { kind: "text", text: "first line second line" },
  ]);
});

test("a fenced code block keeps its language and body verbatim", () => {
  const source = [FENCE + "ts", "const a = 1;", "const b = 2;", FENCE].join("\n");
  assert.deepEqual(parseMarkdownBlocks(source), [
    {
      kind: "code",
      language: "ts",
      code: "const a = 1;\nconst b = 2;",
      closed: true,
    },
  ]);
});

test("a fence still streaming remains a code block", () => {
  const source = [FENCE + "python", "def f():", "    return 1"].join("\n");
  assert.deepEqual(parseMarkdownBlocks(source), [
    {
      kind: "code",
      language: "python",
      code: "def f():\n    return 1",
      closed: false,
    },
  ]);
});

test("a fence with no language reports an empty label", () => {
  const source = [FENCE, "plain", FENCE].join("\n");
  const blocks = parseMarkdownBlocks(source);
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0]?.kind === "code");
  assert.equal(blocks[0].language, "");
});

test("paragraphs keep their own line breaks and split on a block start", () => {
  const blocks = parseMarkdownBlocks("first line\nsecond line\n\n# Title");
  assert.equal(blocks.length, 2);
  const paragraph = blocks[0];
  assert.ok(paragraph?.kind === "paragraph");
  assert.deepEqual(paragraph.tokens, [
    { kind: "text", text: "first line\nsecond line" },
  ]);
  assert.equal(blocks[1]?.kind, "heading");
});

test("inline code, bold, and italic each become their own token", () => {
  assert.deepEqual(parseInlineMarkdown("a `x` **b** *i*"), [
    { kind: "text", text: "a " },
    { kind: "code", text: "x" },
    { kind: "text", text: " " },
    { kind: "bold", text: "b" },
    { kind: "text", text: " " },
    { kind: "italic", text: "i" },
  ]);
});

test("asterisks inside inline code stay literal", () => {
  assert.deepEqual(parseInlineMarkdown("`**not bold**`"), [
    { kind: "code", text: "**not bold**" },
  ]);
});

test("an unbalanced marker degrades to plain text instead of swallowing it", () => {
  assert.deepEqual(parseInlineMarkdown("2 * 3 * 4"), [
    { kind: "text", text: "2 " },
    { kind: "italic", text: " 3 " },
    { kind: "text", text: " 4" },
  ]);
  assert.deepEqual(parseInlineMarkdown("dangling **bold"), [
    { kind: "text", text: "dangling **bold" },
  ]);
});

test("an https link becomes a link token", () => {
  assert.deepEqual(parseInlineMarkdown("[Kuro](https://example.com/a)"), [
    { kind: "link", label: "Kuro", href: "https://example.com/a" },
  ]);
  assert.deepEqual(parseInlineMarkdown("[Kuro](http://example.com)"), [
    { kind: "link", label: "Kuro", href: "http://example.com" },
  ]);
});

test("an unsafe link scheme degrades to plain text", () => {
  const blocked = parseInlineMarkdown("[click](javascript:alert(1))");
  assert.ok(blocked.every((token) => token.kind !== "link"));
  assert.deepEqual(blocked, [
    { kind: "text", text: "[click](javascript:alert(1))" },
  ]);
  assert.ok(
    parseInlineMarkdown("[x](data:text/html,hi)").every(
      (token) => token.kind !== "link",
    ),
  );
  assert.ok(
    parseInlineMarkdown("[x](file:///etc/passwd)").every(
      (token) => token.kind !== "link",
    ),
  );
});

test("adjacent plain text merges into a single token", () => {
  const tokens: InlineToken[] = parseInlineMarkdown("plain text");
  assert.deepEqual(tokens, [{ kind: "text", text: "plain text" }]);
});

test("empty input yields no blocks", () => {
  assert.deepEqual(parseMarkdownBlocks(""), []);
  assert.deepEqual(parseMarkdownBlocks("\n\n  \n"), []);
});

/** Runs `parseInlineMarkdown` twice (JIT warmup) and returns the second time. */
function parseMs(text: string): number {
  parseInlineMarkdown(text);
  const started = process.hrtime.bigint();
  parseInlineMarkdown(text);
  return Number(process.hrtime.bigint() - started) / 1e6;
}

test("an unmatched delimiter is never rescanned: 200k characters parse linearly", () => {
  // Before the memoised `next index`, every unmatched `[` rescanned the rest of
  // the string. At 200k characters a quadratic parser needs tens of seconds, so
  // this bound is a 10x-plus margin over the linear ~10 ms and still fails hard
  // for a regression.
  const unmatched = "[".repeat(200_000);
  const tokens = parseInlineMarkdown(unmatched);
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0]?.kind, "text");
  assert.equal((tokens[0] as { text: string }).text.length, 200_000);
  assert.ok(parseMs(unmatched) < 400, "200k unmatched [ must stay linear");

  // A single closing bracket far away is the other half of the same trap: every
  // `[` finds it, rejects it, and would otherwise scan again.
  const longTail = "[".repeat(100_000) + "]";
  assert.equal(parseInlineMarkdown(longTail).length, 1);
  assert.ok(parseMs(longTail) < 400, "100k [ plus one ] must stay linear");

  // Unmatched `*` and backticks are the same shape of problem.
  assert.ok(parseMs("*".repeat(100_000)) < 400, "100k unmatched * must stay linear");
  assert.ok(parseMs("`".repeat(100_000)) < 400, "100k unmatched ` must stay linear");
});
