import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  lstat,
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { HarnessRunRequest } from "@kuro/core";
import {
  DocumentDirtyError,
  ExternalSkillsPathConflictError,
  HomeRepo,
  HomeRepoProcessLock,
  type HomeRepoOptions,
} from "../src/homeRepo.ts";
import { gitGitDirectory } from "../src/git.ts";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  getJson,
  gitCommit,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  runGit,
  waitFor,
} from "./helpers.ts";

const validAgent = {
  name: "Review Agent",
  role: "Reviews diffs for correctness",
  harness: "claude" as const,
  skills: [] as string[],
  permissionMode: "read-only" as const,
  locked: false,
  args: [] as string[],
  worktreePreference: "auto" as const,
  instructions: "Review the diff and report concrete findings.",
};

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function cleanStatus(repo: string): Promise<void> {
  assert.equal(await runGit(repo, ["status", "--porcelain"]), "");
}

async function makeHome(
  t: TestContext,
  prefix: string,
  options: Partial<HomeRepoOptions> = {},
): Promise<{ homeRepoPath: string; homeRepo: HomeRepo }> {
  const root = await makeTempDir(prefix);
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    externalSkillsDirs: [],
    ...options,
  });
  await homeRepo.init();
  return { homeRepoPath, homeRepo };
}

/** A PID whose process has definitely exited, so `kill(pid, 0)` throws ESRCH. */
async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
    stdio: "ignore",
  });
  const pid = child.pid;
  assert.ok(pid);
  await once(child, "exit");
  return pid;
}

async function readJsonFile<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

/**
 * Registers a Project through the Daemon and returns its binding plus the
 * business repository path.
 */
async function setupDaemon(
  t: TestContext,
  options: {
    prefix?: string;
    externalSkillsDirs?: string[];
    adapters?: FakeHarnessAdapter[];
    worktreesRoot?: string;
  } = {},
) {
  const root = await makeTempDir(options.prefix ?? "round2");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root, "business-repo");
  const adapters = options.adapters ?? [new FakeHarnessAdapter()];
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    ...(options.worktreesRoot !== undefined
      ? { worktreesRoot: options.worktreesRoot }
      : { worktreesRoot: path.join(root, "worktrees") }),
    port: 0,
    adapters,
    externalSkillsDirs: options.externalSkillsDirs ?? [],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  return { root, homeRepoPath, businessRepo, daemon, url };
}

async function registerProject(
  url: string,
  businessRepo: string,
  extra: Record<string, unknown> = {},
): Promise<{ id: string }> {
  const response = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Round 2 Project",
    path: businessRepo,
    ...extra,
  });
  assert.equal(response.status, 201);
  return response.body;
}

async function startCompletedMission(
  url: string,
  projectId: string,
  objective = "Do the work",
): Promise<{ id: string }> {
  const started = await postJson<{ mission: { id: string } }>(
    `${url}/api/missions`,
    { projectId, objective },
  );
  assert.equal(started.status, 202);
  return waitFor(
    async () => {
      const detail = await getJson<{
        mission: { id: string; state: string; failureReason: string | null };
      }>(`${url}/api/missions/${started.body.mission.id}`);
      if (detail.body.mission.state === "failed") {
        assert.fail(
          `Mission failed: ${detail.body.mission.failureReason ?? "unknown"}`,
        );
      }
      return detail.body.mission.state === "completed"
        ? detail.body.mission
        : null;
    },
    { label: "completed Mission", timeoutMs: 20_000 },
  );
}

// ---------------------------------------------------------------------------
// P1 #1: unified transaction preserves worktree bytes AND staged index entry
// ---------------------------------------------------------------------------

test("P1/S1: a failed mutation restores the working tree AND the pre-existing staged index blob", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "staged-rollback");
  await homeRepo.createAgent({ ...validAgent, id: "staged-agent" });
  const agentPath = path.join(homeRepoPath, "agents", "staged-agent.md");
  const committed = await readFile(agentPath, "utf8");

  // The user stages a custom version...
  const stagedBytes = committed.replace(
    "Reviews diffs for correctness",
    "Staged custom role",
  );
  await writeFile(agentPath, stagedBytes, "utf8");
  await runGit(homeRepoPath, ["add", "--", "agents/staged-agent.md"]);
  const stagedBlob = await runGit(homeRepoPath, [
    "show",
    ":agents/staged-agent.md",
  ]);
  // ...and then edits the working tree differently, leaving `MM` in status.
  const worktreeBytes = committed.replace(
    "Reviews diffs for correctness",
    "Working tree role",
  );
  await writeFile(agentPath, worktreeBytes, "utf8");
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain", "--", "agents/staged-agent.md"]),
    "MM agents/staged-agent.md",
  );

  // A directory squatting on the branch ref lock makes the COMMIT fail after
  // `git add` has already staged Kuro's write: the rollback must restore both
  // the working tree and the user's own staged blob.
  const refLock = path.join(homeRepoPath, ".git", "refs", "heads", "main.lock");
  await mkdir(refLock, { recursive: true });
  try {
    await assert.rejects(
      homeRepo.updateAgent("staged-agent", {
        ...validAgent,
        role: "Kuro write that must not commit",
      }),
      /cannot lock ref|Unable to create|File exists/i,
    );
  } finally {
    await rm(refLock, { recursive: true, force: true });
  }

  assert.equal(
    await readFile(agentPath, "utf8"),
    worktreeBytes,
    "the user's working-tree bytes come back verbatim",
  );
  assert.equal(
    await runGit(homeRepoPath, ["show", ":agents/staged-agent.md"]),
    stagedBlob,
    "the user's pre-existing staged version is preserved verbatim",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain", "--", "agents/staged-agent.md"]),
    "MM agents/staged-agent.md",
    "the rollback never resets the path to HEAD",
  );

  // A retry works and commits exactly this document.
  const updated = await homeRepo.updateAgent("staged-agent", {
    ...validAgent,
    role: "Committed role",
  });
  assert.equal(updated.role, "Committed role");
  assert.equal(
    await runGit(homeRepoPath, ["show", "--pretty=format:", "--name-only", "HEAD"]),
    "agents/staged-agent.md",
  );
});

