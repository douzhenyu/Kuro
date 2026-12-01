import assert from "node:assert/strict";
import test from "node:test";
import {
  parseFrontmatter,
  splitFrontmatter,
} from "../src/frontmatter.ts";

test("a YAML mapping is frontmatter and the body stays byte-identical", () => {
  const raw = "---\nid: agent-1\nname: Agent One\n---\n\n# Body\n\nText\n";
  const parsed = parseFrontmatter(raw);
  assert.equal(parsed.status, "frontmatter");
  if (parsed.status !== "frontmatter") return;
  assert.deepEqual(parsed.block.data, { id: "agent-1", name: "Agent One" });
  assert.equal(parsed.block.body, "\n# Body\n\nText\n");
  assert.equal(parsed.block.lineEnding, "\n");
});

test("a leading BOM and CRLF line endings are preserved", () => {
  const raw = "\uFEFF---\r\nlocked: true\r\n---\r\n\r\nBody\r\n";
  const parsed = parseFrontmatter(raw);
  assert.equal(parsed.status, "frontmatter");
  if (parsed.status !== "frontmatter") return;
  assert.equal(parsed.block.bom, "\uFEFF");
  assert.equal(parsed.block.opening, "---");
  assert.equal(parsed.block.frontmatterText, "locked: true\r\n");
  assert.equal(parsed.block.closing, "---");
  assert.equal(parsed.block.lineEnding, "\r\n");
  assert.equal(parsed.block.body, "\r\nBody\r\n");
});

test("an empty frontmatter block is a valid empty mapping", () => {
  const parsed = parseFrontmatter("---\n---\nBody\n");
  assert.equal(parsed.status, "frontmatter");
  if (parsed.status !== "frontmatter") return;
  assert.deepEqual(parsed.block.data, {});
  assert.equal(parsed.block.body, "Body\n");
});

test("plain Markdown prose between horizontal rules is NOT frontmatter", () => {
  const raw =
    "---\n\nSome prose line one.\n\nSome prose line two.\n\n---\n\n# Heading\n";
  const parsed = parseFrontmatter(raw);
  assert.equal(parsed.status, "absent");
  // The whole document is body, so nothing between the rules can be hidden.
  assert.equal(splitFrontmatter(raw)?.frontmatterText.includes("Some prose"), true);
});

test("a YAML sequence between fences is prose, not metadata", () => {
  const parsed = parseFrontmatter("---\n- one\n- two\n---\n");
  assert.equal(parsed.status, "absent");
});

test("`---yaml` is an opening fence but NEVER a closing fence", () => {
  // No bare `---` closing line exists, so this is one body document whose
  // second line merely looks like a fence.
  const parsed = parseFrontmatter("---\n---yaml\nBody prose\n");
  assert.equal(parsed.status, "absent");
  assert.equal(splitFrontmatter("---\n---yaml\nBody prose\n"), null);

  // The explicit opening spelling still parses as YAML.
  const explicit = parseFrontmatter("---yaml\nid: x\n---\nBody\n");
  assert.equal(explicit.status, "frontmatter");
  if (explicit.status !== "frontmatter") return;
  assert.equal(explicit.block.opening, "---yaml");
  assert.deepEqual(explicit.block.data, { id: "x" });
});

test("YAML that does not parse is reported as invalid, never silently repaired", () => {
  const parsed = parseFrontmatter("---\nlocked: [unclosed\n---\n\nBody\n");
  assert.equal(parsed.status, "invalid");
  if (parsed.status !== "invalid") return;
  assert.ok(parsed.issues.length > 0);
});
