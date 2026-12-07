import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_IGNORED_DIRS,
  InvalidWorkspacePathError,
  WorkspaceFileNotFoundError,
  listWorkspaceBranches,
  listWorkspaceFiles,
  readWorkspaceFile,
} from "../src/workspace/fileService.ts";
import { TerminalService } from "../src/workspace/terminalService.ts";
import {
  makeGitRepository,
  makeTempDir,
  removeDir,
  runGit,
  waitFor,
} from "./helpers.ts";

/**
 * The workspace inspector and the interactive terminal.
 *
 * The file service is exercised against a real directory tree (ignored
 * directories, symlink escapes, entry caps, binary files), and the terminal is
 * exercised against a REAL OS pseudo-terminal: `isatty()`, `TIOCSWINSZ` resize,
 * `Ctrl+C`, and clean teardown are all observable only through a real PTY.
 */

const PYTHON_PTY_AVAILABLE =
  spawnSync("python3", ["-c", "import fcntl, os, pty, select, struct, termios"], {
    stdio: "ignore",
  }).status === 0;

async function makeTree(root: string, relative: string): Promise<string> {
  const target = path.join(root, relative);
  await mkdir(target, { recursive: true });
  return target;
}

async function makeFile(root: string, relative: string, content: string): Promise<string> {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  return target;
}

test("listWorkspaceFiles skips ignored and escaping entries and orders the tree", async (t) => {
  const root = await makeTempDir("kuro-files");
  const outside = await makeTempDir("kuro-files-outside");
  t.after(async () => {
    await removeDir(root);
    await removeDir(outside);
  });

  await makeFile(root, "a.txt", "alpha\n");
  await makeFile(root, "zebra.txt", "zebra\n");
  await makeFile(root, "src/index.ts", "export const index = 1;\n");
  await makeFile(root, "src/nested/deep.ts", "export const deep = 2;\n");
  await makeFile(root, ".git/config", "[core]\n");
  await makeFile(root, "node_modules/dep/index.js", "module.exports = 1;\n");
  await makeFile(root, "dist/bundle.js", "bundled\n");
  await makeFile(outside, "secret.txt", "do not read me\n");

  // A symlink that escapes the checkout is invisible; one that stays inside is
  // listed but never descended into.
  await symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
  await symlink(path.join(outside), path.join(root, "escape-dir"));
  await symlink(path.join(root, "a.txt"), path.join(root, "alias.txt"));
  await symlink(path.join(root, "src"), path.join(root, "src-alias"));

  const tree = await listWorkspaceFiles(root);
  assert.equal(tree.truncated, false);
  const paths = tree.entries.map((entry) => entry.path);

  assert.deepEqual(paths, [
    "src",
    "src/nested",
    "src/nested/deep.ts",
    "src/index.ts",
    "src-alias",
    "a.txt",
    "alias.txt",
    "zebra.txt",
  ]);
  assert.equal(paths.includes("escape-dir"), false, "an escaping symlink is skipped");
  assert.equal(paths.includes("node_modules"), false);
  assert.equal(paths.includes("dist"), false);
  assert.equal(paths.some((entry) => entry.startsWith(".git")), false);

  const alpha = tree.entries.find((entry) => entry.path === "a.txt");
  assert.equal(alpha?.kind, "file");
  assert.equal(alpha?.name, "a.txt");
  assert.equal(alpha?.sizeBytes, 6);
  assert.equal(tree.entries.find((entry) => entry.path === "src")?.sizeBytes, undefined);

  // The cap stops the walk and says so.
  const capped = await listWorkspaceFiles(root, { maxEntries: 2 });
  assert.equal(capped.entries.length, 2);
  assert.equal(capped.truncated, true);
});

