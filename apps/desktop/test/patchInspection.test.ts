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
  decodeDiffPath,
  diffDisplayPaths,
  inspectPatch,
  normalizeDiffPath,
} from "../src/workbench/patchInspection.ts";
import { safeReadConfigArgs } from "../../daemon/src/git.ts";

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
  const files = [
    "dir/my file.ts",
    "文档/说明.md",
    'quote"name.ts',
    "trailing ",
    'emoji😀"x.ts',
  ];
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
  const displayed = diffDisplayPaths(patch);
  for (const file of files) {
    assert.ok(displayed.includes(file), `display path covers ${file}`);
  }
  assert.ok(!displayed.some((path) => path.includes('\\"')));
});

test("inspectPatch does not double-strip a real a/ directory", () => {
  const patch = [
    "diff --git a/a/nested.txt b/a/nested.txt",
    "--- a/a/nested.txt",
    "+++ b/a/nested.txt",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "",
  ].join("\n");
  assert.equal(inspectPatch(patch, ["nested.txt"]).ok, false);
  assert.equal(inspectPatch(patch, ["a/nested.txt"]).ok, true);
  assert.deepEqual(diffDisplayPaths(patch), ["a/nested.txt"]);
});

test("inspectPatch accepts an empty blob at a 12-character abbreviation", () => {
  const inspection = inspectPatch(
    [
      "diff --git a/empty b/empty",
      "new file mode 100644",
      "index 000000000000..e69de29bb2d1",
      "",
    ].join("\n"),
    ["empty"],
  );
  assert.equal(inspection.ok, true, JSON.stringify(inspection));
});

test("inspectPatch rejects a non-empty index line with no hunks", () => {
  const inspection = inspectPatch(
    [
      "diff --git a/x.ts b/x.ts",
      "new file mode 100644",
      "index 1111111..2222222",
      "",
    ].join("\n"),
    ["x.ts"],
  );
  assert.equal(inspection.ok, false);
});

test("decodeDiffPath preserves (and decodes) trailing spaces, emoji, and quotes", () => {
  assert.equal(decodeDiffPath("trailing "), "trailing ");
  assert.equal(decodeDiffPath('"a/emoji\\360\\237\\230\\200\\"x.ts"'), 'a/emoji😀"x.ts');
  assert.equal(decodeDiffPath('"b/quote\\"name.ts"\t'), 'b/quote"name.ts');
});

test("inspectPatch handles paths containing ' b/' exactly", () => {
  const modified = [
    "diff --git a/section b/summary.md b/section b/summary.md",
    "--- a/section b/summary.md\t",
    "+++ b/section b/summary.md\t",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "",
  ].join("\n");
  assert.equal(inspectPatch(modified, ["section b/summary.md"]).ok, true);
  assert.equal(inspectPatch(modified, ["summary.md"]).ok, false);
  assert.deepEqual(diffDisplayPaths(modified), ["section b/summary.md"]);

  const emptyAdd = [
    "diff --git a/section b/summary.md b/section b/summary.md",
    "new file mode 100644",
    "index 0000000..e69de29",
    "",
  ].join("\n");
  assert.equal(inspectPatch(emptyAdd, ["section b/summary.md"]).ok, true);
  assert.deepEqual(diffDisplayPaths(emptyAdd), ["section b/summary.md"]);

  const emptyDelete = [
    "diff --git a/section b/summary.md b/section b/summary.md",
    "deleted file mode 100644",
    "index e69de29..0000000",
    "",
  ].join("\n");
  assert.equal(inspectPatch(emptyDelete, ["section b/summary.md"]).ok, true);
  assert.deepEqual(diffDisplayPaths(emptyDelete), ["section b/summary.md"]);

  const dir = [
    "diff --git a/dir b/file b/dir b/file",
    "--- a/dir b/file\t",
    "+++ b/dir b/file\t",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "",
  ].join("\n");
  assert.equal(inspectPatch(dir, ["dir b/file"]).ok, true);
  assert.equal(inspectPatch(dir, ["file"]).ok, false);
  assert.deepEqual(diffDisplayPaths(dir), ["dir b/file"]);
});

test("a quoted rename displays the decoded NEW path", () => {
  const patch = [
    'diff --git "a/old\\"name.ts" "b/new\\"name.ts"',
    "similarity index 100%",
    'rename from "old\\"name.ts"',
    'rename to "new\\"name.ts"',
    "",
  ].join("\n");
  const inspection = inspectPatch(patch, ['old"name.ts', 'new"name.ts']);
  assert.equal(inspection.ok, true, JSON.stringify(inspection));
  assert.deepEqual(
    diffDisplayPaths(patch, inspection.ok ? inspection.files : []),
    ['new"name.ts'],
  );
});

test("safeReadConfigArgs pins diff prefixes against diff.noprefix/mnemonicPrefix", async (t) => {
  const root = await makeTempDir("prefix-pin");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "prefix-repo");
  await runGit(repo, ["config", "diff.noprefix", "true"]);
  await runGit(repo, ["config", "diff.mnemonicPrefix", "true"]);
  const base = await runGit(repo, ["rev-parse", "HEAD"]);
  await writeFile(path.join(repo, "empty"), "", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitCommit(repo, "test: add an empty file");
  const args = await safeReadConfigArgs(repo);
  const patch = await runGit(repo, [
    ...args,
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    `${base}..HEAD`,
  ]);
  assert.match(patch, /diff --git a\/empty b\/empty/);
  assert.equal(inspectPatch(patch, ["empty"]).ok, true);
});
