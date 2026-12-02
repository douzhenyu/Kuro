import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentInput, HarnessRunRequest } from "@kuro/core";
import {
  DocumentDirtyError,
  HomeRepo,
  HomeRepoProcessLock,
  type HomeRepoOptions,
} from "../src/homeRepo.ts";
import { gitGitDirectory } from "../src/git.ts";
import { WorktreeManager } from "../src/commander/worktree.ts";
import { canonicalPath } from "../src/paths.ts";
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

const validAgent: AgentInput = {
  name: "Review Agent",
  role: "Reviews diffs for correctness",
  harness: "claude",
  skills: [],
  permissionMode: "read-only",
  locked: false,
  args: [],
  worktreePreference: "auto",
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
): Promise<{ root: string; homeRepoPath: string; homeRepo: HomeRepo }> {
  const root = await makeTempDir(prefix);
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    externalSkillsDirs: [],
    ...options,
  });
  await homeRepo.init();
  return { root, homeRepoPath, homeRepo };
}

async function requestJson<T>(
  url: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    method,
    headers:
      body === undefined ? undefined : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as T };
}

interface ErrorBody {
  error: { code: string; message: string };
}

async function setupDaemon(
  t: TestContext,
  options: {
    prefix?: string;
    adapters?: FakeHarnessAdapter[];
    idFactory?: () => string;
  } = {},
) {
  const root = await makeTempDir(options.prefix ?? "round3");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root, "business-repo");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    adapters: options.adapters ?? [new FakeHarnessAdapter()],
    externalSkillsDirs: [],
    ...(options.idFactory ? { idFactory: options.idFactory } : {}),
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  return { root, homeRepoPath, businessRepo, daemon, url };
}

async function registerProject(
  url: string,
  businessRepo: string,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; squad: string; leader: string; mode: string }> {
  const response = await postJson<{
    id: string;
    squad: string;
    leader: string;
    mode: string;
  }>(`${url}/api/projects`, {
    name: "Round 3 Project",
    path: businessRepo,
    ...extra,
  });
  assert.equal(response.status, 201);
  return response.body;
}