test("P1/S1: a failed delete restores a tracked file together with its staged index entry", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "delete-rollback");
  await homeRepo.createAgent({ ...validAgent, id: "delete-me" });
  const agentPath = path.join(homeRepoPath, "agents", "delete-me.md");

  // Hold the Git index so `git rm` fails after the working-tree file is gone.
  const indexLock = path.join(homeRepoPath, ".git", "index.lock");
  await writeFile(indexLock, "locked\n", "utf8");
  try {
    await assert.rejects(homeRepo.deleteAgent("delete-me"));
  } finally {
    await rm(indexLock, { force: true });
  }
  assert.equal(
    await exists(agentPath),
    true,
    "a failed `git rm` restores the deleted document",
  );
  await cleanStatus(homeRepoPath);
  await homeRepo.deleteAgent("delete-me");
  assert.equal(await exists(agentPath), false);
  await cleanStatus(homeRepoPath);
});

// ---------------------------------------------------------------------------
// P1 #2: cross-process lock
// ---------------------------------------------------------------------------

test("P1/S6: the lock lives in the real Git dir of a linked worktree and never reclaims a live PID", async (t) => {
  const root = await makeTempDir("linked-lock");
  t.after(() => removeDir(root));
  const repo = path.join(root, "repo");
  await runGit(root, ["init", "--initial-branch=main", repo]);
  await writeFile(
    path.join(repo, "kuro-home.yaml"),
    "schema: kuro-home-repo\nversion: 1\n",
  );
  await writeFile(path.join(repo, "README.md"), "# Repo\n", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitCommit(repo, "chore: kuro marker");
  const worktree = path.join(root, "worktree");
  await runGit(repo, ["worktree", "add", "--detach", worktree, "HEAD"]);

  // `.git` is a FILE in a linked worktree.
  assert.equal((await lstat(path.join(worktree, ".git"))).isFile(), true);
  const gitDirectory = await gitGitDirectory(worktree);
  assert.ok(gitDirectory);
  assert.ok(
    gitDirectory.includes(`${path.sep}worktrees${path.sep}`),
    `expected the real per-worktree Git dir, got ${gitDirectory}`,
  );

  const homeRepo = new HomeRepo({
    path: worktree,
    externalSkillsDirs: [],
    lockTimeoutMs: 250,
  });
  await homeRepo.init();

  const lockPath = path.join(gitDirectory, "kuro-home.lock");
  // A dead owner's lock is reclaimed, proving the worktree mutation took it.
  const deadPid = await exitedPid();
  await writeFile(
    lockPath,
    JSON.stringify({
      pid: deadPid,
      token: "dead-token",
      createdAt: "2000-01-01T00:00:00.000Z",
    }),
    "utf8",
  );
  const created = await homeRepo.createAgent({
    ...validAgent,
    id: "worktree-agent",
  });
  assert.equal(created.id, "worktree-agent");
  assert.equal(await exists(lockPath), false, "the dead lock is gone again");

  // A live owner is NEVER reclaimed, even when its payload is ancient.
  await writeFile(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      token: "live-token",
      createdAt: "2000-01-01T00:00:00.000Z",
    }),
    "utf8",
  );
  await assert.rejects(
    homeRepo.createAgent({ ...validAgent, id: "blocked-agent" }),
    /Timed out waiting for the Home Repo mutation lock/,
  );
  assert.equal(
    (await readJsonFile<{ token: string }>(lockPath)).token,
    "live-token",
    "a live PID's lock is never stolen, whatever its age",
  );
  assert.equal(await exists(path.join(worktree, "agents", "blocked-agent.md")), false);
  await rm(lockPath, { force: true });

  // Release never unlinks another owner's lock (token mismatch).
  const lock = new HomeRepoProcessLock(gitDirectory, 1_000);
  const release = await lock.acquire();
  await writeFile(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      token: "someone-else",
      createdAt: new Date().toISOString(),
    }),
    "utf8",
  );
  await release();
  assert.equal(
    await exists(lockPath),
    true,
    "release must not unlink a lock another owner has since published",
  );
});

test("P1/S6: a Home Repo boot takes the cross-process lock before any repair", async (t) => {
  const { homeRepoPath } = await makeHome(t, "init-lock");
  const gitDirectory = await gitGitDirectory(homeRepoPath);
  assert.ok(gitDirectory);
  const lockPath = path.join(gitDirectory, "kuro-home.lock");
  await writeFile(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      token: "held-by-live-owner",
      createdAt: new Date().toISOString(),
    }),
    "utf8",
  );
  try {
    const second = new HomeRepo({
      path: homeRepoPath,
      externalSkillsDirs: [],
      lockTimeoutMs: 250,
    });
    await assert.rejects(
      second.init(),
      /Timed out waiting for the Home Repo mutation lock/,
    );
  } finally {
    await rm(lockPath, { force: true });
  }
});

// ---------------------------------------------------------------------------
// P1 #4: YAML AST lock toggles
// ---------------------------------------------------------------------------

test("P1/S8: quoted keys, comments, and indented code survive a Habit lock toggle byte-for-byte", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "yaml-lock");
  const habitPath = path.join(homeRepoPath, "habits", "global", "quoted.md");
  const raw = [
    "---",
    "id: quoted-habit",
    "title: Quoted Habit",
    "# keep this comment",
    '"locked": false # trailing note',
    "scope: global",
    "priority: normal",
    "tags: [quality]",
    "customKey: keep-me",
    "---",
    "",
    "Body before.",
    "",
    "```ts",
    "    const indented = true;",
    "```",
    "",
    "Body after.   ",
    "",
  ].join("\n");
  await writeFile(habitPath, raw, "utf8");
  await runGit(homeRepoPath, ["add", "--", "habits/global/quoted.md"]);
  await gitCommit(homeRepoPath, "test: add quoted habit");

  const locked = await homeRepo.setHabitLocked("quoted-habit", true);
  assert.equal(locked.locked, true);
  // The yaml AST keeps the comment text; like YAML serializers generally, it
  // normalizes the run of spaces before an inline comment to one.
  const expected = raw.replace(
    '"locked": false # trailing note',
    '"locked": true # trailing note',
  );
  assert.equal(await readFile(habitPath, "utf8"), expected);
  assert.match(await readFile(habitPath, "utf8"), /# keep this comment/);
  assert.match(await readFile(habitPath, "utf8"), /^    const indented = true;$/m);
  assert.match(await readFile(habitPath, "utf8"), /customKey: keep-me/);

  // Refresh (list) still loads it, and the body's indentation is intact.
  const habits = await homeRepo.listHabits();
  const refreshed = habits.find((habit) => habit.id === "quoted-habit");
  assert.ok(refreshed);
  assert.equal(refreshed.locked, true);
  assert.ok(refreshed.body.includes("    const indented = true;"));

  // Unlock through the same surgical edit.
  await homeRepo.setHabitLocked("quoted-habit", false);
  assert.equal(await readFile(habitPath, "utf8"), raw);

  // A frontmatter that is not valid YAML is refused before any write.
  const broken = "---\nlocked: [unclosed\n---\n\nBody.\n";
  await writeFile(habitPath, broken, "utf8");
  await runGit(homeRepoPath, ["add", "--", "habits/global/quoted.md"]);
  await gitCommit(homeRepoPath, "test: break habit YAML");
  await assert.rejects(
    homeRepo.setHabitLocked("quoted-habit", true),
    /Invalid Home Repo document/,
  );
  assert.equal(await readFile(habitPath, "utf8"), broken);
  await cleanStatus(homeRepoPath);
});