test("readWorkspaceFile reads text, caps large files, detects binary, and refuses escapes", async (t) => {
  const root = await makeTempDir("kuro-read");
  const outside = await makeTempDir("kuro-read-outside");
  t.after(async () => {
    await removeDir(root);
    await removeDir(outside);
  });

  await makeFile(root, "README.md", "héllo\n");
  await makeFile(root, "long.txt", "abcdef");
  await makeFile(root, "split.txt", "aé");
  await makeFile(root, "notes.txt", "notes\n");
  await makeFile(root, ".git/config", "[core]\n");
  await writeFile(path.join(root, "blob.bin"), Buffer.from([1, 0, 2, 3]));
  await writeFile(path.join(outside, "secret.txt"), "secret\n", "utf8");
  await symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
  await mkdir(path.join(root, "folder"));

  const readme = await readWorkspaceFile(root, "README.md");
  assert.deepEqual(readme, {
    path: "README.md",
    content: "héllo\n",
    sizeBytes: 7,
    truncated: false,
    binary: false,
  });

  // Huge files are read as a bounded prefix, never loaded whole.
  const long = await readWorkspaceFile(root, "long.txt", { maxBytes: 3 });
  assert.equal(long.content, "abc");
  assert.equal(long.truncated, true);
  assert.equal(long.sizeBytes, 6, "the real size survives the cap");

  // The cap may cut a multi-byte character in half: that artifact is trimmed.
  const split = await readWorkspaceFile(root, "split.txt", { maxBytes: 2 });
  assert.equal(split.content, "a");
  assert.equal(split.truncated, true);

  const binary = await readWorkspaceFile(root, "blob.bin");
  assert.equal(binary.binary, true);
  assert.equal(binary.content, "");
  assert.equal(binary.sizeBytes, 4);

  // A nested path normalizes to POSIX form.
  const nested = await readWorkspaceFile(root, "./notes.txt");
  assert.equal(nested.path, "notes.txt");

  await assert.rejects(readWorkspaceFile(root, "../secret.txt"), (error: unknown) => {
    assert.ok(error instanceof InvalidWorkspacePathError);
    assert.equal(error.status, 400);
    assert.equal(error.code, "invalid_workspace_path");
    return true;
  });
  await assert.rejects(readWorkspaceFile(root, ".git/config"), InvalidWorkspacePathError);
  await assert.rejects(readWorkspaceFile(root, ".git"), InvalidWorkspacePathError);
  await assert.rejects(readWorkspaceFile(root, "..\\secret.txt"), InvalidWorkspacePathError);
  await assert.rejects(readWorkspaceFile(root, path.join(outside, "secret.txt")), InvalidWorkspacePathError);
  await assert.rejects(readWorkspaceFile(root, "   "), InvalidWorkspacePathError);
  // A symlink whose real target escapes the checkout is not a file in it.
  await assert.rejects(readWorkspaceFile(root, "escape.txt"), InvalidWorkspacePathError);

  await assert.rejects(readWorkspaceFile(root, "missing.txt"), (error: unknown) => {
    assert.ok(error instanceof WorkspaceFileNotFoundError);
    assert.equal(error.status, 404);
    assert.equal(error.code, "workspace_file_not_found");
    return true;
  });
  await assert.rejects(readWorkspaceFile(root, "folder"), WorkspaceFileNotFoundError);
});

test("listWorkspaceBranches answers the current branch and every local branch", async (t) => {
  const root = await makeTempDir("kuro-branches");
  t.after(() => removeDir(root));

  const repo = await makeGitRepository(root, "branches-repo");
  await runGit(repo, ["branch", "feature/pricing"]);
  await runGit(repo, ["branch", "zzz-last"]);

  const info = await listWorkspaceBranches(repo);
  assert.equal(info.current, "main");
  assert.deepEqual(info.branches, ["main", "feature/pricing", "zzz-last"]);

  await runGit(repo, ["checkout", "feature/pricing"]);
  const switched = await listWorkspaceBranches(repo);
  assert.equal(switched.current, "feature/pricing");
  assert.equal(switched.branches[0], "feature/pricing", "the current branch sorts first");

  assert.equal(DEFAULT_IGNORED_DIRS.has("node_modules"), true);
});

/** Collects terminal output and waits for a pattern, with a readable label. */
function terminalProbe() {
  const chunks: string[] = [];
  let exitCode: number | null | undefined;
  return {
    chunks,
    text: (): string => chunks.join(""),
    exitCode: (): number | null | undefined => exitCode,
    callbacks: {
      onOutput: (_terminalId: string, data: string): void => {
        chunks.push(data);
      },
      onExit: (_terminalId: string, code: number | null): void => {
        exitCode = code;
      },
    },
    async waitForOutput(pattern: RegExp, label: string): Promise<string> {
      return waitFor(
        async () => {
          const match = pattern.exec(chunks.join(""));
          return match === null ? null : match[0];
        },
        { label, timeoutMs: 20_000, intervalMs: 25 },
      );
    },
  };
}

