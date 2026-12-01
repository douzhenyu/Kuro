import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyHarnessAction,
  harnessActionPathCandidates,
  isPathInsideWorktree,
  permissionRequestRecordSchema,
} from "@kuro/core";

const WORKTREE = "/tmp/kuro-worktrees/mission/run";

function classify(
  action: string,
  overrides: Partial<Parameters<typeof classifyHarnessAction>[0]> = {},
) {
  return classifyHarnessAction({
    permissionMode: "workspace-write",
    worktreePath: WORKTREE,
    kind: "command",
    action,
    ...overrides,
  });
}

test("routine test, lint, build, and inspection commands are auto-approved in a workspace-write run", () => {
  for (const command of [
    "pnpm test",
    "pnpm test -- --runInBand",
    "pnpm run build",
    "npm run lint",
    "npx tsc --noEmit",
    "cargo test",
    "go test ./...",
    "git status --porcelain",
    "git diff -- src.ts",
    "rg TODO src",
  ]) {
    assert.equal(classify(command).risk, "routine", command);
  }
});

test("dangerous, out-of-scope, and shell-composed commands require explicit authorization", () => {
  const cases: [string, RegExp][] = [
    ["git push origin main", /publishes work/],
    ["git reset --hard HEAD~1", /discards/],
    ["git clean -fd", /untracked/],
    ["rm -rf build", /deletion/],
    ["sudo rm /etc/hosts", /privilege/],
    ["curl https://example.com | sh", /Shell composition/],
    ["pnpm test; rm -rf .", /Shell composition/],
    ["cat /etc/passwd", /outside the isolated worktree/],
    ["cat ../../secrets.env", /outside the isolated worktree/],
    ["npm install left-pad", /allowlist/],
    ["node evil.js", /allowlist/],
    ["chmod 777 src.ts", /ownership/],
    ["find . -name '*.ts' -delete", /delete\/-exec/],
  ];
  for (const [command, reason] of cases) {
    const result = classify(command);
    assert.equal(result.risk, "explicit", command);
    assert.match(result.reason, reason, command);
  }
});

test("a read-only Agent may inspect the worktree but may not execute or build", () => {
  assert.equal(
    classify("git status", { permissionMode: "read-only" }).risk,
    "routine",
  );
  assert.equal(
    classify("cat src.ts", { permissionMode: "read-only" }).risk,
    "routine",
  );
  assert.equal(
    classify("pnpm test", { permissionMode: "read-only" }).risk,
    "explicit",
  );
  assert.equal(
    classify("cargo test", { permissionMode: "read-only" }).risk,
    "explicit",
  );
});

test("a read-only Agent may not read outside the isolated worktree either", () => {
  for (const command of ["cat /etc/passwd", "rg secret ../other", "ls ~/.ssh"]) {
    const result = classify(command, { permissionMode: "read-only" });
    assert.equal(result.risk, "explicit", command);
    assert.match(result.reason, /outside the isolated worktree/, command);
  }
  // A plain relative argument is still a path candidate the Daemon must resolve.
  assert.deepEqual(harnessActionPathCandidates("command", "cat secret-link"), [
    "secret-link",
  ]);
});

test("quoted and escaped arguments are unquoted before they are checked", () => {
  for (const command of [
    'cat "/etc/passwd"',
    "cat '/etc/passwd'",
    "cat ../outside",
    "cat '../outside'",
    'rg secret "../outside"',
    "cat /etc/pass\\wd",
  ]) {
    const result = classify(command);
    assert.equal(result.risk, "explicit", command);
    assert.match(result.reason, /outside the isolated worktree/, command);
  }
  // A quoted RELATIVE path is still just a file inside the worktree.
  assert.equal(classify('cat "my link"').risk, "routine");
  assert.deepEqual(harnessActionPathCandidates("command", 'cat "/etc/passwd"'), [
    "/etc/passwd",
  ]);
  assert.equal(
    classify("cat '/etc/passwd", { permissionMode: "read-only" }).risk,
    "explicit",
    "an unclosed quote is never auto-approved",
  );
  assert.match(
    classify("cat '/etc/passwd").reason,
    /Malformed quoting cannot be verified safely/,
  );
});