test("P1/S8: a Project note with a single-quoted key and comments keeps its body indentation and loads in Mission context", async (t) => {
  const adapters = [new FakeHarnessAdapter()];
  const { daemon, homeRepoPath, businessRepo, url } = await setupDaemon(t, {
    prefix: "yaml-note",
    adapters,
  });
  const project = await registerProject(url, businessRepo);
  const notesDir = path.join(homeRepoPath, "projects", project.id, "notes");
  await mkdir(notesDir, { recursive: true });
  const noteRaw = [
    "---",
    "title: Architecture",
    "# a preserved comment",
    "'locked': false",
    "---",
    "",
    "## Rules",
    "",
    "    indented code stays put",
    "",
    "Trailing spaces stay too:   ",
    "",
  ].join("\n");
  await writeFile(path.join(notesDir, "arch.md"), noteRaw, "utf8");
  await runGit(homeRepoPath, ["add", "--", `projects/${project.id}`]);
  await gitCommit(homeRepoPath, "test: add quoted project note");

  const notes = await daemon.homeRepo.listProjectNotes(project);
  const note = notes.find((entry) => entry.id === "notes/arch.md");
  assert.ok(note);
  assert.equal(note.locked, false);
  const locked = await daemon.homeRepo.setProjectNoteLocked(
    project.id,
    note.id,
    true,
  );
  assert.equal(locked.locked, true);
  assert.equal(
    await readFile(path.join(notesDir, "arch.md"), "utf8"),
    noteRaw.replace("'locked': false", "'locked': true"),
  );

  // Refresh still discovers the note, and a Mission compiles its body verbatim.
  const refreshed = (await daemon.homeRepo.listProjectNotes(project)).find(
    (entry) => entry.id === "notes/arch.md",
  );
  assert.ok(refreshed);
  assert.ok(refreshed.body.includes("    indented code stays put"));
  assert.equal(refreshed.locked, true);

  // A quoted Habit with a comment and indented code toggles the same way and
  // still loads cleanly in Mission context.
  const habitPath = path.join(homeRepoPath, "habits", "global", "quoted.md");
  const habitRaw = [
    "---",
    "id: quoted-habit",
    "title: Quoted Habit",
    "# keep this comment",
    '"locked": false',
    "scope: global",
    "priority: high",
    "tags: [quality]",
    "---",
    "",
    "Habit body.",
    "",
    "```ts",
    "    habit indent survives",
    "```",
    "",
  ].join("\n");
  await writeFile(habitPath, habitRaw, "utf8");
  await runGit(homeRepoPath, ["add", "--", "habits/global/quoted.md"]);
  await gitCommit(homeRepoPath, "test: add quoted habit");
  await daemon.homeRepo.setHabitLocked("quoted-habit", true);
  const mission = await startCompletedMission(url, project.id, "mission after a lock toggle");
  const snapshots = await getJson<{ snapshots: { prompt: string }[] }>(
    `${url}/api/missions/${mission.id}/context-snapshots`,
  );
  const prompt = snapshots.body.snapshots.at(-1)?.prompt ?? "";
  assert.match(prompt, /    habit indent survives/);
  assert.match(prompt, /# keep this comment|Quoted Habit/);

  // A note with invalid YAML is never rendered as knowledge, so it can neither
  // be locked nor rewritten; the malformed bytes on disk stay untouched.
  const brokenRaw = "---\nlocked: [x\n---\n\nBody\n";
  await writeFile(path.join(notesDir, "broken.md"), brokenRaw, "utf8");
  await runGit(homeRepoPath, ["add", "--", `projects/${project.id}`]);
  await gitCommit(homeRepoPath, "test: add broken note");
  await assert.rejects(
    daemon.homeRepo.setProjectNoteLocked(project.id, "notes/broken.md", true),
    /Project note not found/,
  );
  assert.equal(
    await readFile(path.join(notesDir, "broken.md"), "utf8"),
    brokenRaw,
  );
});

// ---------------------------------------------------------------------------
// P2 #7: external Skill root overlap checked before SQLite
// ---------------------------------------------------------------------------

test("P2/S4–S5: an external Skill root inside the worktree root is refused before SQLite is opened", async (t) => {
  const root = await makeTempDir("external-overlap");
  t.after(() => removeDir(root));
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const worktreesRoot = path.join(root, "worktrees");
  const externalRoot = path.join(worktreesRoot, "skills");
  await mkdir(externalRoot, { recursive: true });

  await assert.rejects(
    createDaemon({
      homeRepoPath: path.join(root, "kuro-home"),
      stateDbPath,
      worktreesRoot,
      externalSkillsDirs: [externalRoot],
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) => {
      assert.ok(error instanceof ExternalSkillsPathConflictError);
      assert.match(error.message, /managed worktree root/);
      return true;
    },
  );
  assert.equal(await exists(stateDbPath), false, "no SQLite database file");
  assert.equal(
    await exists(`${stateDbPath}.kuro-lock`),
    false,
    "no SQLite ownership lock file",
  );
  assert.equal(
    await exists(path.dirname(stateDbPath)),
    false,
    "no state directory is created for a boot that can never be valid",
  );
});

test("P2/S4–S5: external Skill symlinks into the store or worktree root are skipped safely", async (t) => {
  const root = await makeTempDir("external-symlink");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const worktreesRoot = path.join(root, "worktrees");
  const externalRoot = path.join(root, "external-skills");
  await mkdir(path.join(externalRoot, "real"), { recursive: true });
  await writeFile(
    path.join(externalRoot, "real", "SKILL.md"),
    "---\nname: real\ndescription: Real skill\n---\n\nReal body.\n",
    "utf8",
  );
  // A symlinked skill directory whose canonical target is the worktree root.
  await mkdir(path.join(worktreesRoot, "mission", "leaked"), { recursive: true });
  await writeFile(
    path.join(worktreesRoot, "mission", "leaked", "SKILL.md"),
    "---\nname: leaked-worktree\ndescription: Must never surface\n---\n\nNope.\n",
    "utf8",
  );
  await symlink(
    path.join(worktreesRoot, "mission", "leaked"),
    path.join(externalRoot, "leaked"),
  );
  // A symlinked file whose canonical target IS the runtime store path.
  await mkdir(path.join(root, ".kuro"), { recursive: true });
  await writeFile(
    stateDbPath,
    "---\nname: leaked-store\ndescription: Must never surface\n---\n\nNope.\n",
    "utf8",
  );
  await symlink(stateDbPath, path.join(externalRoot, "store.md"));

  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    stateDbPath,
    worktreesRoot,
    externalSkillsDirs: [externalRoot],
  });
  await homeRepo.init();
  const skills = await homeRepo.listSkills();
  assert.deepEqual(
    skills.map((skill) => skill.name),
    ["real"],
    "only the real external skill is discovered",
  );
  assert.ok(
    skills.every((skill) => !skill.filePath.includes("worktrees")),
  );
  assert.ok(skills.every((skill) => !skill.filePath.includes(".kuro")));
});

