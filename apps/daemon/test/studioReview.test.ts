import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentInput, MissionDetail } from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  ExternalSkillsPathConflictError,
  HomeRepo,
  type HomeRepoOptions,
} from "../src/homeRepo.ts";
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

/** Blocks every Git index write the way a concurrent Git process would. */
async function withIndexLock<T>(repo: string, run: () => Promise<T>): Promise<T> {
  const lock = path.join(repo, ".git", "index.lock");
  await writeFile(lock, "locked by a concurrent git process\n", "utf8");
  try {
    return await run();
  } finally {
    await rm(lock, { force: true });
  }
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
    externalSkillsDirs?: string[];
    adapters?: FakeHarnessAdapter[];
    prepareRepo?: (repo: string) => Promise<void>;
  } = {},
) {
  const root = await makeTempDir("review");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root, "business");
  if (options.prepareRepo) await options.prepareRepo(businessRepo);
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    adapters: options.adapters ?? [new FakeHarnessAdapter()],
    externalSkillsDirs: options.externalSkillsDirs ?? [],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  return { root, homeRepoPath, businessRepo, daemon, url };
}

async function waitForMission(url: string, missionId: string): Promise<MissionDetail> {
  return waitFor(
    async () => {
      const detail = await getJson<MissionDetail>(`${url}/api/missions/${missionId}`);
      return detail.body.mission.state === "completed" ||
        detail.body.mission.state === "failed"
        ? detail.body
        : null;
    },
    { label: `Mission ${missionId} to settle`, timeoutMs: 20_000 },
  );
}

async function startAndSettleMission(
  url: string,
  projectId: string,
  objective: string,
): Promise<MissionDetail> {
  const started = await postJson<{ mission: { id: string } }>(
    `${url}/api/missions`,
    { projectId, objective },
  );
  assert.equal(started.status, 202);
  const detail = await waitForMission(url, started.body.mission.id);
  assert.equal(detail.mission.state, "completed");
  return detail;
}

test("S2: a document whose name contains pathspec magic is the only file a mutation touches", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "literal-pathspec");
  const bracketPath = path.join(homeRepoPath, "agents", "[bracket].md");
  const siblingPath = path.join(homeRepoPath, "agents", "f.md");
  // `[bracket]` is a Git pathspec character class matching the sibling's file
  // name, so without `--literal-pathspecs` staging this document would also
  // stage `agents/f.md`.
  await writeFile(
    bracketPath,
    `---\nid: bracket\nname: Bracket\nrole: Reviews brackets\nharness: claude\nskills: []\npermissionMode: read-only\nlocked: false\n---\n\nBracket body.\n`,
    "utf8",
  );
  await writeFile(
    siblingPath,
    `---\nid: f\nname: Sibling\nrole: A sibling document\nharness: claude\nskills: []\npermissionMode: read-only\nlocked: false\n---\n\nSibling body.\n`,
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", "agents"]);
  await gitCommit(homeRepoPath, "test: add bracket and sibling agents");

  const bracket = await homeRepo.findAgent("bracket");
  assert.ok(bracket);
  const bracketRawBefore = await readFile(bracketPath, "utf8");
  assert.equal(bracket.revision, createHash("sha256").update(bracketRawBefore).digest("hex"));

  // A user's own uncommitted edit to the sibling must never be swept in.
  await writeFile(siblingPath, `${await readFile(siblingPath, "utf8")}\nuser edit\n`, "utf8");

  const updated = await homeRepo.updateAgent("bracket", {
    ...validAgent,
    name: "Bracket Updated",
    role: "Reviews brackets, carefully",
    expectedRevision: bracket.revision,
  });
  assert.equal(updated.name, "Bracket Updated");

  assert.deepEqual(
    (await runGit(homeRepoPath, ["show", "--pretty=format:", "--name-only", "HEAD"]))
      .split("\n")
      .filter(Boolean)
      .sort(),
    ["agents/[bracket].md"],
    "the commit must contain only the exact document, not its pathspec sibling",
  );
  assert.match(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    /agents\/f\.md/,
    "the sibling's manual edit must stay uncommitted",
  );

  await homeRepo.deleteAgent("bracket");
  assert.equal(await exists(bracketPath), false);
  assert.equal(await exists(siblingPath), true, "the sibling must survive the delete");
  assert.deepEqual(
    (await runGit(homeRepoPath, ["show", "--pretty=format:", "--name-only", "HEAD"]))
      .split("\n")
      .filter(Boolean),
    ["agents/[bracket].md"],
  );
});