async function createAgent(
  url: string,
  input: Partial<AgentInput> & { id: string },
): Promise<void> {
  const response = await postJson<{ error?: unknown }>(`${url}/api/agents`, {
    ...validAgent,
    ...input,
    name: input.name ?? input.id,
  });
  assert.equal(response.status, 201);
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

async function holdLockInChild(
  t: TestContext,
  gitDirectory: string,
): Promise<{ child: ReturnType<typeof spawn>; ready: Promise<void> }> {
  const readyFile = path.join(
    await makeTempDir("lock-ready"),
    "ready",
  );
  const child = spawn(
    process.execPath,
    [path.join(import.meta.dirname, "fixtures", "holdHomeRepoLock.ts"), gitDirectory, readyFile],
    { stdio: "ignore" },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  t.after(() => removeDir(path.dirname(readyFile)));
  const ready = waitFor(
    async () => (await exists(readyFile)) ? true : null,
    { label: "child lock holder", timeoutMs: 10_000 },
  ).then(() => undefined);
  return { child, ready };
}

// ---------------------------------------------------------------------------
// P1 #1: unmerged conflict entries and forced untracked rollback
// ---------------------------------------------------------------------------

test("P1/#1: a path with unmerged stage entries is refused with 409 document_dirty and keeps every conflict stage", async (t) => {
  const { homeRepoPath, url } = await setupDaemon(t, {
    prefix: "unmerged-refused",
  });
  const created = await postJson<{ id: string }>(`${url}/api/agents`, {
    ...validAgent,
    id: "merge-agent",
  });
  assert.equal(created.status, 201);
  const agentPath = path.join(homeRepoPath, "agents", "merge-agent.md");
  const committed = await readFile(agentPath, "utf8");

  await runGit(homeRepoPath, ["checkout", "-b", "conflict-side"]);
  await writeFile(
    agentPath,
    committed.replace("Review Agent", "Side Agent"),
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", "agents/merge-agent.md"]);
  await gitCommit(homeRepoPath, "side edit");
  await runGit(homeRepoPath, ["checkout", "main"]);
  await writeFile(
    agentPath,
    committed.replace("Review Agent", "Main Agent"),
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", "agents/merge-agent.md"]);
  await gitCommit(homeRepoPath, "main edit");
  // Make this Home Repo require an explicit identity, so the check below fails
  // HERE (on macOS too) if the merge forgets one — exactly what a Linux CI
  // runner does, because its user has no GECOS name for Git to fall back to.
  await runGit(homeRepoPath, ["config", "user.useConfigOnly", "true"]);
  // An explicit identity: the Home Repo has none of its own.
  // Run the merge exactly as Kuro's hermetic environment does (no global/system
  // config), so the only identity available is the one the command carries.
  const mergeError: unknown = await runGit(
    homeRepoPath,
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "merge",
      "conflict-side",
    ],
    { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  ).then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(mergeError, "the merge must conflict");
  const mergeOutput = [
    (mergeError as { stdout?: unknown }).stdout,
    (mergeError as { stderr?: unknown }).stderr,
    (mergeError as { message?: unknown }).message,
  ]
    .map((entry) => (typeof entry === "string" ? entry : ""))
    .join("\n");
  // It must be a REAL conflict, not any other failure. The pattern is
  // case-SENSITIVE and requires Git's conflict wording (`CONFLICT (`), so the
  // branch name in `Command failed: git merge conflict-side` can never match.
  assert.equal(
    /Committer identity unknown|empty ident name/.test(mergeOutput),
    false,
    mergeOutput,
  );
  assert.match(mergeOutput, /CONFLICT \(|Merge conflict/, mergeOutput);

  // Resolve the WORKING TREE only. The index still holds stages 1/2/3, which is
  // exactly the state a mutation must never silently collapse.
  await writeFile(
    agentPath,
    committed.replace("Review Agent", "Resolved Agent"),
    "utf8",
  );
  const stagesBefore = await runGit(homeRepoPath, [
    "ls-files",
    "--stage",
    "--",
    "agents/merge-agent.md",
  ]);
  assert.equal(stagesBefore.split("\n").filter(Boolean).length, 3);

  const response = await requestJson<ErrorBody>(
    `${url}/api/agents/merge-agent`,
    "PUT",
    {
      ...validAgent,
      name: "Rewritten Agent",
      instructions: "A mutation that must never happen.",
    },
  );
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, "document_dirty");

  const stagesAfter = await runGit(homeRepoPath, [
    "ls-files",
    "--stage",
    "--",
    "agents/merge-agent.md",
  ]);
  assert.equal(
    stagesAfter,
    stagesBefore,
    "all three conflict stage entries stay byte-identical",
  );
  assert.match(
    await readFile(agentPath, "utf8"),
    /Resolved Agent/,
    "the working-tree resolution is untouched",
  );
  await runGit(homeRepoPath, ["merge", "--abort"]).catch(() => {});
});

test("P1/#1: a failed commit on an UNTRACKED document restores its bytes and leaves it completely unstaged", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "untracked-rollback");
  const relativePath = "agents/untracked-agent.md";
  const agentPath = path.join(homeRepoPath, relativePath);
  const original = [
    "---",
    "id: untracked-agent",
    "name: Untracked Agent",
    "role: Reviews diffs",
    "harness: claude",
    "skills: []",
    "permissionMode: read-only",
    "locked: false",
    "worktreePreference: auto",
    "---",
    "",
    "Original instructions.",
    "",
  ].join("\n");
  await writeFile(agentPath, original, "utf8");

  // A directory squatting on the branch ref lock makes the COMMIT fail after
  // the write was staged: only a correct rollback unstages it again.
  const refLock = path.join(homeRepoPath, ".git", "refs", "heads", "main.lock");
  await mkdir(refLock, { recursive: true });
  try {
    await assert.rejects(
      homeRepo.updateAgent("untracked-agent", {
        ...validAgent,
        name: "Untracked Agent",
        instructions: "Changed instructions.",
      }),
    );
  } finally {
    await rm(refLock, { recursive: true, force: true });
  }

  assert.equal(
    await readFile(agentPath, "utf8"),
    original,
    "the working-tree bytes are restored",
  );
  assert.equal(
    await runGit(homeRepoPath, ["ls-files", "--stage", "--", relativePath]),
    "",
    "the path is not staged at all",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain", "--", relativePath]),
    `?? ${relativePath}`,
  );
});

// ---------------------------------------------------------------------------
// P1 #2: kernel-enforced SQLite lock + in-process queue
// ---------------------------------------------------------------------------

test("P1/#2: a real child process holds the lock and the parent acquires only after it exits", async (t) => {
  const { homeRepoPath } = await makeHome(t, "cross-process");
  const gitDirectory = await gitGitDirectory(homeRepoPath);
  assert.ok(gitDirectory);
  const { child, ready } = await holdLockInChild(t, gitDirectory);
  await ready;

  const lock = new HomeRepoProcessLock(gitDirectory, 10_000);
  const startedAt = Date.now();
  let acquired = false;
  const waiting = lock.acquire().then((release) => {
    acquired = true;
    return release;
  });
  // While the child lives, acquisition must NOT succeed.
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(acquired, false, "the parent must not steal the live lock");
  child.kill("SIGTERM");
  await once(child, "exit");
  const release = await waiting;
  assert.equal(acquired, true);
  assert.ok(
    Date.now() - startedAt >= 200,
    "the parent waited for the child instead of winning immediately",
  );
  await release();

  const repo = new HomeRepo({ path: homeRepoPath, externalSkillsDirs: [] });
  assert.equal(
    (await repo.createAgent({ ...validAgent, id: "after-child" })).id,
    "after-child",
  );
  await cleanStatus(homeRepoPath);
});

test("P1/#2: SIGKILL of the holder releases the kernel lock immediately with zero stale cleanup", async (t) => {
  const { homeRepoPath } = await makeHome(t, "sigkill-lock");
  const gitDirectory = await gitGitDirectory(homeRepoPath);
  assert.ok(gitDirectory);
  const { child, ready } = await holdLockInChild(t, gitDirectory);
  await ready;

  await assert.rejects(
    new HomeRepoProcessLock(gitDirectory, 150).acquire(),
    /Timed out waiting for the Home Repo mutation lock/,
  );
  child.kill("SIGKILL");
  await once(child, "exit");

  const startedAt = Date.now();
  const release = await new HomeRepoProcessLock(gitDirectory, 2_000).acquire();
  assert.ok(
    Date.now() - startedAt < 1_000,
    "a killed holder's lock is free instantly; nothing is reaped",
  );
  await release();

  // No stale lock metadata of any kind is consulted or left behind.
  assert.equal(await exists(path.join(gitDirectory, "kuro-home.lock")), false);
  assert.equal(
    await exists(path.join(gitDirectory, "kuro-home.reap.lock")),
    false,
  );
});

test("P1/#2: two HomeRepo instances in ONE process serialize through the per-gitDir queue", async (t) => {
  const { homeRepoPath } = await makeHome(t, "same-process-queue");
  const first = new HomeRepo({ path: homeRepoPath, externalSkillsDirs: [] });
  const second = new HomeRepo({ path: homeRepoPath, externalSkillsDirs: [] });
  await Promise.all([
    first.createAgent({ ...validAgent, id: "from-first" }),
    second.createAgent({ ...validAgent, id: "from-second" }),
  ]);
  assert.ok(await first.findAgent("from-first"));
  assert.ok(await second.findAgent("from-second"));
  await cleanStatus(homeRepoPath);
  // Each mutation is its own commit: no interleaved index state exists.
  const log = await runGit(homeRepoPath, ["log", "--pretty=%s"]);
  assert.equal(
    log.split("\n").filter((line) => line.includes("add Agent")).length,
    2,
  );
  assert.deepEqual(
    (await runGit(homeRepoPath, ["status", "--porcelain"])).split("\n").filter(Boolean),
    [],
  );
});

test("P1/#2: the lock database never appears in git status, in a normal repo or a linked worktree", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "lock-status");
  await homeRepo.createAgent({ ...validAgent, id: "normal-agent" });
  await cleanStatus(homeRepoPath);
  assert.equal(
    await exists(path.join(homeRepoPath, "kuro-home.lock.sqlite")),
    false,
  );

  const root = await makeTempDir("lock-worktree");
  t.after(() => removeDir(root));
  const repo = path.join(root, "repo");
  await runGit(root, ["init", "--initial-branch=main", repo]);
  await writeFile(
    path.join(repo, "kuro-home.yaml"),
    "schema: kuro-home-repo\nversion: 1\n",
  );
  await writeFile(path.join(repo, "README.md"), "# Repo\n", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitCommit(repo, "chore: marker");
  const worktree = path.join(root, "worktree");
  await runGit(repo, ["worktree", "add", "--detach", worktree, "HEAD"]);
  const worktreeRepo = new HomeRepo({ path: worktree, externalSkillsDirs: [] });
  await worktreeRepo.init();
  await worktreeRepo.createAgent({ ...validAgent, id: "worktree-agent" });
  await cleanStatus(worktree);
  const gitDirectory = await gitGitDirectory(worktree);
  assert.ok(gitDirectory);
  assert.equal(
    await exists(path.join(gitDirectory, "kuro-home.lock.sqlite")),
    true,
  );
});

// ---------------------------------------------------------------------------
// P1 #3: Solo rebinding never overwrites a user's Squad or uncommitted edits
// ---------------------------------------------------------------------------

async function makeFixedHome(
  t: TestContext,
  prefix: string,
  projectId: string,
): Promise<{ root: string; homeRepoPath: string; homeRepo: HomeRepo; businessRepo: string }> {
  const root = await makeTempDir(prefix);
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root, "business-repo");
  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    externalSkillsDirs: [],
    idFactory: () => projectId,
  });
  await homeRepo.init();
  return { root, homeRepoPath, homeRepo, businessRepo };
}

