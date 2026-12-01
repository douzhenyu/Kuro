import { splitFrontmatter } from "@kuro/core";
import matter from "gray-matter";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { z } from "zod";

/**
 * Home Repo documents are Markdown with YAML frontmatter: `gray-matter` +
 * `yaml` parse the frontmatter (using the shared `@kuro/core` fence splitter so
 * Daemon read, Daemon surgical lock-write, and Desktop Preview never disagree),
 * `yaml` writes it, and Zod validates the result against the core contracts
 * (ADR-0009, ADR-0010).
 *
 * Only plain `---` and explicit `---yaml` opening fences are accepted. Every
 * other `---<language>` spelling (`---js`, `---javascript`, `---json`, …) is
 * rejected outright and non-YAML gray-matter engines are disabled, so no
 * executable frontmatter engine can ever run.
 */
export class InvalidDocumentError extends Error {
  readonly filePath: string;
  readonly issues: string[];

  constructor(filePath: string, issues: string[]) {
    super(`Invalid Home Repo document ${filePath}: ${issues.join("; ")}`);
    this.name = "InvalidDocumentError";
    this.filePath = filePath;
    this.issues = issues;
  }
}

export interface ParsedDocument<T> {
  data: T;
  body: string;
}

const YAML_FENCES = ["---", "---yaml"] as const;

function rejectInlineEngine(language: string) {
  return (): never => {
    throw new Error(`Refusing executable ${language} frontmatter`);
  };
}

const YAML_ONLY_MATTER_OPTIONS = {
  engines: {
    yaml: { parse: (text: string) => parseYaml(text) },
    js: { parse: rejectInlineEngine("js") },
    javascript: { parse: rejectInlineEngine("javascript") },
  },
} as const;

/**
 * The document's first line without a leading UTF-8 BOM, its trailing line
 * ending, and any horizontal whitespace after the fence. Both the reader and
 * the surgical writer must agree on exactly this definition, or a document
 * with `---   ` or a BOM would parse in one place and be rejected in another.
 */
function openingFenceLine(raw: string): string {
  const content = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const newline = content.indexOf("\n");
  return (newline === -1 ? content : content.slice(0, newline))
    .replace(/\r$/, "")
    .replace(/[ \t]+$/, "");
}

function assertSafeFrontmatterFence(filePath: string, raw: string): void {
  const content = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  if (!content.startsWith("---")) return;
  const openingLine = openingFenceLine(raw);
  if ((YAML_FENCES as readonly string[]).includes(openingLine)) return;
  throw new InvalidDocumentError(filePath, [
    `<frontmatter>: unsupported frontmatter fence ${JSON.stringify(openingLine)}; only --- and ---yaml are allowed`,
  ]);
}

export function parseDocument<T>(
  filePath: string,
  raw: string,
  schema: z.ZodType<T>,
): ParsedDocument<T> {
  const parsed = parseMarkdownFrontmatter(filePath, raw);
  const result = schema.safeParse(parsed.data);
  if (!result.success) {
    throw new InvalidDocumentError(
      filePath,
      result.error.issues.map(
        (issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`,
      ),
    );
  }
  return { data: result.data, body: parsed.body };
}

/**
 * Tolerant frontmatter parse for files Kuro only ever reads (discovered Skills
 * and Project notes). The same fence safety applies: no executable engines.
 *
 * A document whose `---` rules enclose plain Markdown prose has NO frontmatter
 * and its whole text is the body — the same decision the Desktop Preview makes
 * through the same shared splitter. A block that looks like YAML but does not
 * parse is an invalid document (400) instead of being silently rewritten.
 */
export function parseMarkdownFrontmatter(
  filePath: string,
  raw: string,
): { data: Record<string, unknown>; body: string } {
  assertSafeFrontmatterFence(filePath, raw);
  const split = splitFrontmatter(raw);
  if (split === null) {
    return { data: {}, body: raw.trim() };
  }
  if (split.frontmatterText.trim().length === 0) {
    return { data: {}, body: split.body.trim() };
  }
  // Normalize only the fence lines for gray-matter (stripping BOM and trailing
  // fence whitespace that splitFrontmatter already verified), while keeping the
  // YAML text intact for gray-matter + yaml to parse.
  const normalized = `---\n${split.frontmatterText}${split.frontmatterText.endsWith("\n") ? "" : "\n"}---\n`;
  let parsed: matter.GrayMatterFile<string>;
  try {
    parsed = matter(normalized, YAML_ONLY_MATTER_OPTIONS);
  } catch (error) {
    throw new InvalidDocumentError(filePath, [
      `<frontmatter>: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  const data = parsed.data as unknown;
  // A plain scalar or sequence between two `---` horizontal rules is Markdown
  // prose, not metadata — treat the whole file as body so nothing is hidden.
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { data: {}, body: raw.trim() };
  }
  return { data: data as Record<string, unknown>, body: split.body.trim() };
}

export function serializeDocument(
  frontmatter: Record<string, unknown>,
  body: string,
): string {
  const yaml = stringifyYaml(frontmatter, {
    lineWidth: 0,
    sortMapEntries: false,
  }).trimEnd();
  return `---\n${yaml}\n---\n\n${body.trim()}\n`;
}
