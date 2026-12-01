import * as YAML from "yaml";

/**
 * The ONE frontmatter splitter/parser for a Home Repo Markdown document. The
 * Daemon reader (`documents.ts`), the Daemon surgical writer (`homeRepo.ts`),
 * and the Desktop Preview (`homeRepoState.ts`) all call this function, so the
 * three can never disagree about where frontmatter ends and the body begins.
 *
 * A document may legitimately be plain Markdown that uses `---` as a horizontal
 * rule. Those two rules are not frontmatter: the block between them is prose,
 * not a YAML mapping, so the WHOLE document is treated as having no
 * frontmatter. Nothing between two rules is ever hidden from the Preview.
 */

/** The accepted opening fences. `---yaml` is the explicit YAML spelling. */
const OPENING_FENCE = /^---(?:yaml)?[ \t]*$/;

/**
 * A closing fence is a bare `---` line. `---yaml` is NEVER a closing fence: it
 * is either the opening fence or ordinary body text, so it can never swallow
 * the rest of the document.
 */
const CLOSING_FENCE = /^---[ \t]*$/;

/** A frontmatter block split byte-for-byte; nothing is trimmed or normalized. */
export interface SplitFrontmatter {
  /** A leading UTF-8 BOM, or an empty string. */
  bom: string;
  /** The opener exactly as written (trailing spaces/tabs included). */
  opening: string;
  /** The YAML text between the fences, without either fence line. */
  frontmatterText: string;
  /** The closing fence exactly as written (trailing spaces/tabs included). */
  closing: string;
  /** The document's own line ending, so CRLF files stay CRLF. */
  lineEnding: string;
  /** Everything after the closing fence's line ending, verbatim. */
  body: string;
}

/** A frontmatter block that parsed as a YAML mapping (or was empty). */
export interface ParsedFrontmatter extends SplitFrontmatter {
  data: Record<string, unknown>;
}

export type FrontmatterParseResult =
  /** A real YAML mapping or an empty block. */
  | { status: "frontmatter"; block: ParsedFrontmatter }
  /** No opening fence, or a block that is not a YAML mapping (plain Markdown). */
  | { status: "absent" }
  /** The block looked like YAML but does not parse; the caller decides. */
  | { status: "invalid"; issues: string[] };

/**
 * Splits `raw` at an opening `---`/`---yaml` fence and the next bare `---`
 * line. Returns `null` when there is no opening fence or no closing fence.
 *
 * The aliasing is deliberate: this is the byte-level split only. Validation of
 * the block is `parseFrontmatter`'s job.
 */
export function splitFrontmatter(raw: string): SplitFrontmatter | null {
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const content = bom === "" ? raw : raw.slice(bom.length);
  const firstBreak = content.indexOf("\n");
  if (firstBreak === -1) return null;
  const opening = content.slice(0, firstBreak).replace(/\r$/, "");
  if (!OPENING_FENCE.test(opening)) return null;
  const lineEnding =
    firstBreak > 0 && content[firstBreak - 1] === "\r" ? "\r\n" : "\n";
  let position = firstBreak + 1;
  while (position <= content.length) {
    const nextBreak = content.indexOf("\n", position);
    const lineEnd = nextBreak === -1 ? content.length : nextBreak;
    const closing = content.slice(position, lineEnd).replace(/\r$/, "");
    if (CLOSING_FENCE.test(closing)) {
      return {
        bom,
        opening,
        frontmatterText: content.slice(firstBreak + 1, position),
        closing,
        lineEnding,
        // A closing fence at EOF has no line ending of its own.
        body: content.slice(nextBreak === -1 ? content.length : nextBreak + 1),
      };
    }
    if (nextBreak === -1) break;
    position = nextBreak + 1;
  }
  return null;
}

/**
 * Parses a document's frontmatter, distinguishing three outcomes:
 *
 * - `frontmatter`: the block is a YAML mapping (or empty), so it IS metadata.
 * - `absent`: no fence pair at all, OR a fence pair whose block is valid YAML
 *   that is not a mapping (a plain scalar or a sequence). That is Markdown
 *   prose between horizontal rules, and the whole document is the body.
 * - `invalid`: the block is not parsable YAML. The Daemon refuses to write such
 *   a document rather than "repairing" it by discarding the user's bytes; the
 *   Preview renders it as body so no prose is ever hidden.
 */
export function parseFrontmatter(raw: string): FrontmatterParseResult {
  const split = splitFrontmatter(raw);
  if (split === null) return { status: "absent" };
  let document: YAML.Document.Parsed;
  try {
    document = YAML.parseDocument(split.frontmatterText);
  } catch (error) {
    return {
      status: "invalid",
      issues: [error instanceof Error ? error.message : String(error)],
    };
  }
  if (document.errors.length > 0) {
    return {
      status: "invalid",
      issues: document.errors.map((error) => error.message),
    };
  }
  const contents = document.contents;
  if (contents === null) {
    return { status: "frontmatter", block: { ...split, data: {} } };
  }
  // A sequence, a scalar, or a tagged value is not metadata. Treating it as
  // frontmatter would hide the prose between two Markdown horizontal rules.
  if (!YAML.isMap(contents)) return { status: "absent" };
  const data = document.toJS();
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { status: "absent" };
  }
  return {
    status: "frontmatter",
    block: { ...split, data: data as Record<string, unknown> },
  };
}