test("P1/#3: a user-created zero-member Squad named squad-<projectId> is never overwritten on rebind", async (t) => {
  const projectId = "fixed-project";
  const { homeRepoPath, homeRepo, businessRepo } = await makeFixedHome(
    t,
    "rebind-user-squad",
    projectId,
  );
  await homeRepo.createAgent({ ...validAgent, id: "other-agent" });
  const userSquadId = `squad-${projectId}`;
  await homeRepo.createSquad({
    id: userSquadId,
    name: "My Reusable Squad",
    leader: "other-agent",
    members: [],
    description: "Hand-authored by the user.",
  });
  const userSquadPath = path.join(homeRepoPath, "squads", `${userSquadId}.md`);
  const before = await readFile(userSquadPath, "utf8");
  const { project } = await homeRepo.registerProject({
    name: "Rebind Project",
    path: businessRepo,
    squadId: userSquadId,
  });

  const rebound = await homeRepo.updateProjectBinding(project.id, {
    agentId: "solo-engineer",
  });
  assert.equal(rebound.mode, "solo");
  assert.equal(rebound.leader, "solo-engineer");
  assert.notEqual(rebound.squad, userSquadId);
  assert.equal(
    await readFile(userSquadPath, "utf8"),
    before,
    "the user's Squad document is completely untouched",
  );
  const generated = await homeRepo.findSquad(rebound.squad);
  assert.ok(generated);
  assert.equal(generated.generated, true);
  assert.deepEqual(generated.members, []);
  await cleanStatus(homeRepoPath);
});