test("S1: a failed create/update/delete/lock restores disk and index, and a retry succeeds", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "rollback");

  // create: a failed Git step must remove the new document, not leave it behind.
  await assert.rejects(
    withIndexLock(homeRepoPath, () =>
      homeRepo.createAgent({ ...validAgent, id: "rollback-agent" }),
    ),
  );
  assert.equal(
    await exists(path.join(homeRepoPath, "agents", "rollback-agent.md")),
    false,
  );
  await cleanStatus(homeRepoPath);
  const created = await homeRepo.createAgent({
    ...validAgent,
    id: "rollback-agent",
  });
  assert.equal(created.id, "rollback-agent");
  await cleanStatus(homeRepoPath);

  // update: the original bytes must be restored byte-for-byte.
  const agentPath = path.join(homeRepoPath, "agents", "rollback-agent.md");
  const before = await readFile(agentPath, "utf8");
  await assert.rejects(
    withIndexLock(homeRepoPath, () =>
      homeRepo.updateAgent("rollback-agent", {
        ...validAgent,
        role: "Changed but not committed",
      }),
    ),
  );
  assert.equal(await readFile(agentPath, "utf8"), before);
  await cleanStatus(homeRepoPath);
  const updated = await homeRepo.updateAgent("rollback-agent", {
    ...validAgent,
    role: "Changed and committed",
  });
  assert.equal(updated.role, "Changed and committed");

  // lock: a failed commit must restore the original Habit document.
  const habitPath = path.join(
    homeRepoPath,
    "habits",
    "global",
    "project-conventions.md",
  );
  const habitBefore = await readFile(habitPath, "utf8");
  await assert.rejects(
    withIndexLock(homeRepoPath, () =>
      homeRepo.setHabitLocked("project-conventions", true),
    ),
  );
  assert.equal(await readFile(habitPath, "utf8"), habitBefore);
  await cleanStatus(homeRepoPath);
  assert.equal(
    (await homeRepo.setHabitLocked("project-conventions", true)).locked,
    true,
  );

  // delete: a failed `git rm` must restore the deleted document so a retry
  // finds it instead of reporting a false 404.
  await assert.rejects(
    withIndexLock(homeRepoPath, () => homeRepo.deleteAgent("rollback-agent")),
  );
  assert.equal(await exists(agentPath), true);
  await cleanStatus(homeRepoPath);
  await homeRepo.deleteAgent("rollback-agent");
  assert.equal(await exists(agentPath), false);
  await cleanStatus(homeRepoPath);
});

