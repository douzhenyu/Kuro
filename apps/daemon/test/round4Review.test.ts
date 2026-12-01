import assert from "node:assert/strict";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  documentIdSchema,
  type AgentInput,
  type MissionRecord,
  type ProjectBinding,
  type SquadDefinition,
} from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
import {
  ExternalSkillsPathConflictError,
  HomeRepo,
  type HomeRepoOptions,
} from "../src/homeRepo.ts";
import {
  git,
  gitIndexEntries,
  gitRestoreIndexEntries,
} from "../src/git.ts";
import { parseMarkdownFrontmatter } from "../src/documents.ts";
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

interface ErrorBody {
  error: { code: string; message: string };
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

async function setupDaemon(t: TestContext) {
  const root = await makeTempDir("round4");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root, "business-repo");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    adapters: [new FakeHarnessAdapter()],
    externalSkillsDirs: [],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  return { root, homeRepoPath, businessRepo, daemon, url };
}

/**
 * A directory squatting on `refs/heads/main.lock` makes the next commit fail.
 * The mutation is REQUIRED to reject, so a success fails the test.
 */
async function expectCommitFailure(
  homeRepoPath: string,
  run: () => Promise<unknown>,
): Promise<void> {
  const refLock = path.join(homeRepoPath, ".git", "refs", "heads", "main.lock");
  await mkdir(refLock, { recursive: true });
  try {
    await assert.rejects(run);
  } finally {
    await rm(refLock, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// P1 #2: reuse decision uses the Squad's actually discovered file path
// ---------------------------------------------------------------------------

test("R4/P1#2: a renamed generated Solo Squad is never rewritten; rebinding allocates a fresh id and keeps the user's squad-<projectId> file", async (t) => {
  const projectId = "fixed-project";
  const { homeRepoPath, homeRepo, businessRepo } = await (async () => {
    const root = await makeTempDir("r4-rebind");
    t.after(() => removeDir(root));
    const homeRepoPath = path.join(root, "kuro-home");
    const businessRepo = await makeGitRepository(root, "business-repo");
    const homeRepo = new HomeRepo({
      path: homeRepoPath,
      externalSkillsDirs: [],
      idFactory: () => projectId,
    });
    await homeRepo.init();
    return { homeRepoPath, homeRepo, businessRepo };
  })();
  await homeRepo.createAgent({ ...validAgent, id: "other-agent" });
  const { project } = await homeRepo.registerProject({
    name: "Rebind Project",
    path: businessRepo,
  });
  const generatedPath = path.join(
    homeRepoPath,
    "squads",
    `${project.squad}.md`,
  );
  const generatedBefore = await readFile(generatedPath, "utf8");

  // The user renames Kuro's generated Solo Squad and commits a reusable Squad
  // at the conventional `squad-<projectId>.md` path.
  const renamedPath = path.join(homeRepoPath, "squads", "renamed-solo.md");
  await rename(generatedPath, renamedPath);
  const userSquadPath = path.join(
    homeRepoPath,
    "squads",
    `${project.squad}.md`,
  );
  const userSquadContent = [
    "---",
    "id: user-squad",
    "name: User Squad",
    "leader: other-agent",
    "members: []",
    "description: Hand-authored by the user.",
    "---",
    "",
    "# User Squad",
    "",
  ].join("\n");
  await writeFile(userSquadPath, userSquadContent, "utf8");
  await runGit(homeRepoPath, ["add", "--all"]);
  await gitCommit(homeRepoPath, "test: rename generated squad and add a user squad");

  const rebound = await homeRepo.updateProjectBinding(project.id, {
    agentId: "other-agent",
  });
  assert.equal(rebound.mode, "solo");
  assert.equal(rebound.leader, "other-agent");
  assert.notEqual(rebound.squad, project.squad);
  assert.equal(
    await readFile(renamedPath, "utf8"),
    generatedBefore,
    "the renamed generated Squad is left untouched",
  );
  assert.equal(
    await readFile(userSquadPath, "utf8"),
    userSquadContent,
    "the user's reusable Squad at the original path is completely intact",
  );
  const allocated = await homeRepo.findSquad(rebound.squad);
  assert.ok(allocated);
  assert.equal(allocated.generated, true);
  assert.deepEqual(allocated.members, []);
  assert.equal(allocated.leader, "other-agent");
  assert.equal(
    await exists(
      path.join(homeRepoPath, "squads", `${rebound.squad}.md`),
    ),
    true,
    "the fresh Solo Squad id names a file that did not exist before",
  );
  await cleanStatus(homeRepoPath);
});

// ---------------------------------------------------------------------------
// P2 #3: rollback restores file mode and SHA-256 / newline index entries
// ---------------------------------------------------------------------------

test("R4/P2#3: a failed commit restores a 0755 document's permission bits", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "r4-mode");
  const agent = await homeRepo.createAgent({
    ...validAgent,
    id: "mode-agent",
  });
  const agentPath = path.join(homeRepoPath, "agents", "mode-agent.md");
  const original = await readFile(agentPath, "utf8");
  const { chmod } = await import("node:fs/promises");
  await chmod(agentPath, 0o755);
  const headBefore = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);

  await expectCommitFailure(homeRepoPath, () =>
    homeRepo.updateAgent(agent.id, {
      ...validAgent,
      name: "Mode Agent",
      instructions: "Changed instructions.",
    }),
  );
  assert.equal(await readFile(agentPath, "utf8"), original);
  assert.equal(
    (await lstat(agentPath)).mode & 0o777,
    0o755,
    "rollback must not silently degrade 0755 to 0644",
  );
  assert.equal(await runGit(homeRepoPath, ["rev-parse", "HEAD"]), headBefore);
  // The 0755 change is itself a working-tree mode change, so the tree is not
  // "clean"; the index must still point at the previously committed mode.
  assert.match(
    await runGit(homeRepoPath, ["ls-files", "--stage", "--", "agents/mode-agent.md"]),
    /^100644 /,
    "the prior index entry (and its mode) is restored",
  );
});