test("P1/#3: a Squad named squad-<projectId> WITH members is left intact and rebinding succeeds instead of 400", async (t) => {
  const projectId = "fixed-project";
  const { homeRepoPath, homeRepo, businessRepo } = await makeFixedHome(
    t,
    "rebind-member-squad",
    projectId,
  );
  await homeRepo.createAgent({ ...validAgent, id: "other-agent" });
  const userSquadId = `squad-${projectId}`;
  await homeRepo.createSquad({
    id: userSquadId,
    name: "Member Squad",
    leader: "other-agent",
    members: ["solo-engineer"],
    description: "A real Squad coincidentally named like a generated one.",
  });
  const userSquadPath = path.join(homeRepoPath, "squads", `${userSquadId}.md`);
  const before = await readFile(userSquadPath, "utf8");
  const { project } = await homeRepo.registerProject({
    name: "Rebind Project",
    path: businessRepo,
    squadId: userSquadId,
  });
  assert.equal(project.mode, "squad");

  const rebound = await homeRepo.updateProjectBinding(project.id, {
    agentId: "solo-engineer",
  });
  assert.equal(rebound.mode, "solo");
  assert.notEqual(rebound.squad, userSquadId);
  assert.equal(await readFile(userSquadPath, "utf8"), before);
  assert.deepEqual((await homeRepo.findSquad(userSquadId))?.members, [
    "solo-engineer",
  ]);
  const generated = await homeRepo.findSquad(rebound.squad);
  assert.ok(generated);
  assert.equal(generated.generated, true);
  await cleanStatus(homeRepoPath);
});