test("S4: Home Repo reads never follow a symlink out of the Home Repo, while external Skills support the standard symlinked layout", async (t) => {
  const root = await makeTempDir("symlink-reads");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const outside = path.join(root, "outside");
  await mkdir(path.join(outside, "escaped-skill"), { recursive: true });
  await writeFile(
    path.join(outside, "escaped-skill", "SKILL.md"),
    "---\nname: escaped\ndescription: Outside the Home Repo\n---\n\nStolen body.\n",
    "utf8",
  );
  const externalRoot = path.join(root, "external-skills");
  await mkdir(path.join(externalRoot, "real", "skill"), { recursive: true });
  await writeFile(
    path.join(externalRoot, "real", "skill", "SKILL.md"),
    "---\nname: linked\ndescription: Linked external skill\n---\n\nExternal body.\n",
    "utf8",
  );
  await writeFile(
    path.join(externalRoot, "real", "single.md"),
    "---\nname: single\ndescription: Linked external file\n---\n\nSingle body.\n",
    "utf8",
  );
  await symlink(
    path.join(externalRoot, "real", "skill"),
    path.join(externalRoot, "linked"),
  );
  await symlink(
    path.join(externalRoot, "real", "single.md"),
    path.join(externalRoot, "alias.md"),
  );
  // A link back to the root is the standard cycle shape; discovery must finish.
  await symlink(externalRoot, path.join(externalRoot, "loop"));

  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    externalSkillsDirs: [externalRoot],
  });
  await homeRepo.init();

  // Home Repo `skills/` must never follow a link outside it.
  await mkdir(path.join(homeRepoPath, "skills"), { recursive: true });
  await symlink(outside, path.join(homeRepoPath, "skills", "escaped"));
  await symlink(
    path.join(outside, "escaped-skill", "SKILL.md"),
    path.join(homeRepoPath, "skills", "escaped-file.md"),
  );

  const skills = await homeRepo.listSkills();
  assert.deepEqual(
    skills.map((skill) => skill.name).sort(),
    ["linked", "single"],
    "Home Repo symlinks are not followed; external symlinked skills are",
  );
  assert.ok(skills.every((skill) => skill.origin === "external-readonly"));
  assert.ok(skills.every((skill) => !skill.filePath.startsWith(homeRepoPath)));
  assert.ok(!skills.some((skill) => skill.body.includes("Stolen body")));

  // A Project note symlink may never leak a file outside the Home Repo.
  const projectId = "11111111-2222-3333-4444-555555555555";
  const projectRoot = path.join(homeRepoPath, "projects", projectId);
  await mkdir(path.join(projectRoot, "notes"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "project.md"),
    `---\nid: ${projectId}\nname: Symlink Project\npath: ${outside}\nsquad: squad-${projectId}\nleader: solo-engineer\nmode: solo\nregisteredAt: 2024-01-01T00:00:00.000Z\n---\n\n# Symlink Project\n`,
    "utf8",
  );
  await writeFile(
    path.join(projectRoot, "notes", "real.md"),
    "---\ntitle: Real Note\n---\n\nA real note.\n",
    "utf8",
  );
  await symlink(
    path.join(outside, "escaped-skill", "SKILL.md"),
    path.join(projectRoot, "notes", "secret.md"),
  );

  const projects = await homeRepo.listProjects();
  assert.equal(projects.length, 1);
  const notes = await homeRepo.listProjectNotes(projects[0]!);
  assert.deepEqual(
    notes.map((note) => note.relativePath),
    ["notes/real.md"],
    "a symlinked note file is never read",
  );

  // A symlinked notes directory is refused as a whole.
  const secondId = "99999999-8888-7777-6666-555555555555";
  const secondRoot = path.join(homeRepoPath, "projects", secondId);
  await mkdir(secondRoot, { recursive: true });
  await writeFile(
    path.join(secondRoot, "project.md"),
    `---\nid: ${secondId}\nname: Linked Notes Project\npath: ${outside}\nsquad: squad-${secondId}\nleader: solo-engineer\nmode: solo\nregisteredAt: 2024-01-01T00:00:00.000Z\n---\n\n# Linked Notes Project\n`,
    "utf8",
  );
  await symlink(outside, path.join(secondRoot, "notes"));
  assert.deepEqual(
    await homeRepo.listProjectNotes({ id: secondId }),
    [],
    "a symlinked notes directory is not a Home Repo container",
  );
});

test("S5: an external Skill root overlapping the Home Repo, store, or worktrees is rejected before any write", async (t) => {
  const root = await makeTempDir("skill-conflict");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, "state", "state.db");
  const worktreesRoot = path.join(root, "worktrees");

  const cases: {
    label: string;
    external: string;
    options?: Partial<HomeRepoOptions>;
  }[] = [
    { label: "equal", external: homeRepoPath },
    { label: "parent", external: root },
    { label: "child", external: path.join(homeRepoPath, "skills") },
    {
      label: "state store",
      external: path.dirname(stateDbPath),
      options: { stateDbPath },
    },
    {
      label: "worktrees",
      external: worktreesRoot,
      options: { worktreesRoot: path.join(worktreesRoot, "managed") },
    },
  ];

  for (const { label, external, options } of cases) {
    const homeRepo = new HomeRepo({
      path: homeRepoPath,
      externalSkillsDirs: [external],
      ...options,
    });
    await assert.rejects(
      homeRepo.init(),
      (error: unknown) => error instanceof ExternalSkillsPathConflictError,
      `${label} overlap must be rejected`,
    );
    assert.equal(
      await exists(homeRepoPath),
      false,
      `${label} overlap must be refused before a Home Repo file is written`,
    );
  }

  // A disjoint root is accepted and seeds normally.
  const okRoot = path.join(root, "external-skills");
  const ok = new HomeRepo({ path: homeRepoPath, externalSkillsDirs: [okRoot] });
  await ok.init();
  assert.equal(await exists(path.join(homeRepoPath, "kuro-home.yaml")), true);
});