test("R4/P2#3: index entries restore in a SHA-256 repository and for a filename containing a newline", async (t) => {
  const root = await makeTempDir("r4-index");
  t.after(() => removeDir(root));
  const repo = path.join(root, "sha256-repo");
  await runGit(root, [
    "init",
    "--initial-branch=main",
    "--object-format=sha256",
    repo,
  ]);
  await writeFile(path.join(repo, "notes.md"), "v1\n", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitCommit(repo, "test: initial commit");

  const before = await gitIndexEntries(repo, "notes.md");
  assert.equal(before.length, 1);
  assert.match(before[0]!.sha, /^[0-9a-f]{64}$/);

  await writeFile(path.join(repo, "notes.md"), "v2\n", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitRestoreIndexEntries(repo, "notes.md", before);
  assert.deepEqual(await gitIndexEntries(repo, "notes.md"), before);

  // A staged untracked path is cleared without hardcoding a 40-zero blob id.
  await writeFile(path.join(repo, "untracked.md"), "new\n", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitRestoreIndexEntries(repo, "untracked.md", []);
  assert.deepEqual(await gitIndexEntries(repo, "untracked.md"), []);

  // A filename containing a newline stays one NUL-terminated record.
  const weird = "line\nbreak.md";
  await writeFile(path.join(repo, weird), "weird-v1\n", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitCommit(repo, "test: add a newline filename");
  const weirdBefore = await gitIndexEntries(repo, weird);
  assert.equal(weirdBefore.length, 1);
  await writeFile(path.join(repo, weird), "weird-v2\n", "utf8");
  await runGit(repo, ["add", "--all"]);
  await gitRestoreIndexEntries(repo, weird, weirdBefore);
  assert.deepEqual(await gitIndexEntries(repo, weird), weirdBefore);
  const staged = await git(repo, ["ls-files", "-z", "--", weird], {
    trim: false,
  });
  assert.equal(staged, `${weird}\0`);
});

// ---------------------------------------------------------------------------
// P2 #4: interrupted Solo registration retry is fully transactional
// ---------------------------------------------------------------------------

test("R4/P2#4: a failed retry of an interrupted Solo registration leaves no Squad file and no staged change", async (t) => {
  const projectId = "interrupted-project";
  const root = await makeTempDir("r4-retry");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root, "business-repo");
  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    externalSkillsDirs: [],
    idFactory: () => projectId,
  });
  await homeRepo.init();
  const registered = await homeRepo.registerProject({
    name: "Interrupted Project",
    path: businessRepo,
  });
  const squadRelativePath = `squads/${registered.project.squad}.md`;
  const squadPath = path.join(homeRepoPath, squadRelativePath);
  // Simulate a crash that left `project.md` committed without its Solo Squad.
  await rm(squadPath, { force: true });
  await runGit(homeRepoPath, ["add", "--all"]);
  await gitCommit(homeRepoPath, "test: simulate an interrupted registration");
  const headBefore = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);

  await expectCommitFailure(homeRepoPath, () =>
    homeRepo.registerProject({
      name: "Interrupted Project",
      path: businessRepo,
    }),
  );
  assert.equal(
    await exists(squadPath),
    false,
    "the Squad this retry regenerated is removed again",
  );
  assert.equal(await runGit(homeRepoPath, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(
    await runGit(homeRepoPath, ["ls-files", "--", squadRelativePath]),
    "",
    "the Squad path is not staged",
  );
  await cleanStatus(homeRepoPath);
});

// ---------------------------------------------------------------------------
// P2 #5: setupHook: null removes ONLY that line
// ---------------------------------------------------------------------------

test("R4/P2#5: clearing setupHook with null removes only that line and preserves registeredAt", async (t) => {
  const { homeRepoPath, businessRepo, url } = await setupDaemon(t);
  const registered = await postJson<ProjectBinding>(`${url}/api/projects`, {
    name: "Hook Project",
    path: businessRepo,
    setupHook: "echo hi",
  });
  assert.equal(registered.status, 201);
  const projectPath = path.join(
    homeRepoPath,
    "projects",
    registered.body.id,
    "project.md",
  );
  const before = await readFile(projectPath, "utf8");
  assert.match(before, /^setupHook: echo hi$/m);
  assert.match(before, /^registeredAt:/m);

  const cleared = await requestJson<ProjectBinding>(
    `${url}/api/projects/${registered.body.id}`,
    "PATCH",
    { setupHook: null },
  );
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.setupHook, undefined);
  const after = await readFile(projectPath, "utf8");
  assert.doesNotMatch(after, /setupHook/);
  assert.match(after, /^registeredAt:/m, "registeredAt must survive");
  assert.match(after, /^id: /m);
  assert.match(after, /^squad: /m);
  assert.match(after, /^leader: /m);
  assert.match(after, /^mode: solo$/m);
  await cleanStatus(homeRepoPath);
});

// ---------------------------------------------------------------------------
// P2 #6: dirty checks and staging survive status.showUntrackedFiles=no and
// assume-unchanged
// ---------------------------------------------------------------------------

test("R4/P2#6: status.showUntrackedFiles=no never hides an untracked project.md", async (t) => {
  const { homeRepoPath, businessRepo, url } = await setupDaemon(t);
  const registered = await postJson<ProjectBinding>(`${url}/api/projects`, {
    name: "Untracked Project",
    path: businessRepo,
  });
  assert.equal(registered.status, 201);
  const projectRelativePath = `projects/${registered.body.id}/project.md`;
  const projectPath = path.join(homeRepoPath, projectRelativePath);
  const userBytes = `${await readFile(projectPath, "utf8")}\nHand-written note.\n`;
  await writeFile(projectPath, userBytes, "utf8");
  // Commit the deletion of the tracked file only: the edited file is now
  // untracked, exactly the state a `git rm --cached` leaves behind.
  await runGit(homeRepoPath, ["rm", "--cached", "--", projectRelativePath]);
  await gitCommit(homeRepoPath, "test: make project.md untracked");
  await runGit(homeRepoPath, ["config", "status.showUntrackedFiles", "no"]);
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain", "--", projectRelativePath]),
    "",
    "the repository setting really does hide the file from plain status",
  );

  const response = await requestJson<ErrorBody>(
    `${url}/api/projects/${registered.body.id}`,
    "PATCH",
    { setupHook: "echo hi" },
  );
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, "document_dirty");
  assert.equal(
    await readFile(projectPath, "utf8"),
    userBytes,
    "the user's untracked edit is never overwritten",
  );
  await runGit(homeRepoPath, ["config", "--unset", "status.showUntrackedFiles"]);
});

