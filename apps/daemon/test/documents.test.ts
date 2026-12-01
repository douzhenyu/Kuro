import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { InvalidDocumentError, parseDocument } from "../src/documents.ts";

const schema = z.object({ id: z.string().min(1), title: z.string().min(1) });

test("plain and explicit YAML fences parse through the hardened YAML engine", () => {
  const plain = parseDocument(
    "agent.md",
    "---\nid: solo-engineer\ntitle: Solo Engineer\n---\n\nBody text\n",
    schema,
  );
  assert.deepEqual(plain.data, {
    id: "solo-engineer",
    title: "Solo Engineer",
  });
  assert.equal(plain.body, "Body text");

  const explicit = parseDocument(
    "agent.md",
    "---yaml\nid: code-reviewer\ntitle: Code Reviewer\n---\nReview only.\n",
    schema,
  );
  assert.deepEqual(explicit.data, {
    id: "code-reviewer",
    title: "Code Reviewer",
  });
});

test("JavaScript frontmatter is rejected before any executable engine can run", () => {
  const marker = `__kuro_js_frontmatter_${process.pid}_${Date.now()}`;
  const raw = `---js\n(globalThis[${JSON.stringify(marker)}] = true), { id: "evil", title: "Evil" }\n---\n\nBody\n`;

  assert.throws(
    () => parseDocument("evil.md", raw, schema),
    (error: unknown) =>
      error instanceof InvalidDocumentError &&
      /unsupported frontmatter fence/.test(error.message),
  );
  assert.equal(
    (globalThis as Record<string, unknown>)[marker],
    undefined,
    "frontmatter code must never execute",
  );
});

test("every non-YAML frontmatter language is rejected", () => {
  for (const language of ["javascript", "json", "toml", "js "]) {
    const raw = `---${language}\nid: x\ntitle: y\n---\nBody\n`;
    assert.throws(
      () => parseDocument("evil.md", raw, schema),
      InvalidDocumentError,
      `---${language} must be rejected`,
    );
  }
});

test("Zod failures remain InvalidDocumentError with field-level issues", () => {
  assert.throws(
    () =>
      parseDocument(
        "broken.md",
        "---\nid: ''\n---\nBody\n",
        schema,
      ),
    (error: unknown) =>
      error instanceof InvalidDocumentError &&
      error.issues.some((issue) => issue.startsWith("id:")),
  );
});