test("S6: concurrent mutations from two HomeRepo instances commit without races", async (t) => {
  const root = await makeTempDir("cross-process");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const first = new HomeRepo({ path: homeRepoPath, externalSkillsDirs: [] });
  await first.init();
  const second = new HomeRepo({ path: homeRepoPath, externalSkillsDirs: [] });
  await second.init();
  const headBefore = await first.headCommit();
  const commitsBefore = Number(
    await runGit(homeRepoPath, ["rev-list", "--count", "HEAD"]),
  );

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      (index % 2 === 0 ? first : second).createAgent({
        ...validAgent,
        id: `multi-${index}`,
        name: `Multi ${index}`,
      }),
    ),
  );
  assert.deepEqual(
    results.map((agent) => agent.id).sort(),
    Array.from({ length: 8 }, (_, index) => `multi-${index}`).sort(),
  );

  const agents = await first.listAgents();
  assert.equal(
    agents.filter((agent) => agent.id.startsWith("multi-")).length,
    8,
    "no create may be lost to an interleaved index write",
  );
  await cleanStatus(homeRepoPath);
  assert.equal(
    Number(await runGit(homeRepoPath, ["rev-list", "--count", "HEAD"])) -
      commitsBefore,
    8,
    "each mutation must end in its own clean commit",
  );
  assert.ok(await first.headCommit());
  assert.notEqual(await first.headCommit(), headBefore);
});

test("S7: expectedRevision rejects a stale write, and an update preserves unknown frontmatter keys", async (t) => {
  const { homeRepoPath, businessRepo, daemon, url } = await setupDaemon(t);
  await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Revision Project",
    path: businessRepo,
  });

  const agentPath = path.join(homeRepoPath, "agents", "solo-engineer.md");
  const originalRaw = await readFile(agentPath, "utf8");
  await writeFile(
    agentPath,
    originalRaw.replace("role:", "customKey: keep-me\nrole:"),
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", "agents/solo-engineer.md"]);
  await gitCommit(homeRepoPath, "test: add custom frontmatter key");

  const listed = await getJson<{
    agents: { id: string; revision: string }[];
  }>(`${url}/api/agents`);
  const agent = listed.body.agents.find((entry) => entry.id === "solo-engineer");
  assert.ok(agent);
  assert.match(agent.revision, /^[0-9a-f]{64}$/);

  const update = {
    ...validAgent,
    name: "Solo Engineer",
    role: "Implements focused changes end-to-end",
    harness: "claude",
    instructions: "Plan, delegate, and verify.",
  };
  const first = await requestJson<{ agent: { revision: string } }>(
    `${url}/api/agents/solo-engineer`,
    "PUT",
    { ...update, expectedRevision: agent.revision },
  );
  assert.equal(first.status, 200);
  const afterFirst = await readFile(agentPath, "utf8");
  assert.match(
    afterFirst,
    /customKey: keep-me/,
    "an unrecognized frontmatter key must survive an Agent update",
  );

  const stale = await requestJson<ErrorBody>(
    `${url}/api/agents/solo-engineer`,
    "PUT",
    { ...update, role: "Stale write", expectedRevision: agent.revision },
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "document_conflict");
  assert.equal(
    await readFile(agentPath, "utf8"),
    afterFirst,
    "a stale write must not overwrite newer edits",
  );

  const staleDelete = await fetch(`${url}/api/agents/solo-engineer`, {
    method: "DELETE",
    headers: { "if-match": agent.revision },
  });
  assert.equal(staleDelete.status, 409);

  const squadPath = path.join(homeRepoPath, "squads", "starter-squad.md");
  const squadRaw = await readFile(squadPath, "utf8");
  await writeFile(
    squadPath,
    squadRaw.replace("description:", "customSquadKey: keep-me-too\ndescription:"),
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", "squads/starter-squad.md"]);
  await gitCommit(homeRepoPath, "test: add custom Squad frontmatter key");
  const squad = await daemon.homeRepo.findSquad("starter-squad");
  assert.ok(squad);
  const updatedSquad = await requestJson<{ squad: { revision: string } }>(
    `${url}/api/squads/starter-squad`,
    "PUT",
    {
      name: "Starter Squad",
      leader: "solo-engineer",
      members: ["coder", "code-reviewer", "researcher"],
      description: "Updated description.",
      expectedRevision: squad.revision,
    },
  );
  assert.equal(updatedSquad.status, 200);
  assert.match(await readFile(squadPath, "utf8"), /customSquadKey: keep-me-too/);

  // Habit lock accepts a revision too and refuses a stale one.
  const habits = await getJson<{ habits: { id: string; revision: string }[] }>(
    `${url}/api/habits`,
  );
  const habit = habits.body.habits.find(
    (entry) => entry.id === "project-conventions",
  );
  assert.ok(habit);
  const staleHabit = await requestJson<ErrorBody>(
    `${url}/api/habits/project-conventions`,
    "PATCH",
    { locked: true, expectedRevision: "0".repeat(64) },
  );
  assert.equal(staleHabit.status, 409);
  assert.equal(staleHabit.body.error.code, "document_conflict");
  const locked = await requestJson<{ habit: { locked: boolean } }>(
    `${url}/api/habits/project-conventions`,
    "PATCH",
    { locked: true, expectedRevision: habit.revision },
  );
  assert.equal(locked.status, 200);
  assert.equal(locked.body.habit.locked, true);
});

