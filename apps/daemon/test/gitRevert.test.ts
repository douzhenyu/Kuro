import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { gitRevert } from "../src/git.ts";
import {
  makeTempDir,
  removeDir,
  runGit,
  gitCommit,
} from "./helpers.ts";

/**
 * The Evolution rollback plumbing (ADR-0003, ADR-0009): a revert must only ever
 * commit the reverted document and must never touch the user's staged state —
 * not on success, not on conflict, and not when the commit step fails.
 */
async function repo(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await makeTempDir("git-revert");
  t.after(() => removeDir(root));
  const cwd = path.join(root, "home");
  await runGit(root, ["init", "--initial-branch=main", cwd]);
  await writeFile(path.join(cwd, "a.md"), "one\n", "utf8");
  await writeFile(path.join(cwd, "b.md"), "base\n", "utf8");
  await runGit(cwd, ["add", "--all"]);
  await gitCommit(cwd, "chore: base");
  await writeFile(path.join(cwd, "a.md"), "one\ntwo\n", "utf8");
  await runGit(cwd, ["add", "--", "a.md"]);
  await gitCommit(cwd, "evolution(habit): append a rule");
  return cwd;
}

async function staged(cwd: string): Promise<string[]> {
  const output = await runGit(cwd, ["diff", "--cached", "--name-only"]);
  return output.split("\n").filter(Boolean);
}

test("a revert commits only the reverted document and preserves a staged edit", async (t) => {
  const cwd = await repo(t);
  const head = await runGit(cwd, ["rev-parse", "HEAD"]);
  const userStaged = "base\n- a user rule still staged\n";
  await writeFile(path.join(cwd, "b.md"), userStaged, "utf8");
  await runGit(cwd, ["add", "--", "b.md"]);

  const commit = await gitRevert({
    cwd,
    commit: head,
    paths: ["a.md"],
    message: "revert(evolution): test",
  });

  assert.notEqual(commit, head);
  assert.equal(
    await readFile(path.join(cwd, "a.md"), "utf8"),
    "one\n",
    "the reverted document is restored",
  );
  assert.equal(
    await runGit(cwd, ["show", "--name-only", "--format=", commit]).then(
      (output) => output.split("\n").filter(Boolean).join(","),
    ),
    "a.md",
    "the revert commit contains only the reverted document",
  );
  assert.deepEqual(await staged(cwd), ["b.md"]);
  assert.equal(await readFile(path.join(cwd, "b.md"), "utf8"), userStaged);
});

test("a revert names a path the commit never changed: nothing is swept and the worktree is restored", async (t) => {
  const cwd = await repo(t);
  const head = await runGit(cwd, ["rev-parse", "HEAD"]);
  const beforeA = await readFile(path.join(cwd, "a.md"), "utf8");
  const userStaged = "base\n- a user rule still staged\n";
  await writeFile(path.join(cwd, "b.md"), userStaged, "utf8");
  await runGit(cwd, ["add", "--", "b.md"]);

  await assert.rejects(
    () =>
      gitRevert({
        cwd,
        commit: head,
        // `b.md` is NOT what the commit changed; committing it would sweep the
        // user's staged edit into Kuro's revert commit.
        paths: ["b.md"],
        message: "revert(evolution): mismatched",
      }),
    /outside the declared paths/,
  );

  assert.equal(await runGit(cwd, ["rev-parse", "HEAD"]), head, "no commit was made");
  assert.equal(
    await readFile(path.join(cwd, "a.md"), "utf8"),
    beforeA,
    "the reverse-applied worktree change was restored",
  );
  assert.deepEqual(await staged(cwd), ["b.md"]);
  assert.equal(await readFile(path.join(cwd, "b.md"), "utf8"), userStaged);
});