// ---------------------------------------------------------------------------
// P2 #8: updateSquad never sweeps a dirty bound project.md
// ---------------------------------------------------------------------------

async function requestJson<T>(
  url: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    method,
    headers:
      body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text ? JSON.parse(text) : null) as T,
  };
}

test("P2/git-scope: a dirty bound project.md refuses updateSquad with 409 and preserves both documents", async (t) => {
  const { daemon, homeRepoPath, businessRepo, url } = await setupDaemon(t, {
    prefix: "dirty-squad",
  });
  const project = await registerProject(url, businessRepo, {
    squadId: "starter-squad",
    setupHook: "echo setup",
  });
  const projectPath = path.join(
    homeRepoPath,
    "projects",
    project.id,
    "project.md",
  );
  const squadPath = path.join(homeRepoPath, "squads", "starter-squad.md");
  const projectBefore = await readFile(projectPath, "utf8");
  const squadBefore = await readFile(squadPath, "utf8");
  const headBefore = await daemon.homeRepo.headCommit();

  const squads = await getJson<{
    squads: { id: string; revision: string }[];
  }>(`${url}/api/squads`);
  const squad = squads.body.squads.find((entry) => entry.id === "starter-squad");
  assert.ok(squad);

  // The user manually edits the bound binding (for example their setupHook).
  await writeFile(
    projectPath,
    `${projectBefore.trimEnd()}\n\nManual note that must not be swept.\n`,
    "utf8",
  );
  const dirtyProject = await readFile(projectPath, "utf8");
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain", "--", `projects/${project.id}/project.md`]),
    `M projects/${project.id}/project.md`,
  );

  const refused = await requestJson<{ error: { code: string } }>(
    `${url}/api/squads/starter-squad`,
    "PUT",
    {
      name: "Starter Squad",
      leader: "coder",
      members: ["code-reviewer", "researcher"],
      description: "A Leader that plans and delegates.",
      expectedRevision: squad.revision,
    },
  );
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "document_dirty");
  assert.equal(await readFile(projectPath, "utf8"), dirtyProject);
  assert.equal(await readFile(squadPath, "utf8"), squadBefore);
  assert.equal(await daemon.homeRepo.headCommit(), headBefore);

  // Commit the manual edit, then the propagation succeeds surgically.
  await runGit(homeRepoPath, ["add", "--", `projects/${project.id}/project.md`]);
  await gitCommit(homeRepoPath, "test: user manual project edit");
  const squadsNow = await getJson<{ squads: { id: string; revision: string }[] }>(
    `${url}/api/squads`,
  );
  const updated = await requestJson<{ squad: { leader: string } }>(
    `${url}/api/squads/starter-squad`,
    "PUT",
    {
      name: "Starter Squad",
      leader: "coder",
      members: ["code-reviewer", "researcher"],
      description: "A Leader that plans and delegates.",
      expectedRevision: squadsNow.body.squads.find((entry) => entry.id === "starter-squad")
        ?.revision,
    },
  );
  assert.equal(updated.status, 200);
  assert.equal(updated.body.squad.leader, "coder");
  const projectAfter = await readFile(projectPath, "utf8");
  assert.match(projectAfter, /leader: coder/);
  assert.match(projectAfter, /setupHook: echo setup/, "custom keys survive");
  assert.match(
    projectAfter,
    /Manual note that must not be swept\./,
    "the committed body survives the surgical edit",
  );
});

// ---------------------------------------------------------------------------
// P2 #9: shared Solo Squad isolation + Mission continuity after rebinding
// ---------------------------------------------------------------------------

test("P2/ADR-0006: rebinding a Project never mutates a Solo Squad another Project shares", async (t) => {
  const { homeRepoPath, businessRepo, url } = await setupDaemon(t, {
    prefix: "shared-solo",
  });
  for (const id of ["solo-a", "solo-b"]) {
    const created = await postJson<{ error?: unknown }>(`${url}/api/agents`, {
      ...validAgent,
      id,
      name: id.toUpperCase(),
    });
    assert.equal(created.status, 201);
  }
  const shared = await postJson<{ id: string }>(`${url}/api/squads`, {
    name: "Shared Solo",
    leader: "solo-a",
    members: [],
    description: "Shared zero-member Solo Squad.",
  });
  assert.equal(shared.status, 201);
  const sharedSquadPath = path.join(homeRepoPath, "squads", "shared-solo.md");
  const sharedSquadRaw = await readFile(sharedSquadPath, "utf8");

  const project1 = await registerProject(url, businessRepo, {
    squadId: "shared-solo",
  });
  const secondRepo = await makeGitRepository(
    path.dirname(homeRepoPath),
    "second-business",
  );
  const project2 = await registerProject(url, secondRepo, {
    squadId: "shared-solo",
  });

  const rebound = await requestJson<{
    squad: string;
    leader: string;
    mode: string;
  }>(`${url}/api/projects/${project1.id}`, "PATCH", { agentId: "solo-b" });
  assert.equal(rebound.status, 200);
  assert.equal(rebound.body.leader, "solo-b");
  assert.notEqual(rebound.body.squad, "shared-solo");
  assert.equal(rebound.body.mode, "solo");

  // The shared Squad and the second Project are untouched.
  assert.equal(await readFile(sharedSquadPath, "utf8"), sharedSquadRaw);
  const projects = await getJson<{
    projects: { id: string; squad: string; leader: string }[];
  }>(`${url}/api/projects`);
  const stillBound = projects.body.projects.find(
    (entry) => entry.id === project2.id,
  );
  assert.equal(stillBound?.squad, "shared-solo");
  assert.equal(stillBound?.leader, "solo-a");

  // The second Project's Mission still runs through its own Leader.
  const mission = await startCompletedMission(url, project2.id);
  const detail = await getJson<{
    mission: { leaderAgentId: string; squadId: string };
  }>(`${url}/api/missions/${mission.id}`);
  assert.equal(detail.body.mission.leaderAgentId, "solo-a");
  assert.equal(detail.body.mission.squadId, "shared-solo");
});