test("S8: a lock toggle is surgical and refuses a document with uncommitted edits", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "surgical-lock");
  const habitPath = path.join(homeRepoPath, "habits", "global", "custom.md");
  const raw = [
    "---",
    "id: custom",
    "title: Custom Habit",
    "# a comment Kuro must preserve",
    "scope: global",
    "priority: normal",
    "locked: false # trailing comment",
    "tags: [style]",
    "---",
    "",
    "Keep this body byte-identical:",
    "",
    "```ts",
    "    const indented = true;",
    "```",
    "",
    "Trailing spaces stay too:   ",
    "",
  ].join("\n");
  await writeFile(habitPath, raw, "utf8");
  await runGit(homeRepoPath, ["add", "--", "habits/global/custom.md"]);
  await gitCommit(homeRepoPath, "test: add commented habit");

  const locked = await homeRepo.setHabitLocked("custom", true);
  assert.equal(locked.locked, true);
  assert.equal(
    await readFile(habitPath, "utf8"),
    raw.replace("locked: false # trailing comment", "locked: true # trailing comment"),
    "only the locked scalar may change in the file",
  );

  const unlocked = await homeRepo.setHabitLocked("custom", false);
  assert.equal(unlocked.locked, false);
  assert.equal(
    await readFile(habitPath, "utf8"),
    raw,
    "the full document must round-trip byte-identically",
  );

  // A manual, uncommitted edit refuses the toggle and touches nothing.
  const dirtyRaw = `${raw}\n- a manual uncommitted edit\n`;
  await writeFile(habitPath, dirtyRaw, "utf8");
  await assert.rejects(
    homeRepo.setHabitLocked("custom", true),
    (error: unknown) =>
      error instanceof Error && error.name === "DocumentDirtyError",
  );
  assert.equal(
    await readFile(habitPath, "utf8"),
    dirtyRaw,
    "the manual edit must survive untouched",
  );
  assert.match(await runGit(homeRepoPath, ["status", "--porcelain"]), /custom\.md/);
});

