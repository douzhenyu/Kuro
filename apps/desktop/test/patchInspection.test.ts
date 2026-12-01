import assert from "node:assert/strict";
import test from "node:test";
import { inspectPatch } from "../src/workbench/patchInspection.ts";

const VALID = [
  "diff --git a/src.ts b/src.ts",
  "index 1111111..2222222 100644",
  "--- a/src.ts",
  "+++ b/src.ts",
  "@@ -1,2 +1,2 @@",
  "-export const a = 1;",
  "+export const a = 2;",
  " export const b = 2;",
  "",
].join("\n");

test("inspectPatch accepts a complete unified diff", () => {
  const inspection = inspectPatch(VALID, ["src.ts"]);
  assert.equal(inspection.ok, true);
  if (inspection.ok) {
    assert.equal(inspection.files.length, 1);
    assert.equal(inspection.files[0]?.newPath, "src.ts");
  }
});

test("inspectPatch treats an empty patch as a failure when files are expected", () => {
  const expected = inspectPatch("", ["src.ts"]);
  assert.equal(expected.ok, false);
  const empty = inspectPatch("", []);
  assert.equal(empty.ok, true);
  if (empty.ok) assert.deepEqual(empty.files, []);
});

test("inspectPatch rejects a header-only truncated patch", () => {
  const inspection = inspectPatch("diff --git a/src.ts b/src.ts\n");
  assert.equal(inspection.ok, false);
});

test("inspectPatch rejects a hunk header with no parsed hunk", () => {
  const inspection = inspectPatch(
    [
      "diff --git a/src.ts b/src.ts",
      "--- a/src.ts",
      "+++ b/src.ts",
      "@@ -1 +1 @@",
      "",
    ].join("\n"),
  );
  assert.equal(inspection.ok, false);
});

test("inspectPatch rejects hunk line counts that disagree with the declaration", () => {
  const inspection = inspectPatch(
    [
      "diff --git a/src.ts b/src.ts",
      "--- a/src.ts",
      "+++ b/src.ts",
      "@@ -1,3 +1,3 @@",
      "-a",
      "+b",
      " c",
      "",
    ].join("\n"),
  );
  assert.equal(inspection.ok, false);
  if (!inspection.ok) assert.match(inspection.error, /hunk 行数/);
});

test("inspectPatch accepts metadata-only binary/mode blocks without hunks", () => {
  const inspection = inspectPatch(
    [
      "diff --git a/p.png b/p.png",
      "index 1111111..2222222 100644",
      "Binary files a/p.png and b/p.png differ",
      "",
    ].join("\n"),
    ["p.png"],
  );
  assert.equal(inspection.ok, true);
});

test("inspectPatch rejects a multi-file patch truncated after a header", () => {
  const inspection = inspectPatch(`${VALID}diff --git a/other.ts b/other.ts\n`);
  assert.equal(inspection.ok, false);
});