test("P2/#5: a follow-up turn survives deleting the Mission's original Leader and Squad", async (t) => {
  const listed: unknown[] = [];
  const leaderScript = async (request: HarnessRunRequest): Promise<void> => {
    const server = request.mcpServers?.[0];
    assert.ok(server, "a Squad Leader Session must receive the Commander endpoint");
    const client = new Client({ name: "fake-leader", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: server.headers ?? {} },
    });
    await client.connect(transport);
    try {
      const result = (await client.callTool({
        name: "squad_list",
        arguments: {},
      })) as { content?: { type: string; text?: string }[]; isError?: boolean };
      const text = result.content?.find((entry) => entry.type === "text")?.text;
      assert.ok(text);
      listed.push(JSON.parse(text));
    } finally {
      await client.close().catch(() => {});
    }
  };
  const { businessRepo, url } = await setupDaemon(t, {
    prefix: "rebound-continuity",
    adapters: [
      new FakeHarnessAdapter({ id: "claude", onRun: leaderScript }),
      new FakeHarnessAdapter({ id: "codex" }),
    ],
  });
  const project = await registerProject(url, businessRepo, {
    squadId: "starter-squad",
  });
  const mission = await startCompletedMission(url, project.id);
  assert.equal(listed.length, 1);

  // Squad B with its own Leader, then rebind the Project onto it.
  for (const [id, harness] of [
    ["leader-b", "claude"],
    ["member-b", "codex"],
  ] as const) {
    const created = await postJson<{ error?: unknown }>(`${url}/api/agents`, {
      ...validAgent,
      id,
      name: id,
      harness,
    });
    assert.equal(created.status, 201);
  }
  const squadB = await postJson<{ error?: unknown }>(`${url}/api/squads`, {
    name: "Squad B",
    leader: "leader-b",
    members: ["member-b"],
    description: "Rebound Squad.",
  });
  assert.equal(squadB.status, 201);
  assert.equal(
    (
      await requestJson(`${url}/api/projects/${project.id}`, "PATCH", {
        squadId: "squad-b",
      })
    ).status,
    200,
  );

  // Delete exactly what the Mission still references: its old Squad and Leader.
  const squads = await getJson<{ squads: { id: string; revision: string }[] }>(
    `${url}/api/squads`,
  );
  const starter = squads.body.squads.find((entry) => entry.id === "starter-squad");
  assert.ok(starter);
  const removedSquad = await requestJson(
    `${url}/api/squads/starter-squad?expectedRevision=${starter.revision}`,
    "DELETE",
  );
  assert.equal(removedSquad.status, 200);
  const removedAgent = await requestJson(
    `${url}/api/agents/solo-engineer`,
    "DELETE",
  );
  assert.equal(removedAgent.status, 200);

  // The follow-up now runs with Commander active on the rebound Squad B.
  const followUp = await postJson<{ failure: string | null }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "continue on the rebound squad" },
  );
  assert.equal(followUp.status, 200);
  assert.equal(followUp.body.failure, null);
  const reboundList = listed.at(-1) as {
    squadId: string;
    leaderAgentId: string;
    members: { agentId: string }[];
  };
  assert.equal(reboundList.squadId, "squad-b");
  assert.equal(reboundList.leaderAgentId, "leader-b");
  assert.deepEqual(
    reboundList.members.map((member) => member.agentId).sort(),
    ["leader-b", "member-b"],
  );

  // Rebind to Solo and delete Squad B + its Leader: the next follow-up still
  // runs, and must not be blocked by the MCP requirement it no longer needs.
  const soloAgent = await postJson<{ error?: unknown }>(`${url}/api/agents`, {
    ...validAgent,
    id: "solo-c",
    name: "Solo C",
  });
  assert.equal(soloAgent.status, 201);
  assert.equal(
    (
      await requestJson(`${url}/api/projects/${project.id}`, "PATCH", {
        agentId: "solo-c",
      })
    ).status,
    200,
  );
  const squadsNow = await getJson<{ squads: { id: string; revision: string }[] }>(
    `${url}/api/squads`,
  );
  const squadBRevision = squadsNow.body.squads.find(
    (entry) => entry.id === "squad-b",
  )?.revision;
  assert.equal(
    (
      await requestJson(
        `${url}/api/squads/squad-b?expectedRevision=${squadBRevision}`,
        "DELETE",
      )
    ).status,
    200,
  );
  assert.equal(
    (await requestJson(`${url}/api/agents/leader-b`, "DELETE")).status,
    200,
  );

  const soloFollowUp = await postJson<{ failure: string | null }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "continue on solo", harnessId: "codex" },
  );
  assert.equal(soloFollowUp.status, 200);
  assert.equal(soloFollowUp.body.failure, null);
});

// ---------------------------------------------------------------------------
// P2 #10: exact Skill name precedence, unique ids, legacy fallback, resilience
// ---------------------------------------------------------------------------

async function missionPrompt(
  url: string,
  projectId: string,
  objective: string,
): Promise<string> {
  const mission = await startCompletedMission(url, projectId, objective);
  const snapshots = await getJson<{
    snapshots: { prompt: string }[];
  }>(`${url}/api/missions/${mission.id}/context-snapshots`);
  const snapshot = snapshots.body.snapshots.at(-1);
  assert.ok(snapshot, "a Mission must record a Context Snapshot");
  return snapshot.prompt;
}