test("Spec #1: attached Skills resolve through the merged Home Repo and external pool", async (t) => {
  const externalRoot = path.join(await makeTempDir("spec-skill-ext"), "skills");
  t.after(() => removeDir(path.dirname(externalRoot)));
  await mkdir(path.join(externalRoot, "research"), { recursive: true });
  await writeFile(
    path.join(externalRoot, "research", "SKILL.md"),
    "---\nname: research\ndescription: External research\n---\n\nUse primary sources only.\n",
    "utf8",
  );
  await mkdir(path.join(externalRoot, "shared"), { recursive: true });
  await writeFile(
    path.join(externalRoot, "shared", "SKILL.md"),
    "---\nname: shared\ndescription: External shared\n---\n\nEXTERNAL-SHARED-BODY.\n",
    "utf8",
  );

  const { homeRepoPath, businessRepo, daemon, url } = await setupDaemon(t, {
    externalSkillsDirs: [externalRoot],
  });
  // Home Repo Skill whose filename differs from its declared name.
  await mkdir(path.join(homeRepoPath, "skills", "renamed-file"), {
    recursive: true,
  });
  await writeFile(
    path.join(homeRepoPath, "skills", "renamed-file", "SKILL.md"),
    "---\nname: shared\ndescription: Home Repo shared\n---\n\nHOME-REPO-SHARED-BODY.\n",
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", "skills/renamed-file/SKILL.md"]);
  await gitCommit(homeRepoPath, "test: add a colliding Home Repo skill");

  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Skill Project",
    path: businessRepo,
  });

  const attach = async (skill: string): Promise<void> => {
    const agent = await daemon.homeRepo.findAgent("solo-engineer");
    assert.ok(agent);
    await daemon.homeRepo.updateAgent("solo-engineer", {
      name: agent.name,
      role: agent.role,
      harness: agent.harness,
      skills: [skill],
      permissionMode: agent.permissionMode,
      locked: agent.locked,
      args: agent.args,
      worktreePreference: agent.worktreePreference,
      instructions: agent.instructions,
    });
  };

  // (a) An external-only Skill is resolved and injected.
  await attach("research");
  const first = await startAndSettleMission(url, project.body.id, "External skill");
  const firstSnapshots = await getJson<{
    snapshots: { prompt: string; skillVersions: Record<string, string> }[];
  }>(`${url}/api/missions/${first.mission.id}/context-snapshots`);
  const firstSnapshot = firstSnapshots.body.snapshots[0];
  assert.ok(firstSnapshot);
  assert.match(firstSnapshot.prompt, /Use primary sources only\./);
  assert.match(
    firstSnapshot.skillVersions["research"] ?? "",
    /^external:[0-9a-f]{16}$/,
  );

  // (b) A declared-name collision resolves to the Home Repo copy even though
  // its file is named `renamed-file`.
  await attach("shared");
  const second = await startAndSettleMission(url, project.body.id, "Shared skill");
  const secondSnapshots = await getJson<{
    snapshots: { prompt: string; skillVersions: Record<string, string> }[];
  }>(`${url}/api/missions/${second.mission.id}/context-snapshots`);
  const secondSnapshot = secondSnapshots.body.snapshots[0];
  assert.ok(secondSnapshot);
  assert.match(secondSnapshot.prompt, /HOME-REPO-SHARED-BODY\./);
  assert.doesNotMatch(secondSnapshot.prompt, /EXTERNAL-SHARED-BODY\./);
  assert.match(
    secondSnapshot.skillVersions["shared"] ?? "",
    /^[0-9a-f]{12}:[0-9a-f]{16}$/,
    "a Home Repo Skill version is anchored to the Home Repo commit",
  );
});

test("Spec #2: a committed deletion of a starter Agent or Squad survives re-init", async (t) => {
  const { homeRepoPath, homeRepo } = await makeHome(t, "committed-delete");
  await homeRepo.deleteSquad("starter-squad");
  await homeRepo.deleteAgent("code-reviewer");
  const head = await homeRepo.headCommit();
  assert.ok(head);

  const reopened = new HomeRepo({ path: homeRepoPath, externalSkillsDirs: [] });
  await reopened.init();
  await reopened.init();

  assert.equal(
    await exists(path.join(homeRepoPath, "agents", "code-reviewer.md")),
    false,
    "a starter Agent deleted in a commit must never be recreated",
  );
  assert.equal(
    await exists(path.join(homeRepoPath, "squads", "starter-squad.md")),
    false,
    "a starter Squad deleted in a commit must never be recreated",
  );
  assert.equal(await reopened.headCommit(), head, "re-init must add no commit");
  await cleanStatus(homeRepoPath);
});