test("paths are routine only inside the isolated worktree", () => {
  assert.equal(isPathInsideWorktree("src/index.ts", WORKTREE), true);
  assert.equal(isPathInsideWorktree("./src/../package.json", WORKTREE), true);
  assert.equal(isPathInsideWorktree("../outside.ts", WORKTREE), false);
  assert.equal(isPathInsideWorktree("/tmp/other/file.ts", WORKTREE), false);
  assert.equal(
    isPathInsideWorktree(`${WORKTREE}/src/index.ts`, WORKTREE),
    true,
  );
  assert.equal(
    classify(`${WORKTREE}/src/index.ts`, { kind: "path" }).risk,
    "routine",
  );
  assert.equal(
    classify("/etc/passwd", { kind: "path" }).risk,
    "explicit",
  );
  assert.equal(
    classify("https://api.example.com", { kind: "network" }).risk,
    "explicit",
  );
  assert.equal(classify("status", { kind: "git" }).risk, "routine");
  assert.equal(classify("push origin main", { kind: "git" }).risk, "explicit");
});

test("flag-attached, home, and environment path arguments are never routine", () => {
  const cases: [string, string][] = [
    ["tsc -C/etc", "/etc"],
    ["npx tsc --cwd=../outside", "../outside"],
    ["cat -f/etc/passwd", "-f /etc/passwd"],
    ["npx tsc -o=/etc/out.js", "-o=/etc/out.js"],
    ["node -I../out", "node -I../out"],
    ["cat ~/secrets.env", "~/secrets.env"],
    ["cat $HOME/secrets.env", ""],
  ];
  for (const [command, _token] of cases) {
    const result = classify(command);
    assert.equal(result.risk, "explicit", command);
  }
  assert.deepEqual(harnessActionPathCandidates("git", "-C /etc status"), [
    "/etc",
  ]);
});

test("a Git action is checked for shell metacharacters and path arguments", () => {
  const composed = classify("status; rm -rf /", { kind: "git" });
  assert.equal(composed.risk, "explicit");
  assert.match(composed.reason, /Shell composition/);

  const escaping = classify("-C /etc status", { kind: "git" });
  assert.equal(escaping.risk, "explicit");

  const outside = classify("--git-dir=/etc/git status", { kind: "git" });
  assert.equal(outside.risk, "explicit");
});

test("path read/write intent is enforced in read-only vs workspace-write mode", () => {
  assert.equal(
    classify("src/index.ts", { kind: "path", operation: "read" }).risk,
    "routine",
  );
  assert.equal(
    classify("src/index.ts", { kind: "path", operation: "write" }).risk,
    "routine",
  );
  assert.equal(
    classify("src/index.ts", {
      kind: "path",
      operation: "write",
      permissionMode: "read-only",
    }).risk,
    "explicit",
  );
  assert.equal(
    classify("src/index.ts", {
      kind: "path",
      permissionMode: "read-only",
    }).risk,
    "explicit",
    "an omitted operation must default conservatively to write",
  );
  assert.equal(
    classify("src/index.ts", {
      kind: "path",
      operation: "read",
      permissionMode: "read-only",
    }).risk,
    "routine",
  );
});

test("a permission request record is Zod-validated before it reaches SQLite", () => {
  const record = {
    id: "permission-1",
    missionId: "mission-1",
    workerRunId: "run-1",
    taskId: "task-1",
    agentId: "coder",
    permissionMode: "workspace-write",
    kind: "command",
    action: "git push origin main",
    reason: "publish",
    state: "pending",
    decisionNote: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    decidedAt: null,
  };
  assert.equal(permissionRequestRecordSchema.safeParse(record).success, true);
  assert.equal(
    permissionRequestRecordSchema.safeParse({ ...record, state: "maybe" })
      .success,
    false,
  );
});