test("Spec #1: a Home Repo Skill named `a b` never hijacks external `a-b`, and legacy stems still bind", async (t) => {
  const root = await makeTempDir("skill-precedence");
  t.after(() => removeDir(root));
  const externalRoot = path.join(root, "external-skills");
  await mkdir(path.join(externalRoot, "a-b"), { recursive: true });
  await writeFile(
    path.join(externalRoot, "a-b", "SKILL.md"),
    "---\nname: a-b\ndescription: External hyphen skill\n---\n\nExternal a-b body.\n",
    "utf8",
  );
  await mkdir(path.join(externalRoot, "legacy"), { recursive: true });
  await writeFile(
    path.join(externalRoot, "legacy", "SKILL.md"),
    "---\nname: Legacy Display Name\ndescription: Legacy skill\n---\n\nLegacy stem body.\n",
    "utf8",
  );
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root, "skills-business");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    adapters: [new FakeHarnessAdapter()],
    externalSkillsDirs: [externalRoot],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();

  // A Home Repo Skill whose slug collides with the external `a-b` id.
  await mkdir(path.join(homeRepoPath, "skills", "a b"), { recursive: true });
  await writeFile(
    path.join(homeRepoPath, "skills", "a b", "SKILL.md"),
    "---\nname: a b\ndescription: Home space skill\n---\n\nHome a b body.\n",
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", "skills"]);
  await gitCommit(homeRepoPath, "test: add home skill with a space");

  const skills = await daemon.homeRepo.listSkills();
  assert.deepEqual(
    skills.map((skill) => skill.name).sort(),
    ["Legacy Display Name", "a b", "a-b"],
  );
  assert.equal(
    new Set(skills.map((skill) => skill.id)).size,
    skills.length,
    "slug collisions get unique ids",
  );
  const homeSpace = skills.find((skill) => skill.name === "a b");
  const externalHyphen = skills.find((skill) => skill.name === "a-b");
  assert.equal(homeSpace?.overridesExternal, false, "`a b` shadows nothing");
  assert.equal(externalHyphen?.overridesExternal, false, "`a-b` is not shadowed");

  const project = await registerProject(url, businessRepo);
  const base = await daemon.homeRepo.findAgent("solo-engineer");
  assert.ok(base);
  const attach = async (attached: string[]) => {
    await daemon.homeRepo.updateAgent("solo-engineer", {
      name: base.name,
      role: base.role,
      harness: base.harness,
      skills: attached,
      permissionMode: base.permissionMode,
      locked: base.locked,
      args: base.args,
      worktreePreference: base.worktreePreference,
      instructions: base.instructions,
    });
  };

  // An exact NAME match wins: `a-b` resolves the external skill, not the Home
  // Repo skill whose slug happens to be the same.
  await attach(["a-b"]);
  const hyphenPrompt = await missionPrompt(url, project.id, "resolve a-b");
  assert.match(hyphenPrompt, /External a-b body\./);
  assert.doesNotMatch(hyphenPrompt, /Home a b body\./);

  await attach(["a b"]);
  const spacePrompt = await missionPrompt(url, project.id, "resolve a b");
  assert.match(spacePrompt, /Home a b body\./);
  assert.doesNotMatch(spacePrompt, /External a-b body\./);

  // Legacy binding by directory stem still resolves.
  await attach(["legacy"]);
  const legacyPrompt = await missionPrompt(url, project.id, "resolve legacy");
  assert.match(legacyPrompt, /Legacy stem body\./);

  // 0 attached Skills means Skill discovery is never run at all.
  await attach([]);
  const originalListSkills = daemon.homeRepo.listSkills.bind(daemon.homeRepo);
  (daemon.homeRepo as unknown as { listSkills: () => Promise<never> }).listSkills =
    async () => {
      throw new Error("Skill discovery must not run for an Agent with no skills");
    };
  try {
    await startCompletedMission(url, project.id, "no skills attached");
  } finally {
    (daemon.homeRepo as unknown as { listSkills?: unknown }).listSkills =
      originalListSkills;
  }

  // An unreadable external entry never aborts a Mission with an attached Home
  // Repo Skill (running as root can still read it; either way it must not throw).
  const brokenPath = path.join(externalRoot, "broken.md");
  await writeFile(
    brokenPath,
    "---\nname: broken\ndescription: Unreadable\n---\n\nBody.\n",
    "utf8",
  );
  await chmod(brokenPath, 0o000);
  try {
    await attach(["a b"]);
    const resilientPrompt = await missionPrompt(url, project.id, "resilient skills");
    assert.match(resilientPrompt, /Home a b body\./);
  } finally {
    await chmod(brokenPath, 0o644);
  }
});

// ---------------------------------------------------------------------------
// Spec #3 / P2 #11: `worktreePreference: "always"` for Solo and Leader turns
// ---------------------------------------------------------------------------

test("Spec #3/P2: Solo Missions and Leader follow-ups with `always` run in a disposable worktree and clean it up", async (t) => {
  const requests: HarnessRunRequest[] = [];
  const worktreesRoot = path.join(await makeTempDir("always-worktree"), "worktrees");
  t.after(() => removeDir(path.dirname(worktreesRoot)));
  const { businessRepo, daemon, url } = await setupDaemon(t, {
    prefix: "always-worktree-home",
    worktreesRoot,
    adapters: [
      new FakeHarnessAdapter({
        id: "claude",
        onRun: (request) => {
          requests.push(request);
        },
      }),
    ],
  });
  const agent = await daemon.homeRepo.findAgent("solo-engineer");
  assert.ok(agent);
  await daemon.homeRepo.updateAgent("solo-engineer", {
    name: agent.name,
    role: agent.role,
    harness: agent.harness,
    skills: agent.skills,
    permissionMode: "read-only",
    locked: agent.locked,
    args: agent.args,
    worktreePreference: "always",
    instructions: agent.instructions,
  });

  const project = await registerProject(url, businessRepo);
  const mission = await startCompletedMission(url, project.id, "solo in a worktree");
  assert.equal(requests.length, 1);
  const soloRequest = requests[0]!;
  assert.ok(
    soloRequest.projectPath.startsWith(worktreesRoot),
    `expected a managed worktree, got ${soloRequest.projectPath}`,
  );
  assert.notEqual(
    path.resolve(soloRequest.projectPath),
    path.resolve(businessRepo),
  );
  await waitFor(
    async () => ((await exists(soloRequest.projectPath)) ? null : true),
    { label: "the Solo turn worktree to be discarded" },
  );
  assert.equal(daemon.store.listChangeSets(mission.id).length, 0);

  const followUp = await postJson<{ failure: string | null }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "follow up in a worktree" },
  );
  assert.equal(followUp.status, 200);
  assert.equal(followUp.body.failure, null);
  assert.equal(requests.length, 2);
  const leaderRequest = requests[1]!;
  assert.ok(
    leaderRequest.projectPath.startsWith(worktreesRoot),
    `expected a managed worktree, got ${leaderRequest.projectPath}`,
  );
  assert.notEqual(leaderRequest.projectPath, soloRequest.projectPath);
  await waitFor(
    async () => ((await exists(leaderRequest.projectPath)) ? null : true),
    { label: "the Leader turn worktree to be discarded" },
  );
  assert.equal(
    await runGit(businessRepo, ["branch", "--format=%(refname:short)"]),
    "main",
    "no disposed turn leaves a branch behind",
  );
  assert.equal(await runGit(businessRepo, ["status", "--porcelain"]), "");

  // The INITIAL Squad Leader Session honors `always` too, not only follow-ups.
  const secondRepo = await makeGitRepository(
    path.dirname(businessRepo),
    "always-squad-business",
  );
  const squadProject = await registerProject(url, secondRepo, {
    squadId: "starter-squad",
  });
  const before = requests.length;
  await startCompletedMission(url, squadProject.id, "leader session in a worktree");
  assert.equal(requests.length, before + 1);
  const squadLeaderRequest = requests[before]!;
  assert.ok(
    squadLeaderRequest.projectPath.startsWith(worktreesRoot),
    `expected the initial Leader Session in a worktree, got ${squadLeaderRequest.projectPath}`,
  );
  await waitFor(
    async () => ((await exists(squadLeaderRequest.projectPath)) ? null : true),
    { label: "the initial Leader Session worktree to be discarded" },
  );
});