test("P1/#3: a generated Solo Squad with uncommitted edits is never rewritten; a fresh Squad is allocated", async (t) => {
  const projectId = "fixed-project";
  const { homeRepoPath, homeRepo, businessRepo } = await makeFixedHome(
    t,
    "rebind-dirty-squad",
    projectId,
  );
  await homeRepo.createAgent({ ...validAgent, id: "other-agent" });
  const { project } = await homeRepo.registerProject({
    name: "Rebind Project",
    path: businessRepo,
  });
  const squadPath = path.join(
    homeRepoPath,
    "squads",
    `${project.squad}.md`,
  );
  const committed = await readFile(squadPath, "utf8");
  const dirty = `${committed}\nUncommitted user prose.\n`;
  await writeFile(squadPath, dirty, "utf8");

  const rebound = await homeRepo.updateProjectBinding(project.id, {
    agentId: "other-agent",
  });
  assert.notEqual(rebound.squad, project.squad);
  assert.equal(
    await readFile(squadPath, "utf8"),
    dirty,
    "the dirty generated Squad is left exactly as the user edited it",
  );
  const fresh = await homeRepo.findSquad(rebound.squad);
  assert.ok(fresh);
  assert.equal(fresh.generated, true);
  assert.equal(fresh.leader, "other-agent");
});

// ---------------------------------------------------------------------------
// P2 #5: dirty project.md is refused before a rebind commit
// ---------------------------------------------------------------------------

test("P2/#5: an uncommitted project.md edit makes PATCH /api/projects/:id return 409 document_dirty and never sweeps it in", async (t) => {
  const { homeRepoPath, businessRepo, url } = await setupDaemon(t, {
    prefix: "dirty-project",
  });
  const project = await registerProject(url, businessRepo);
  const projectPath = path.join(homeRepoPath, "projects", project.id, "project.md");
  const committed = await readFile(projectPath, "utf8");
  const dirty = `${committed}\nA manual note that is not committed yet.\n`;
  await writeFile(projectPath, dirty, "utf8");
  const headBefore = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);

  const response = await requestJson<ErrorBody>(
    `${url}/api/projects/${project.id}`,
    "PATCH",
    { setupHook: "echo hook" },
  );
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, "document_dirty");
  assert.equal(await readFile(projectPath, "utf8"), dirty);
  assert.equal(await runGit(homeRepoPath, ["rev-parse", "HEAD"]), headBefore);
  assert.match(
    await runGit(homeRepoPath, ["status", "--porcelain", "--", `projects/${project.id}/project.md`]),
    /M /,
    "the manual edit stays in the working tree",
  );
  assert.equal(
    await runGit(homeRepoPath, ["diff", "--cached", "--name-only"]),
    "",
    "nothing was staged into the index",
  );
});

// ---------------------------------------------------------------------------
// P2 #6: byte-preserving frontmatter splice, BOM, trailing fence whitespace
// ---------------------------------------------------------------------------

test("P2/#6: a flow-map frontmatter entry stays byte-identical through lock and unlock", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "yaml-splice");
  const habitPath = path.join(homeRepoPath, "habits", "global", "meta.md");
  const raw = [
    "---",
    "id: meta-habit",
    "title: Meta Habit",
    "scope: global",
    "priority: normal",
    "tags: [quality]",
    "meta: { a: 1 }",
    "locked: false",
    "---",
    "",
    "Body stays put.",
    "",
  ].join("\n");
  await writeFile(habitPath, raw, "utf8");
  await runGit(homeRepoPath, ["add", "--", "habits/global/meta.md"]);
  await gitCommit(homeRepoPath, "test: add meta habit");

  await homeRepo.setHabitLocked("meta-habit", true);
  const locked = await readFile(habitPath, "utf8");
  assert.match(locked, /meta: \{ a: 1 \}/);
  assert.doesNotMatch(locked, /meta:\{a: 1\}/);
  assert.equal(locked, raw.replace("locked: false", "locked: true"));

  await homeRepo.setHabitLocked("meta-habit", false);
  assert.equal(await readFile(habitPath, "utf8"), raw);
  await cleanStatus(homeRepoPath);
});

