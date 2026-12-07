import assert from "node:assert/strict";
import test from "node:test";
import {
  parseUnifiedPatch,
  toSplitRows,
  type DiffHunk,
} from "../src/features/inspector/diffParser.ts";

/**
 * The Inspector's Patch view renders `git diff` output verbatim, so the parser
 * owes it two guarantees: exact old/new line numbers, and a Split pairing that
 * puts a removed line opposite the line that replaced it.
 */

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,3 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  " const c = 4;",
  "@@ -10,2 +10,3 @@ function f() {",
  " ctx",
  "+added",
  " end",
  "\\ No newline at end of file",
].join("\n");

test("file headers are skipped and each hunk starts at its own line numbers", () => {
  const hunks = parseUnifiedPatch(PATCH);
  assert.equal(hunks.length, 2);

  const [first, second] = hunks;
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(first.header, "@@ -1,3 +1,3 @@");
  assert.equal(first.oldStart, 1);
  assert.equal(first.newStart, 1);
  assert.deepEqual(first.rows, [
    { kind: "ctx", oldLine: 1, newLine: 1, text: "const a = 1;" },
    { kind: "del", oldLine: 2, newLine: null, text: "const b = 2;" },
    { kind: "add", oldLine: null, newLine: 2, text: "const b = 3;" },
    { kind: "ctx", oldLine: 3, newLine: 3, text: "const c = 4;" },
  ]);

  assert.equal(second.oldStart, 10);
  assert.equal(second.newStart, 10);
  assert.deepEqual(second.rows, [
    { kind: "ctx", oldLine: 10, newLine: 10, text: "ctx" },
    { kind: "add", oldLine: null, newLine: 11, text: "added" },
    // The marker at the end of the patch belongs to this last line, on both
    // sides: the file simply has no trailing newline.
    {
      kind: "ctx",
      oldLine: 11,
      newLine: 12,
      text: "end",
      oldNoNewline: true,
      newNoNewline: true,
    },
  ]);
});

test('"\\ No newline at end of file" is a flag, never a row of its own', () => {
  const hunks = parseUnifiedPatch(PATCH);
  const texts = hunks.flatMap((hunk) => hunk.rows.map((row) => row.text));
  assert.ok(!texts.some((text) => text.includes("No newline")));
});

test("a no-newline marker is preserved on the side it follows", () => {
  const patch = [
    "@@ -1,2 +1,2 @@",
    "-old tail",
    "\\ No newline at end of file",
    "+new tail",
    "\\ No newline at end of file",
  ].join("\n");
  const [hunk] = parseUnifiedPatch(patch);
  assert.ok(hunk !== undefined);
  assert.deepEqual(hunk.rows, [
    { kind: "del", oldLine: 1, newLine: null, text: "old tail", oldNoNewline: true },
    { kind: "add", oldLine: null, newLine: 1, text: "new tail", newNoNewline: true },
  ]);

  // The flags travel with the rows into the Split pairing, one side each.
  const [row] = toSplitRows(hunk);
  assert.equal(row?.left?.oldNoNewline, true);
  assert.equal(row?.left?.newNoNewline, undefined);
  assert.equal(row?.right?.newNoNewline, true);
  assert.equal(row?.right?.oldNoNewline, undefined);
});

test("a removed line whose content starts with -- is not a file header", () => {
  const patch = [
    "--- a/x.sql",
    "+++ b/x.sql",
    "@@ -1,1 +1,1 @@",
    "--- old comment",
    "+++ new comment",
  ].join("\n");
  const [hunk] = parseUnifiedPatch(patch);
  assert.ok(hunk !== undefined);
  assert.deepEqual(hunk.rows, [
    { kind: "del", oldLine: 1, newLine: null, text: "-- old comment" },
    { kind: "add", oldLine: null, newLine: 1, text: "++ new comment" },
  ]);
});