// ---------------------------------------------------------------------------
// Spec #5 / P2 #12: safe Project note ids for `.md`, `..md`, `...md`
// ---------------------------------------------------------------------------

test("Spec #5/P2: note ids keep the .md extension so `.md`, `..md`, and `notes/arch.md` are addressable", async (t) => {
  const { daemon, homeRepoPath, businessRepo, url } = await setupDaemon(t, {
    prefix: "note-ids",
  });
  const project = await registerProject(url, businessRepo);
  const projectDir = path.join(homeRepoPath, "projects", project.id);
  await mkdir(path.join(projectDir, "notes"), { recursive: true });
  const noteRaw = "---\ntitle: Arch\nlocked: false\n---\n\n# Arch\n";
  for (const relative of ["notes/arch.md", ".md", "..md", "...md"]) {
    await writeFile(path.join(projectDir, ...relative.split("/")), noteRaw, "utf8");
  }
  await runGit(homeRepoPath, ["add", "--", `projects/${project.id}`]);
  await gitCommit(homeRepoPath, "test: add oddly named notes");

  const listed = await getJson<{ notes: { id: string; revision: string }[] }>(
    `${url}/api/projects/${project.id}/notes`,
  );
  const ids = listed.body.notes.map((note) => note.id).sort();
  assert.deepEqual(ids, [".md", "...md", "..md", "notes/arch.md"].sort());
  assert.ok(ids.every((id) => id !== "" && id !== "." && id !== ".."));

  const lockNote = async (id: string) => {
    const revision = listed.body.notes.find((note) => note.id === id)?.revision;
    assert.ok(revision);
    const response = await requestJson<{ note: { id: string; locked: boolean } }>(
      `${url}/api/projects/${project.id}/notes/${id
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`,
      "PATCH",
      { locked: true, expectedRevision: revision },
    );
    assert.equal(response.status, 200, `locking ${id} must succeed`);
    assert.equal(response.body.note.id, id);
    assert.equal(response.body.note.locked, true);
  };
  await lockNote("..md");
  await lockNote("notes/arch.md");
  assert.match(
    await readFile(path.join(projectDir, "..md"), "utf8"),
    /locked: true/,
  );
  assert.match(
    await readFile(path.join(projectDir, "notes", "arch.md"), "utf8"),
    /locked: true/,
  );
  assert.equal(daemon.homeRepo.path, homeRepoPath);
});

// ---------------------------------------------------------------------------
// Spec #6 / P2 #13: the discovered Project directory is authoritative
// ---------------------------------------------------------------------------

test("Spec #6/P2: renaming projects/<id> keeps notes, binding updates, and Squad propagation in place", async (t) => {
  const { daemon, homeRepoPath, businessRepo, url } = await setupDaemon(t, {
    prefix: "renamed-project-dir",
  });
  const project = await registerProject(url, businessRepo, {
    squadId: "starter-squad",
  });
  const originalDir = path.join(homeRepoPath, "projects", project.id);
  const customDir = path.join(homeRepoPath, "projects", "custom-dir");
  await rename(originalDir, customDir);
  await runGit(homeRepoPath, ["add", "-A"]);
  await gitCommit(homeRepoPath, "chore: rename the project folder");

  // Notes inside the renamed folder are discovered and lockable.
  await mkdir(path.join(customDir, "notes"), { recursive: true });
  const noteRaw = "---\ntitle: Custom\nlocked: false\n---\n\n# Custom\n";
  await writeFile(path.join(customDir, "notes", "arch.md"), noteRaw, "utf8");
  await runGit(homeRepoPath, ["add", "-A"]);
  await gitCommit(homeRepoPath, "test: add a note to the renamed folder");

  const listed = await getJson<{ notes: { id: string; revision: string }[] }>(
    `${url}/api/projects/${project.id}/notes`,
  );
  const note = listed.body.notes.find((entry) => entry.id === "notes/arch.md");
  assert.ok(note, "a note in the renamed folder is discovered");
  const locked = await requestJson<{ note: { locked: boolean } }>(
    `${url}/api/projects/${project.id}/notes/notes/arch.md`,
    "PATCH",
    { locked: true, expectedRevision: note.revision },
  );
  assert.equal(locked.status, 200);
  assert.match(
    await readFile(path.join(customDir, "notes", "arch.md"), "utf8"),
    /locked: true/,
  );

  // Rebinding writes the discovered project.md, never a duplicate folder.
  const rebound = await requestJson(
    `${url}/api/projects/${project.id}`,
    "PATCH",
    { setupHook: "echo custom" },
  );
  assert.equal(rebound.status, 200);
  assert.match(
    await readFile(path.join(customDir, "project.md"), "utf8"),
    /setupHook: echo custom/,
  );
  assert.equal(await exists(originalDir), false, "no duplicate projects/<id>");

  // Squad propagation also updates the discovered project.md in place.
  const squads = await getJson<{ squads: { id: string; revision: string }[] }>(
    `${url}/api/squads`,
  );
  const squad = squads.body.squads.find((entry) => entry.id === "starter-squad");
  assert.ok(squad);
  const updated = await requestJson(
    `${url}/api/squads/starter-squad`,
    "PUT",
    {
      name: "Starter Squad",
      leader: "coder",
      members: ["code-reviewer", "researcher"],
      description: "A Leader that plans and delegates.",
      expectedRevision: squad.revision,
    },
  );
  assert.equal(updated.status, 200);
  assert.match(
    await readFile(path.join(customDir, "project.md"), "utf8"),
    /leader: coder/,
  );
  assert.equal(await exists(originalDir), false, "still no duplicate folder");
  assert.equal((await daemon.homeRepo.listProjects()).length, 1);
});