test("P2/#6: a BOM and trailing fence whitespace survive Habit and Project-note lock toggles", async (t) => {
  const { homeRepoPath, homeRepo, businessRepo, root } = await makeFixedHome(
    t,
    "yaml-bom",
    "bom-project",
  );
  const habitPath = path.join(homeRepoPath, "habits", "global", "bom.md");
  const habitRaw = [
    "\uFEFF---   ",
    "id: bom-habit",
    "title: BOM Habit",
    "scope: global",
    "priority: normal",
    "tags: [quality]",
    "locked: false",
    "--- \t",
    "",
    "Habit body with BOM.",
    "",
  ].join("\n");
  await writeFile(habitPath, habitRaw, "utf8");
  await runGit(homeRepoPath, ["add", "--", "habits/global/bom.md"]);
  await gitCommit(homeRepoPath, "test: add bom habit");

  const lockedHabit = await homeRepo.setHabitLocked("bom-habit", true);
  assert.equal(lockedHabit.locked, true);
  const lockedRaw = await readFile(habitPath, "utf8");
  assert.equal(
    lockedRaw,
    habitRaw.replace("locked: false", "locked: true"),
    "only the value changes; BOM, fences, body are byte-identical",
  );
  assert.equal(lockedRaw.split("---").length, habitRaw.split("---").length);
  const habits = await homeRepo.listHabits();
  assert.ok(habits.find((habit) => habit.id === "bom-habit"));
  await homeRepo.setHabitLocked("bom-habit", false);
  assert.equal(await readFile(habitPath, "utf8"), habitRaw);

  // A Project note with the same shape parses through the tolerant reader and
  // locks in place without duplicating its frontmatter.
  const { project } = await homeRepo.registerProject({
    name: "BOM Project",
    path: businessRepo,
  });
  const notesDir = path.join(homeRepoPath, "projects", project.id, "notes");
  await mkdir(notesDir, { recursive: true });
  const notePath = path.join(notesDir, "bom-note.md");
  const noteRaw = [
    "\uFEFF---  ",
    "title: BOM Note",
    "locked: false",
    "---\t",
    "",
    "## Note body",
    "",
  ].join("\n");
  await writeFile(notePath, noteRaw, "utf8");
  await runGit(homeRepoPath, ["add", "--", `projects/${project.id}`]);
  await gitCommit(homeRepoPath, "test: add bom note");
  const notes = await homeRepo.listProjectNotes(project);
  const note = notes.find((entry) => entry.relativePath === "notes/bom-note.md");
  assert.ok(note);
  assert.equal(note.locked, false);
  await homeRepo.setProjectNoteLocked(project.id, note.id, true);
  const noteLocked = await readFile(notePath, "utf8");
  assert.equal(noteLocked, noteRaw.replace("locked: false", "locked: true"));
  assert.equal(noteLocked.split("---").length, noteRaw.split("---").length);
  const refreshed = (await homeRepo.listProjectNotes(project)).find(
    (entry) => entry.relativePath === "notes/bom-note.md",
  );
  assert.equal(refreshed?.locked, true);
  await cleanStatus(homeRepoPath);
  void root;
});

// ---------------------------------------------------------------------------
// P2 #7: shared detached read-only worktree helper + crash recovery
// ---------------------------------------------------------------------------

test("P2/#7: the shared read-only helper creates a detached checkout, leaks no branch, and always cleans up", async (t) => {
  const root = await makeTempDir("readonly-worktree");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });

  let observedPath = "";
  await manager.withReadOnlyWorktree(
    { repoPath: repo, missionId: "mission-ro", workerRunId: "leader-turn-1" },
    async (provision) => {
      observedPath = provision.worktreePath;
      assert.equal(provision.readOnly, true);
      assert.equal(provision.branch, "");
      assert.equal(
        await runGit(provision.worktreePath, ["symbolic-ref", "--short", "HEAD"]).then(
          () => false,
          () => true,
        ),
        true,
        "a read-only checkout is detached, never on a branch",
      );
      await writeFile(path.join(provision.worktreePath, "scratch.txt"), "x", "utf8");
    },
  );
  assert.equal(await exists(observedPath), false, "the checkout is removed");
  assert.deepEqual(await worktreeList(repo), [canonicalPath(repo)]);
  assert.deepEqual(
    (await runGit(repo, ["branch", "--list", "--format=%(refname:short)"]))
      .split("\n")
      .filter(Boolean),
    ["main"],
    "zero branches were ever created",
  );
});

test("P2/#7: sweeping a crashed read-only checkout unregisters it from the target repository", async (t) => {
  const root = await makeTempDir("readonly-crash");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "business-repo");
  const manager = new WorktreeManager({ root: path.join(root, "worktrees") });

  // Simulate a SIGKILL mid-turn: provision, then skip every cleanup step.
  const abandoned = await manager.provisionReadOnly({
    repoPath: repo,
    missionId: "mission-crash",
    workerRunId: "leader-session-1",
  });
  assert.equal(await exists(abandoned.worktreePath), true);
  assert.equal((await worktreeList(repo)).length, 2, "Git still registers it");

  await manager.sweep({ projectPaths: [repo] });

  assert.equal(await exists(abandoned.worktreePath), false);
  assert.deepEqual(
    await worktreeList(repo),
    [canonicalPath(repo)],
    "no stale worktree registration survives the sweep",
  );
  assert.deepEqual(
    (await runGit(repo, ["branch", "--list", "--format=%(refname:short)"]))
      .split("\n")
      .filter(Boolean),
    ["main"],
    "zero leaked branches",
  );
});