test("Spec #5: Project note lock toggles commit surgically, preserve the body, and refuse dirty or stale notes", async (t) => {
  const { homeRepoPath, businessRepo, daemon, url } = await setupDaemon(t);
  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Notes Lock Project",
    path: businessRepo,
  });
  const notesDir = path.join(homeRepoPath, "projects", project.body.id, "notes");
  await mkdir(notesDir, { recursive: true });
  const noteRaw = [
    "---",
    "title: Locked Notes",
    "# preserved comment",
    "locked: false",
    "---",
    "",
    "## Body",
    "",
    "    indented code block",
    "",
  ].join("\n");
  await writeFile(path.join(notesDir, "design.md"), noteRaw, "utf8");
  await writeFile(
    path.join(notesDir, "plain.md"),
    "# Plain note\n\nNo frontmatter here.\n",
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", "projects"]);
  await gitCommit(homeRepoPath, "test: add project notes");

  const listed = await getJson<{
    notes: { id: string; locked: boolean; revision: string }[];
  }>(`${url}/api/projects/${project.body.id}/notes`);
  assert.equal(listed.status, 200);
  const note = listed.body.notes.find((entry) => entry.id === "notes/design.md");
  assert.ok(note);
  assert.equal(note.locked, false);

  const locked = await requestJson<{
    note: { locked: boolean; revision: string };
  }>(
    `${url}/api/projects/${project.body.id}/notes/notes/design.md`,
    "PATCH",
    { locked: true, expectedRevision: note.revision },
  );
  assert.equal(locked.status, 200);
  assert.equal(locked.body.note.locked, true);
  assert.equal(
    await readFile(path.join(notesDir, "design.md"), "utf8"),
    noteRaw.replace("locked: false", "locked: true"),
    "the note body and YAML comments must stay byte-identical",
  );
  assert.deepEqual(
    (await runGit(homeRepoPath, ["show", "--pretty=format:", "--name-only", "HEAD"]))
      .split("\n")
      .filter(Boolean),
    [`projects/${project.body.id}/notes/design.md`],
    "the lock lands in its own atomic commit",
  );

  const stale = await requestJson<ErrorBody>(
    `${url}/api/projects/${project.body.id}/notes/notes/design.md`,
    "PATCH",
    { locked: false, expectedRevision: note.revision },
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "document_conflict");

  // A note without frontmatter gets a clean locked block prepended.
  const plainList = await getJson<{ notes: { id: string; revision: string }[] }>(
    `${url}/api/projects/${project.body.id}/notes`,
  );
  const plain = plainList.body.notes.find((entry) => entry.id === "notes/plain.md");
  assert.ok(plain);
  const plainLocked = await requestJson<{ note: { locked: boolean } }>(
    `${url}/api/projects/${project.body.id}/notes/notes/plain.md`,
    "PATCH",
    { locked: true, expectedRevision: plain.revision },
  );
  assert.equal(plainLocked.status, 200);
  assert.equal(
    await readFile(path.join(notesDir, "plain.md"), "utf8"),
    "---\nlocked: true\n---\n\n# Plain note\n\nNo frontmatter here.\n",
  );

  // An uncommitted manual edit refuses the toggle and leaves disk untouched.
  const dirty = `${noteRaw.replace("locked: true", "locked: true")}\nmanual edit\n`;
  await writeFile(path.join(notesDir, "design.md"), dirty, "utf8");
  const current = await getJson<{ notes: { id: string; revision: string }[] }>(
    `${url}/api/projects/${project.body.id}/notes`,
  );
  const dirtyNote = current.body.notes.find((entry) => entry.id === "notes/design.md");
  assert.ok(dirtyNote);
  const refused = await requestJson<ErrorBody>(
    `${url}/api/projects/${project.body.id}/notes/notes/design.md`,
    "PATCH",
    { locked: false, expectedRevision: dirtyNote.revision },
  );
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "document_dirty");
  assert.equal(await readFile(path.join(notesDir, "design.md"), "utf8"), dirty);
});

test("Spec #6: Project discovery reads only projects/<id>/project.md, never a nested note with that name", async (t) => {
  const { root, homeRepoPath, businessRepo, daemon, url } = await setupDaemon(t);
  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Nested Project Note",
    path: businessRepo,
  });
  const notesDir = path.join(homeRepoPath, "projects", project.body.id, "notes");
  await mkdir(notesDir, { recursive: true });
  await writeFile(
    path.join(notesDir, "project.md"),
    "---\ntitle: A note named project\n---\n\nThis is a note, not a binding.\n",
    "utf8",
  );

  const projects = await daemon.homeRepo.listProjects();
  assert.equal(projects.length, 1);
  const snapshot = await daemon.homeRepo.snapshot();
  assert.equal(snapshot.projects.length, 1);
  assert.ok(
    snapshot.projects[0]!.notes.some((note) => note.id === "notes/project.md"),
    "the nested document surfaces as a Project note",
  );

  // A restart sees the same single Project and the same note.
  const restarted = await createDaemon({
    homeRepoPath,
    // A separate runtime store: the running Daemon holds the exclusive SQLite
    // lock on its own state file.
    stateDbPath: path.join(root, ".kuro", "restart.db"),
    port: 0,
    adapters: [new FakeHarnessAdapter()],
    externalSkillsDirs: [],
  });
  t.after(() => restarted.stop());
  const restartedSnapshot = await restarted.homeRepo.snapshot();
  assert.equal(restartedSnapshot.projects.length, 1);
  assert.ok(
    restartedSnapshot.projects[0]!.notes.some((note) => note.id === "notes/project.md"),
  );
});