test("a terminal really runs on an OS PTY: isatty, resize, Ctrl+C, clean exit", async (t) => {
  if (process.platform === "win32" || !PYTHON_PTY_AVAILABLE) {
    t.skip("a real POSIX PTY needs python3 on a POSIX host");
    return;
  }
  const cwd = await makeTempDir("kuro-pty");
  t.after(() => removeDir(cwd));

  const service = new TerminalService({
    shell: process.env.SHELL ?? "/bin/sh",
    ptyMode: "pty",
    escalationMs: 200,
  });
  const probe = terminalProbe();
  const info = service.open(
    { terminalId: "pty-1", threadId: "thread-pty", cwd, cols: 100, rows: 30 },
    probe.callbacks,
  );
  t.after(() => service.closeAll());
  assert.equal(info.pty, true, "the shell runs on a real pseudo-terminal");
  assert.equal(service.list("thread-pty").length, 1);

  // 1. The shell's stdout is a TTY. The `printf` form keeps the marker out of
  //    the echoed command line, so this can only match real command output.
  service.write("pty-1", "printf 'IS%sTTY=yes\\n' _\n");
  await probe.waitForOutput(/IS_TTY=yes/, "the shell to report a TTY on stdout");

  // 2. A resize reaches the kernel as a real TIOCSWINSZ.
  assert.equal(service.resize("pty-1", 132, 42), true);
  await new Promise((resolve) => setTimeout(resolve, 150));
  service.write("pty-1", "stty size\n");
  await probe.waitForOutput(/42 132/, "stty to report the resized terminal");
  assert.equal(probe.text().includes("100 30"), false, "the old size is gone");

  // 3. Ctrl+C interrupts the foreground job without killing the shell.
  service.write("pty-1", "sleep 5\n");
  await probe.waitForOutput(/sleep 5/, "the sleeping command to be echoed");
  await new Promise((resolve) => setTimeout(resolve, 200));
  service.write("pty-1", "\u0003");
  await new Promise((resolve) => setTimeout(resolve, 300));
  service.write("pty-1", "printf 'AFTER%sCTRL_C\\n' _\n");
  await probe.waitForOutput(/AFTER_CTRL_C/, "the shell to answer after Ctrl+C");

  // Its own pid, so teardown can prove the shell process is really gone.
  service.write("pty-1", "printf 'SHELL%sPID=%s\\n' _ $$\n");
  const reported = await probe.waitForOutput(/SHELL_PID=\d+/, "the shell to report its pid");
  const shellPid = Number.parseInt(reported.replace("SHELL_PID=", ""), 10);
  assert.equal(Number.isInteger(shellPid) && shellPid > 0, true);

  // 4. Closing ends the session exactly once and reaps the shell.
  assert.equal(service.close("pty-1"), true);
  assert.equal(service.list("thread-pty").length, 0);
  await waitFor(
    async () => (probe.exitCode() !== undefined ? true : null),
    { label: "onExit to fire", timeoutMs: 15_000, intervalMs: 25 },
  );
  await waitFor(
    async () => {
      try {
        process.kill(shellPid, 0);
        return null;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH" ? true : null;
      }
    },
    { label: "the shell process to be reaped", timeoutMs: 15_000, intervalMs: 25 },
  );
  assert.equal(service.close("pty-1"), false, "close is idempotent");
});

test("piped terminals keep working when a PTY is not requested", async (t) => {
  const cwd = await makeTempDir("kuro-pipe");
  t.after(() => removeDir(cwd));

  const service = new TerminalService({
    shell: process.env.SHELL ?? "/bin/sh",
    ptyMode: "pipe",
    escalationMs: 200,
  });
  const probe = terminalProbe();
  const info = service.open(
    { terminalId: "pipe-1", threadId: "thread-pipe", cwd, cols: 80, rows: 24 },
    probe.callbacks,
  );
  t.after(() => service.closeAll());
  assert.equal(info.pty, false);

  service.write("pipe-1", "echo PIPE_MODE_OK\n");
  await probe.waitForOutput(/PIPE_MODE_OK/, "the piped shell to echo the marker");
  assert.equal(service.resize("pipe-1", 120, 40), true, "a resize frame is still accepted");

  service.close("pipe-1");
  await waitFor(
    async () => (probe.exitCode() !== undefined ? true : null),
    { label: "the piped shell to exit", timeoutMs: 15_000, intervalMs: 25 },
  );
});

test("a linked worktree's .git FILE is not browsable either", async (t) => {
  const root = await makeTempDir("kuro-worktree-git");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "git-entry-repo");
  const worktree = path.join(root, "linked");
  await runGit(repo, [
    "worktree",
    "add",
    "--force",
    "-b",
    "kuro/thread-x",
    worktree,
    "HEAD",
  ]);

  const tree = await listWorkspaceFiles(worktree);
  assert.equal(tree.entries.some((entry) => entry.name === ".git"), false);
  assert.equal(tree.entries.some((entry) => entry.path === "README.md"), true);
  assert.equal(
    (await readWorkspaceFile(worktree, "README.md")).content,
    "# Business repo\n",
  );
  assert.equal(
    (await listWorkspaceBranches(worktree)).current,
    "kuro/thread-x",
    "the linked checkout reports its own branch",
  );
});
