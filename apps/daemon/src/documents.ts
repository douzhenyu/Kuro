import matter from "gray-matter";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { z } from "zod";

/**
 * Home Repo documents are Markdown with YAML frontmatter: gray-matter reads the
 * frontmatter, `yaml` writes it, and Zod validates the result against the
 * core contracts (ADR-0009, ADR-0010).
 *
 * Only plain `---` and explicit `---yaml` fences are accepted. gray-matter's
 * default `---js`/`---javascript` engines evaluate code before Zod can run, so
 * the parser rejects those fences and disables every non-YAML engine as well.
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

function assertSafeFrontmatterFence(filePath: string, raw: string): void {
  if (!raw.startsWith("---")) return;
  const newline = raw.indexOf("\n");
  const openingLine = (newline === -1 ? raw : raw.slice(0, newline)).replace(
    /\r$/,
    "",
  );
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
 */
export function parseMarkdownFrontmatter(
  filePath: string,
  raw: string,
): { data: Record<string, unknown>; body: string } {
  assertSafeFrontmatterFence(filePath, raw);
  let parsed: matter.GrayMatterFile<string>;
  try {
    parsed = matter(raw, YAML_ONLY_MATTER_OPTIONS);
  } catch (error) {
    // A malformed frontmatter is an invalid DOCUMENT (400), not an internal
    // Daemon failure: reporting it as such keeps a bad file from looking like a
    // crash while still refusing to render it as knowledge.
    throw new InvalidDocumentError(filePath, [
      `<frontmatter>: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  const data =
    parsed.data && typeof parsed.data === "object"
      ? (parsed.data as Record<string, unknown>)
      : {};
  return { data, body: parsed.content.trim() };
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