async function worktreeList(repo: string): Promise<string[]> {
  const output = await runGit(repo, ["worktree", "list", "--porcelain"]);
  return output
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => canonicalPath(line.slice("worktree ".length)));
}

// ---------------------------------------------------------------------------
// P2 #8: Leader and Squad resolve as one coherent pair
// ---------------------------------------------------------------------------

interface CommanderTools {
  call(name: string, args?: Record<string, unknown>): Promise<unknown>;
}

/** Opens the Commander MCP endpoint a Leader Session received. */
async function withCommanderTools<T>(
  request: HarnessRunRequest,
  run: (tools: CommanderTools) => Promise<T>,
): Promise<T> {
  const server = request.mcpServers?.[0];
  assert.ok(server, "a Squad Leader Session must receive the Commander endpoint");
  const client = new Client({ name: "round3-leader", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: server.headers ?? {} },
  });
  await client.connect(transport);
  try {
    return await run({
      async call(name, args = {}) {
        const result = (await client.callTool({
          name,
          arguments: args,
        })) as { content?: { type: string; text?: string }[]; isError?: boolean };
        assert.notEqual(result.isError, true, `${name} returned an MCP error`);
        const text = result.content?.find((entry) => entry.type === "text")?.text;
        assert.ok(text, `${name} returned no JSON text`);
        return JSON.parse(text);
      },
    });
  } finally {
    await client.close().catch(() => {});
  }
}

test("P2/#8: a deleted Squad never leaves its old Leader paired against the Project's new Squad", async (t) => {
  const squadLists: {
    squadId: string;
    leaderAgentId: string;
    members: { agentId: string }[];
  }[] = [];
  const leaderRequests: HarnessRunRequest[] = [];
  const claude = new FakeHarnessAdapter({
    id: "claude",
    onRun: async (request) => {
      if (request.mcpServers === undefined) return;
      leaderRequests.push(request);
      const listed = await withCommanderTools(request, (tools) =>
        tools.call("squad_list"),
      );
      squadLists.push(
        listed as {
          squadId: string;
          leaderAgentId: string;
          members: { agentId: string }[];
        },
      );
    },
  });
  const { root, url } = await setupDaemon(t, {
    prefix: "coherent-pair",
    adapters: [claude, new FakeHarnessAdapter({ id: "codex" })],
  });
  await createAgent(url, { id: "leader-l1" });
  await createAgent(url, { id: "leader-l2" });
  await createAgent(url, { id: "member-m1", harness: "codex" });
  const squadA = await postJson<{ error?: unknown }>(`${url}/api/squads`, {
    id: "squad-a",
    name: "Squad A",
    leader: "leader-l1",
    members: ["member-m1"],
    description: "Squad A.",
  });
  assert.equal(squadA.status, 201);
  const project = await registerProject(
    url,
    await makeGitRepository(root, "coherent-business"),
    { squadId: "squad-a" },
  );

  const mission = await startCompletedMission(url, project.id);
  assert.equal(squadLists.at(-1)?.leaderAgentId, "leader-l1");

  // Squad B makes the OLD Leader a subordinate MEMBER. Then the old Squad is
  // deleted while the old Leader still exists — the exact incoherent pair a
  // naive "find the old leader by id" fallback produces.
  const squadB = await postJson<{ error?: unknown }>(`${url}/api/squads`, {
    id: "squad-b",
    name: "Squad B",
    leader: "leader-l2",
    members: ["leader-l1"],
    description: "Squad B.",
  });
  assert.equal(squadB.status, 201);
  const rebound = await requestJson(
    `${url}/api/projects/${project.id}`,
    "PATCH",
    { squadId: "squad-b" },
  );
  assert.equal(rebound.status, 200);
  const squads = await getJson<{ squads: { id: string; revision: string }[] }>(
    `${url}/api/squads`,
  );
  const oldSquad = squads.body.squads.find((entry) => entry.id === "squad-a");
  assert.ok(oldSquad);
  const removed = await requestJson(
    `${url}/api/squads/squad-a?expectedRevision=${oldSquad.revision}`,
    "DELETE",
  );
  assert.equal(removed.status, 200);

  const followUp = await postJson<{ failure: string | null }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "continue on the coherent Squad" },
  );
  assert.equal(followUp.status, 200);
  assert.equal(followUp.body.failure, null);

  assert.equal(
    leaderRequests.at(-1)?.agentId,
    "leader-l2",
    "the follow-up Leader Session is Squad B's Leader",
  );
  const listed = squadLists.at(-1);
  assert.ok(listed);
  assert.equal(listed.squadId, "squad-b");
  assert.equal(listed.leaderAgentId, "leader-l2");
  assert.deepEqual(
    listed.members.map((member) => member.agentId).sort(),
    ["leader-l1", "leader-l2"],
    "the old Leader is a subordinate member, never the dispatcher",
  );
});

