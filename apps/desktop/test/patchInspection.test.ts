import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  runGit,
  gitCommit,
  makeGitRepository,
  makeTempDir,
  removeDir,
} from "../../daemon/test/helpers.ts";
import {
  inspectPatch,
  normalizeDiffPath,
} from "../src/workbench/patchInspection.ts";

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

test("inspectPatch accepts standard added, deleted, single-line, and modified hunks", () => {
  const added = inspectPatch(
    [
      "diff --git a/new.ts b/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.ts",
      "@@ -0,0 +1,3 @@",
      "+a",
      "+b",
      "+c",
      "",
    ].join("\n"),
    ["new.ts"],
  );
  assert.equal(added.ok, true, JSON.stringify(added));

  const deleted = inspectPatch(
    [
      "diff --git a/old.ts b/old.ts",
      "deleted file mode 100644",
      "--- a/old.ts",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "-a",
      "-b",
      "-c",
      "",
    ].join("\n"),
    ["old.ts"],
  );
  assert.equal(deleted.ok, true, JSON.stringify(deleted));

  const single = inspectPatch(
    [
      "diff --git a/one.ts b/one.ts",
      "--- a/one.ts",
      "+++ b/one.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n"),
    ["one.ts"],
  );
  assert.equal(single.ok, true, JSON.stringify(single));
});

test("inspectPatch fails when expected files are not all covered", () => {
  const inspection = inspectPatch(VALID, ["src.ts", "other.ts"]);
  assert.equal(inspection.ok, false);
  if (!inspection.ok) assert.match(inspection.error, /other\.ts/);
  // Rename coverage includes both the old and the new path.
  const renamed = inspectPatch(
    [
      "diff --git a/old.ts b/new.ts",
      "similarity index 100%",
      "rename from old.ts",
      "rename to new.ts",
      "",
    ].join("\n"),
    ["old.ts", "new.ts"],
  );
  assert.equal(renamed.ok, true, JSON.stringify(renamed));
});

test("normalizeDiffPath decodes C-quoted UTF-8 and strips diff prefixes", () => {
  const chinese =
    '"a/\\346\\226\\207\\346\\241\\243/\\350\\257\\264\\346\\230\\216.md"';
  assert.equal(normalizeDiffPath(chinese), "文档/说明.md");
  assert.equal(normalizeDiffPath('"a/quote\\"name.ts"'), 'quote"name.ts');
  assert.equal(normalizeDiffPath('"b/dir/my file.ts"'), "dir/my file.ts");
  assert.equal(normalizeDiffPath("a/plain.ts"), "plain.ts");
});

test("inspectPatch covers paths with spaces, Unicode, and quotes", () => {
  const spacePatch = [
    'diff --git "a/dir/my file.ts" "b/dir/my file.ts"',
    '--- "a/dir/my file.ts"',
    '+++ "b/dir/my file.ts"',
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "",
  ].join("\n");
  assert.equal(
    inspectPatch(spacePatch, ["dir/my file.ts"]).ok,
    true,
  );

  const unicodePatch = [
    "diff --git a/文档/说明.md b/文档/说明.md",
    "--- a/文档/说明.md",
    "+++ b/文档/说明.md",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "",
  ].join("\n");
  assert.equal(inspectPatch(unicodePatch, ["文档/说明.md"]).ok, true);

  const quotePatch = [
    'diff --git "a/quote\\"name.ts" "b/quote\\"name.ts"',
    '--- "a/quote\\"name.ts"',
    '+++ "b/quote\\"name.ts"',
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "",
  ].join("\n");
  assert.equal(inspectPatch(quotePatch, ['quote"name.ts']).ok, true);
});

test("inspectPatch distinguishes an empty new file from a truncated one", () => {
  const empty = inspectPatch(
    [
      "diff --git a/empty.txt b/empty.txt",
      "new file mode 100644",
      "index 0000000..e69de29",
      "",
    ].join("\n"),
    ["empty.txt"],
  );
  assert.equal(empty.ok, true, JSON.stringify(empty));

  const truncated = inspectPatch(
    [
      "diff --git a/truncated.ts b/truncated.ts",
      "new file mode 100644",
      "index 1111111..2222222",
      "--- /dev/null",
      "+++ b/truncated.ts",
      "",
    ].join("\n"),
    ["truncated.ts"],
  );
  assert.equal(truncated.ok, false);
});

test("inspectPatch matches real Git diffs for space, Unicode, and quote filenames", async (t) => {
  const root = await makeTempDir("patch-real-paths");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "patch-paths");
  const files = ["dir/my file.ts", "文档/说明.md", 'quote"name.ts'];
  for (const file of files) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), "before\n", "utf8");
  }
  await runGit(repo, ["add", "--all"]);
  await gitCommit(repo, "test: add oddly named files");
  for (const file of files) {
    await writeFile(path.join(repo, file), "after\n", "utf8");
  }
  const patch = await runGit(repo, [
    "-c",
    "core.quotePath=false",
    "diff",
  ]);
  const inspection = inspectPatch(patch, files);
  assert.equal(inspection.ok, true, JSON.stringify(inspection));
  if (inspection.ok) assert.ok(inspection.files.length >= files.length);
});