// ---------------------------------------------------------------------------
// Spec #8 / P2 #14: deleting an untracked or dirty document is refused
// ---------------------------------------------------------------------------

test("Spec #8/P2: deleting an untracked or dirty Agent/Squad document is refused with document_dirty", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "delete-dirty");

  // Untracked Agent: never committed, so deleting it would leave no history.
  const untrackedPath = path.join(homeRepoPath, "agents", "untracked.md");
  await writeFile(
    untrackedPath,
    "---\nid: untracked\nname: Untracked\nrole: Manual\nharness: claude\nskills: []\npermissionMode: read-only\nlocked: false\n---\n\nManual body.\n",
    "utf8",
  );
  await assert.rejects(
    homeRepo.deleteAgent("untracked"),
    (error: unknown) => {
      assert.ok(error instanceof DocumentDirtyError);
      return true;
    },
  );
  assert.equal(await exists(untrackedPath), true, "the file stays intact");

  // Dirty tracked Agent: an uncommitted edit must never be discarded.
  await homeRepo.createAgent({ ...validAgent, id: "dirty-agent" });
  const dirtyPath = path.join(homeRepoPath, "agents", "dirty-agent.md");
  const committed = await readFile(dirtyPath, "utf8");
  await writeFile(dirtyPath, `${committed}\nManual edit\n`, "utf8");
  await assert.rejects(homeRepo.deleteAgent("dirty-agent"), DocumentDirtyError);
  assert.equal(await exists(dirtyPath), true);
  assert.match(await readFile(dirtyPath, "utf8"), /Manual edit/);
  await runGit(homeRepoPath, ["checkout", "--", "agents/dirty-agent.md"]);
  await rm(untrackedPath, { force: true });
  await cleanStatus(homeRepoPath);

  // A tracked, clean document still deletes with a real atomic commit.
  await homeRepo.createAgent({ ...validAgent, id: "clean-agent" });
  const cleanPath = path.join(homeRepoPath, "agents", "clean-agent.md");
  await homeRepo.deleteAgent("clean-agent");
  assert.equal(await exists(cleanPath), false);
  assert.deepEqual(
    (await runGit(homeRepoPath, ["show", "--pretty=format:", "--name-only", "HEAD"]))
      .split("\n")
      .filter(Boolean),
    ["agents/clean-agent.md"],
  );

  // The same refusal surfaces over HTTP as 409 document_dirty.
  const { businessRepo, url } = await setupDaemon(t, { prefix: "delete-dirty-http" });
  await registerProject(url, businessRepo);
  const created = await postJson<{ agent: { id: string } }>(`${url}/api/agents`, {
    ...validAgent,
    id: "http-untracked",
  });
  assert.equal(created.status, 201);
  const agentPath = path.join(
    (await setupDaemonPath(url)),
    "agents",
    "http-untracked.md",
  );
  await writeFile(agentPath, `${await readFile(agentPath, "utf8")}\nDirty\n`, "utf8");
  const refused = await requestJson<{ error: { code: string } }>(
    `${url}/api/agents/http-untracked`,
    "DELETE",
  );
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "document_dirty");
});

/** Reads the live Home Repo path of a running Daemon through `/health`. */
async function setupDaemonPath(url: string): Promise<string> {
  const health = await getJson<{ homeRepoPath: string }>(`${url}/health`);
  return health.body.homeRepoPath;
}

test("P1/S1: a multi-file transaction rolls back every document together with its index entry", async (t) => {
  const root = await makeTempDir("multi-transaction");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const homeRepo = new HomeRepo({ path: homeRepoPath, externalSkillsDirs: [] });
  await homeRepo.init();
  const businessRepo = await makeGitRepository(root, "multi-business");
  const { project } = await homeRepo.registerProject({
    name: "Multi Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  const squadPath = path.join(homeRepoPath, "squads", "starter-squad.md");
  const projectPath = path.join(
    homeRepoPath,
    "projects",
    project.id,
    "project.md",
  );
  const squadBefore = await readFile(squadPath, "utf8");
  const projectBefore = await readFile(projectPath, "utf8");
  const headBefore = await homeRepo.headCommit();

  const refLock = path.join(homeRepoPath, ".git", "refs", "heads", "main.lock");
  await mkdir(refLock, { recursive: true });
  try {
    await assert.rejects(
      homeRepo.updateSquad("starter-squad", {
        name: "Starter Squad",
        leader: "coder",
        members: ["code-reviewer", "researcher"],
        description: "Rebound leader.",
      }),
      /cannot lock ref|Unable to create|File exists/i,
    );
  } finally {
    await rm(refLock, { recursive: true, force: true });
  }

  assert.equal(await readFile(squadPath, "utf8"), squadBefore);
  assert.equal(await readFile(projectPath, "utf8"), projectBefore);
  assert.equal(await homeRepo.headCommit(), headBefore);
  await cleanStatus(homeRepoPath);

  // The same transaction succeeds once Git can commit again.
  const updated = await homeRepo.updateSquad("starter-squad", {
    name: "Starter Squad",
    leader: "coder",
    members: ["code-reviewer", "researcher"],
    description: "Rebound leader.",
  });
  assert.equal(updated.leader, "coder");
  assert.match(await readFile(projectPath, "utf8"), /leader: coder/);
});

test("Spec #8/P2: an untracked Squad document is also refused on delete", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "delete-untracked-squad");
  const untracked = path.join(homeRepoPath, "squads", "manual-squad.md");
  await writeFile(
    untracked,
    "---\nid: manual-squad\nname: Manual Squad\nleader: solo-engineer\nmembers: []\ndescription: Manual.\n---\n\n# Manual\n",
    "utf8",
  );
  await assert.rejects(homeRepo.deleteSquad("manual-squad"), DocumentDirtyError);
  assert.equal(await exists(untracked), true);
});
