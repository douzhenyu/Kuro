import matter from "gray-matter";
import { stringify as stringifyYaml } from "yaml";
import type { z } from "zod";

/**
 * Home Repo documents are Markdown with YAML frontmatter: gray-matter reads the
 * frontmatter, `yaml` writes it, and Zod validates the result against the
 * core contracts (ADR-0009, ADR-0010).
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

export function parseDocument<T>(
  filePath: string,
  raw: string,
  schema: z.ZodType<T>,
): ParsedDocument<T> {
  const parsed = matter(raw);
  const result = schema.safeParse(parsed.data);
  if (!result.success) {
    throw new InvalidDocumentError(
      filePath,
      result.error.issues.map(
        (issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`,
      ),
    );
  }
  return { data: result.data, body: parsed.content.trim() };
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