test("R4/P2#6: updating an assume-unchanged Agent still stages and commits a new HEAD", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "r4-assume");
  const agent = await homeRepo.createAgent({
    ...validAgent,
    id: "assume-agent",
  });
  const relativePath = "agents/assume-agent.md";
  await runGit(homeRepoPath, ["update-index", "--assume-unchanged", "--", relativePath]);
  const headBefore = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);

  const updated = await homeRepo.updateAgent(agent.id, {
    ...validAgent,
    name: "Coder",
    instructions: "New instructions that must reach HEAD.",
  });
  assert.equal(updated.instructions, "New instructions that must reach HEAD.");
  const headAfter = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);
  assert.notEqual(headAfter, headBefore, "the write must advance HEAD");
  assert.match(
    await runGit(homeRepoPath, ["show", `HEAD:${relativePath}`]),
    /New instructions that must reach HEAD/,
  );
  await cleanStatus(homeRepoPath);
});

// ---------------------------------------------------------------------------
// P2 #7: one shared frontmatter parser for Daemon read/write and Preview
// ---------------------------------------------------------------------------

const PLAIN_MARKDOWN_NOTE = [
  "---",
  "",
  "Plain prose line one.",
  "",
  "Plain prose line two.",
  "",
  "---",
  "",
  "# After the rules",
  "",
  "- item one",
  "",
].join("\n");