test("Spec #7: a Project can be rebound off a Squad, and a bound Squad update rewrites project.md atomically", async (t) => {
  const { root, homeRepoPath, businessRepo, daemon, url } = await setupDaemon(t);
  const project = await postJson<{ id: string; mode: string; leader: string }>(
    `${url}/api/projects`,
    { name: "Rebind Project", path: businessRepo, squadId: "starter-squad" },
  );
  assert.equal(project.status, 201);
  assert.equal(project.body.mode, "squad");

  const rebound = await requestJson<{
    mode: string;
    leader: string;
    squad: string;
  }>(`${url}/api/projects/${project.body.id}`, "PATCH", {
    agentId: "solo-engineer",
  });
  assert.equal(rebound.status, 200);
  assert.equal(rebound.body.mode, "solo");
  assert.equal(rebound.body.leader, "solo-engineer");
  assert.equal(rebound.body.squad, `squad-${project.body.id}`);
  assert.deepEqual(
    (await runGit(homeRepoPath, ["show", "--pretty=format:", "--name-only", "HEAD"]))
      .split("\n")
      .filter(Boolean)
      .sort(),
    [
      `projects/${project.body.id}/project.md`,
      `squads/squad-${project.body.id}.md`,
    ],
    "the binding and its generated Solo Squad land in one commit",
  );

  // The previously bound reusable Squad is now deletable.
  const removed = await fetch(`${url}/api/squads/starter-squad`, {
    method: "DELETE",
  });
  assert.equal(removed.status, 200);

  // A bound Squad's Leader and mode update its Project bindings atomically.
  const squad = await postJson<{ squad: { id: string } }>(`${url}/api/squads`, {
    name: "Bound Squad",
    leader: "solo-engineer",
    members: ["coder"],
    description: "A Squad bound to a Project.",
  });
  assert.equal(squad.status, 201);
  const bound = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Bound Project",
    path: await makeGitRepository(root, "second-business"),
    squadId: squad.body.squad.id,
  });
  assert.equal(bound.status, 201);

  const updated = await requestJson<{ squad: { leader: string; members: string[] } }>(
    `${url}/api/squads/${squad.body.squad.id}`,
    "PUT",
    {
      name: "Bound Squad",
      leader: "researcher",
      members: ["coder"],
      description: "A Squad bound to a Project.",
    },
  );
  assert.equal(updated.status, 200);
  const bindingPath = path.join(
    homeRepoPath,
    "projects",
    bound.body.id,
    "project.md",
  );
  const binding = await readFile(bindingPath, "utf8");
  assert.match(binding, /leader: researcher/);
  assert.match(binding, /mode: squad/);
  assert.deepEqual(
    (await runGit(homeRepoPath, ["show", "--pretty=format:", "--name-only", "HEAD"]))
      .split("\n")
      .filter(Boolean)
      .sort(),
    [`projects/${bound.body.id}/project.md`, `squads/${squad.body.squad.id}.md`],
    "the Squad and its bound Project update in one commit",
  );

  const solo = await requestJson<{ squad: { members: string[] } }>(
    `${url}/api/squads/${squad.body.squad.id}`,
    "PUT",
    {
      name: "Bound Squad",
      leader: "researcher",
      members: [],
      description: "Now Solo.",
    },
  );
  assert.equal(solo.status, 200);
  assert.match(await readFile(bindingPath, "utf8"), /mode: solo/);

  const inUse = await requestJson<ErrorBody>(
    `${url}/api/squads/${squad.body.squad.id}`,
    "DELETE",
  );
  assert.equal(inUse.status, 409);
  assert.equal(inUse.body.error.code, "squad_in_use");
  assert.match(inUse.body.error.message, /rebind that Project/);

  const reboundAgain = await requestJson<{ mode: string }>(
    `${url}/api/projects/${bound.body.id}`,
    "PATCH",
    { agentId: "solo-engineer" },
  );
  assert.equal(reboundAgain.status, 200);
  assert.equal(reboundAgain.body.mode, "solo");
  const deleted = await fetch(`${url}/api/squads/${squad.body.squad.id}`, {
    method: "DELETE",
  });
  assert.equal(deleted.status, 200);
  assert.ok(await daemon.homeRepo.findAgent("solo-engineer"));
});