// ---------------------------------------------------------------------------
// P2 #9: model and args are scoped to the Agent's own Harness
// ---------------------------------------------------------------------------

test("P2/#9: switching Harness on a follow-up turn never forwards the bound Harness's model or args", async (t) => {
  const claude = new FakeHarnessAdapter({ id: "claude" });
  const codex = new FakeHarnessAdapter({ id: "codex" });
  const { root, url } = await setupDaemon(t, {
    prefix: "harness-switch",
    adapters: [claude, codex],
  });
  await createAgent(url, {
    id: "switch-agent",
    harness: "claude",
    model: "claude-opus-4",
    args: ["--effort", "high"],
  });
  const project = await registerProject(
    url,
    await makeGitRepository(root, "switch-business"),
    { agentId: "switch-agent" },
  );
  const mission = await startCompletedMission(url, project.id);
  assert.equal(claude.requests.length, 1);
  assert.equal(claude.requests[0]?.model, "claude-opus-4");
  assert.deepEqual(claude.requests[0]?.args, ["--effort", "high"]);

  const followUp = await postJson<{ failure: string | null }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "continue on codex", harnessId: "codex" },
  );
  assert.equal(followUp.status, 200);
  assert.equal(followUp.body.failure, null);
  const codexRequest = codex.requests.at(-1);
  assert.ok(codexRequest);
  assert.equal(codexRequest.harnessId, "codex");
  assert.equal(
    codexRequest.model,
    undefined,
    "Claude's model is never sent to Codex",
  );
  assert.equal(
    codexRequest.args,
    undefined,
    "Claude's --effort high is never sent to Codex",
  );
});

test("P2/#9: a Worker Run with an overridden Harness receives no model or args from the Agent's bound Harness", async (t) => {
  const claude = new FakeHarnessAdapter({
    id: "claude",
    onRun: async (request) => {
      if (request.mcpServers === undefined) return;
      await withCommanderTools(request, async (tools) => {
        await tools.call("worker_dispatch", {
          objective: "Do the delegated work",
          agentId: "override-coder",
          harnessId: "codex",
        });
      });
    },
  });
  const codex = new FakeHarnessAdapter({ id: "codex" });
  const { root, url } = await setupDaemon(t, {
    prefix: "worker-harness-override",
    adapters: [claude, codex],
  });
  await createAgent(url, { id: "override-lead" });
  await createAgent(url, {
    id: "override-coder",
    harness: "claude",
    model: "claude-opus-4",
    args: ["--effort", "high"],
    permissionMode: "workspace-write",
    worktreePreference: "auto",
  });
  const squad = await postJson<{ error?: unknown }>(`${url}/api/squads`, {
    id: "override-squad",
    name: "Override Squad",
    leader: "override-lead",
    members: ["override-coder"],
    description: "Overrides the worker Harness.",
  });
  assert.equal(squad.status, 201);
  const project = await registerProject(
    url,
    await makeGitRepository(root, "override-business"),
    { squadId: "override-squad" },
  );
  const mission = await startCompletedMission(url, project.id, "Delegate with a Harness override");
  const detail = await getJson<{
    workerRuns: { agentId: string; harnessId: string }[];
  }>(`${url}/api/missions/${mission.id}`);
  const workerRun = detail.body.workerRuns.find(
    (run) => run.agentId === "override-coder",
  );
  assert.ok(workerRun);
  assert.equal(workerRun.harnessId, "codex");
  const workerRequest = codex.requests.find(
    (request) => request.agentId === "override-coder",
  );
  assert.ok(workerRequest);
  assert.equal(workerRequest.model, undefined);
  assert.equal(workerRequest.args, undefined);
});