test("R4/P2#7: a plain Markdown note between horizontal rules renders in full and locks cleanly", async (t) => {
  const { root, homeRepoPath, homeRepo } = await makeHome(t, "r4-rules");
  const businessRepo = await makeGitRepository(root, "business-repo");
  const { project } = await homeRepo.registerProject({
    name: "Rules Project",
    path: businessRepo,
  });
  const notesDirectory = path.join(
    homeRepoPath,
    "projects",
    project.id,
    "notes",
  );
  await mkdir(notesDirectory, { recursive: true });
  const notePath = path.join(notesDirectory, "plain.md");
  await writeFile(notePath, PLAIN_MARKDOWN_NOTE, "utf8");
  await runGit(homeRepoPath, ["add", "--all"]);
  await gitCommit(homeRepoPath, "test: add a plain Markdown note");

  const [note] = await homeRepo.listProjectNotes(project);
  assert.ok(note);
  assert.equal(note.locked, false);
  assert.match(note.body, /Plain prose line two\./);
  assert.match(note.body, /item one/);

  const locked = await homeRepo.setProjectNoteLocked(
    project.id,
    note.id,
    true,
  );
  assert.equal(locked.locked, true);
  const lockedBytes = await readFile(notePath, "utf8");
  assert.equal(lockedBytes, `---\nlocked: true\n---\n\n${PLAIN_MARKDOWN_NOTE}`);
  assert.match(lockedBytes, /Plain prose line two\./);
  assert.match(lockedBytes, /^---$/m);

  const unlocked = await homeRepo.setProjectNoteLocked(
    project.id,
    note.id,
    false,
  );
  assert.equal(unlocked.locked, false);
  const unlockedBytes = await readFile(notePath, "utf8");
  assert.doesNotMatch(unlockedBytes, /locked: true/);
  assert.match(unlockedBytes, /Plain prose line two\./);
  await cleanStatus(homeRepoPath);
});

test("R4/P2#7: `---yaml` is never a closing fence, so the whole document is body", () => {
  const raw = "---\n---yaml\nBody prose\n";
  const parsed = parseMarkdownFrontmatter("note.md", raw);
  assert.deepEqual(parsed.data, {});
  assert.equal(parsed.body, raw.trim());
});

// ---------------------------------------------------------------------------
// P2 #12: a real linked Git directory inside an external Skill root is refused
// ---------------------------------------------------------------------------

test("R4/P2#12: a Home Repo whose .git file points inside an external Skill root is refused before the lock database exists", async (t) => {
  const root = await makeTempDir("r4-ext-gitdir");
  t.after(() => removeDir(root));
  const externalSkillsDir = path.join(root, "external-skills");
  await mkdir(externalSkillsDir, { recursive: true });
  const gitDirectory = path.join(externalSkillsDir, "repo.git");
  const homeRepoPath = path.join(root, "kuro-home");
  await runGit(root, [
    "init",
    "--initial-branch=main",
    "--separate-git-dir",
    gitDirectory,
    homeRepoPath,
  ]);

  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    externalSkillsDirs: [externalSkillsDir],
  });
  await assert.rejects(
    homeRepo.init(),
    (error: unknown) => error instanceof ExternalSkillsPathConflictError,
  );
  assert.equal(
    await exists(path.join(gitDirectory, "kuro-home.lock.sqlite")),
    false,
    "the lock database is never created in the conflicting Git directory",
  );
});