test("an empty or binary patch yields no hunks", () => {
  assert.deepEqual(parseUnifiedPatch(""), []);
  assert.deepEqual(
    parseUnifiedPatch("Binary files a/logo.png and b/logo.png differ\n"),
    [],
  );
  assert.deepEqual(
    parseUnifiedPatch("diff --git a/x b/x\nindex 111..222 100644\n"),
    [],
  );
});

/** Builds a synthetic hunk so `toSplitRows` can be tested on its own. */
function hunk(rows: DiffHunk["rows"]): DiffHunk {
  return { header: "@@ -1,1 +1,1 @@", oldStart: 1, newStart: 1, rows };
}

test("context rows appear on both sides of the split view", () => {
  const rows = toSplitRows(
    hunk([{ kind: "ctx", oldLine: 1, newLine: 1, text: "same" }]),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.left?.text, "same");
  assert.equal(rows[0]?.right?.text, "same");
});

test("a del run is zipped with the add run that follows it", () => {
  const rows = toSplitRows(
    hunk([
      { kind: "del", oldLine: 1, newLine: null, text: "old A" },
      { kind: "del", oldLine: 2, newLine: null, text: "old B" },
      { kind: "add", oldLine: null, newLine: 1, text: "new A" },
      { kind: "add", oldLine: null, newLine: 2, text: "new B" },
    ]),
  );
  assert.deepEqual(
    rows.map((row) => [row.left?.text ?? null, row.right?.text ?? null]),
    [
      ["old A", "new A"],
      ["old B", "new B"],
    ],
  );
});

test("the shorter side of an unbalanced run is padded with null", () => {
  const fewerAdds = toSplitRows(
    hunk([
      { kind: "del", oldLine: 1, newLine: null, text: "old A" },
      { kind: "del", oldLine: 2, newLine: null, text: "old B" },
      { kind: "add", oldLine: null, newLine: 1, text: "new A" },
    ]),
  );
  assert.deepEqual(
    fewerAdds.map((row) => [row.left?.text ?? null, row.right?.text ?? null]),
    [
      ["old A", "new A"],
      ["old B", null],
    ],
  );

  const fewerDels = toSplitRows(
    hunk([
      { kind: "del", oldLine: 1, newLine: null, text: "old A" },
      { kind: "add", oldLine: null, newLine: 1, text: "new A" },
      { kind: "add", oldLine: null, newLine: 2, text: "new B" },
    ]),
  );
  assert.deepEqual(
    fewerDels.map((row) => [row.left?.text ?? null, row.right?.text ?? null]),
    [
      ["old A", "new A"],
      [null, "new B"],
    ],
  );
});

test("a pure addition or pure deletion still aligns one row per line", () => {
  const additions = toSplitRows(
    hunk([
      { kind: "add", oldLine: null, newLine: 1, text: "only new" },
      { kind: "ctx", oldLine: 1, newLine: 2, text: "same" },
    ]),
  );
  assert.deepEqual(
    additions.map((row) => [row.left?.text ?? null, row.right?.text ?? null]),
    [
      [null, "only new"],
      ["same", "same"],
    ],
  );

  const deletions = toSplitRows(
    hunk([
      { kind: "del", oldLine: 1, newLine: null, text: "only old" },
      { kind: "ctx", oldLine: 2, newLine: 1, text: "same" },
    ]),
  );
  assert.deepEqual(
    deletions.map((row) => [row.left?.text ?? null, row.right?.text ?? null]),
    [
      ["only old", null],
      ["same", "same"],
    ],
  );
});

test("a real patch splits into an equal number of paired rows", () => {
  const [first] = parseUnifiedPatch(PATCH);
  assert.ok(first !== undefined);
  const rows = toSplitRows(first);
  assert.deepEqual(
    rows.map((row) => [row.left?.text ?? null, row.right?.text ?? null]),
    [
      ["const a = 1;", "const a = 1;"],
      ["const b = 2;", "const b = 3;"],
      ["const c = 4;", "const c = 4;"],
    ],
  );
});