// ---------------------------------------------------------------------------
// P2 #13: duplicated Agent name and id stay inside the 120-character contract
// ---------------------------------------------------------------------------

test("R4/P2#13: duplicating a 120-character Agent name and id yields a valid copy that can be updated and added to a Squad", async (t) => {
  const { homeRepo } = await makeHome(t, "r4-clamp");
  const name = "N".repeat(120);
  const id = "a".repeat(120);
  await homeRepo.createAgent({ ...validAgent, id, name });

  const copy = await homeRepo.duplicateAgent(id);
  assert.ok(copy.id.length <= 120, `id length ${copy.id.length}`);
  assert.ok(copy.name.length <= 120, `name length ${copy.name.length}`);
  assert.equal(documentIdSchema.safeParse(copy.id).success, true);
  assert.match(copy.id, /-copy$/);

  const updated = await homeRepo.updateAgent(copy.id, {
    ...validAgent,
    name: copy.name,
    instructions: "Updated copy.",
  });
  assert.equal(updated.id, copy.id);

  const squad = await homeRepo.createSquad({
    name: "Copy Squad",
    leader: "solo-engineer",
    members: [copy.id],
    description: "Uses the clamped copy.",
  });
  assert.deepEqual(squad.members, [copy.id]);
});

// ---------------------------------------------------------------------------
// P2 #10: a Squad whose last member was removed runs follow-ups as Solo
// ---------------------------------------------------------------------------

test("R4/P2#10: a follow-up on a Squad Mission whose last member was removed runs Solo on a Harness without MCP tools", async (t) => {
  const root = await makeTempDir("r4-solo-followup");
  t.after(() => removeDir(root));
  const claude = new FakeHarnessAdapter({ id: "claude" });
  const codex = new FakeHarnessAdapter({ id: "codex" });
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [claude, codex],
    externalSkillsDirs: [],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  const businessRepo = await makeGitRepository(root);
  const member = await postJson<{ agent: { id: string } }>(
    `${url}/api/agents`,
    {
      ...validAgent,
      id: "codex-member",
      name: "Codex Member",
      harness: "codex",
    },
  );
  assert.equal(member.status, 201);
  const squad = await postJson<{ squad: SquadDefinition }>(
    `${url}/api/squads`,
    {
      name: "Member Squad",
      leader: "solo-engineer",
      members: ["codex-member"],
      description: "One member.",
    },
  );
  assert.equal(squad.status, 201);
  const project = await postJson<ProjectBinding>(`${url}/api/projects`, {
    name: "Solo After Removal",
    path: businessRepo,
    squadId: squad.body.squad.id,
  });
  assert.equal(project.status, 201);
  assert.equal(project.body.mode, "squad");

  const started = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions`,
    { projectId: project.body.id, objective: "Do the thing" },
  );
  assert.equal(started.status, 202);
  const mission = await waitFor(
    async () => {
      const detail = await getJson<{ mission: MissionRecord }>(
        `${url}/api/missions/${started.body.mission.id}`,
      );
      return detail.body.mission.state === "completed" ||
        detail.body.mission.state === "failed"
        ? detail.body.mission
        : null;
    },
    { label: "completed Mission" },
  );
  assert.equal(mission.state, "completed");

  // Remove the last member: the Squad is Solo again and the Project follows.
  const updated = await requestJson<{ squad: SquadDefinition }>(
    `${url}/api/squads/${squad.body.squad.id}`,
    "PUT",
    {
      name: squad.body.squad.name,
      leader: "solo-engineer",
      members: [],
      description: "Now Solo.",
    },
  );
  assert.equal(updated.status, 200);
  assert.equal(updated.body.squad.generated, undefined);
  const rebound = await getJson<ProjectBinding>(
    `${url}/api/projects/${project.body.id}`,
  );
  assert.equal(rebound.body.mode, "solo");

  const followUp = await postJson<{ failure: string | null }>(
    `${url}/api/missions/${mission.id}/turns`,
    { message: "Continue without a Squad.", harnessId: "codex" },
  );
  assert.equal(followUp.status, 200);
  assert.equal(followUp.body.failure, null);
});
