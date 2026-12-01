import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import type { HomeRepo } from "../src/homeRepo.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  runGit,
} from "./helpers.ts";

interface AgentBody {
  id: string;
  name: string;
  role: string;
  harness: string;
  skills: string[];
  permissionMode: string;
  locked: boolean;
  model?: string;
  args: string[];
  worktreePreference: string;
  instructions: string;
  rawMarkdown?: string;
}

interface SquadBody {
  id: string;
  name: string;
  leader: string;
  members: string[];
  description: string;
  body: string;
  rawMarkdown?: string;
}

interface HabitBody {
  id: string;
  title: string;
  locked: boolean;
  body: string;
  rawMarkdown?: string;
}

interface SnapshotBody {
  homeRepoPath: string;
  headCommit: string | null;
  externalSkillsDirs: string[];
  externalSkillCount: number;
  habits: HabitBody[];
  skills: {
    id: string;
    name: string;
    description: string;
    origin: string;
    filePath: string;
    relativePath: string;
    sourceRoot: string;
    body: string;
    rawMarkdown: string;
    overridesExternal: boolean;
    overriddenExternalPaths: string[];
  }[];
  agents: AgentBody[];
  squads: SquadBody[];
  projects: {
    id: string;
    notes: { id: string; title: string; rawMarkdown: string }[];
  }[];
}

interface ErrorBody {
  error: { code: string; message: string; issues?: { path: string }[] };
}

async function requestJson<T>(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text ? JSON.parse(text) : null) as T,
  };
}

async function setup(
  t: TestContext,
  options: { externalSkillsDirs?: string[] } = {},
) {
  const root = await makeTempDir("studio");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root);
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
    externalSkillsDirs: options.externalSkillsDirs ?? [
      path.join(root, "external-skills"),
    ],
  });
  t.after(() => daemon.stop());
  const address = await daemon.start();
  return { root, businessRepo, homeRepoPath, daemon, url: address.url };
}

async function commitCount(
  daemon: { homeRepo: HomeRepo },
  before: string | null,
): Promise<number> {
  const range = before ? `${before}..HEAD` : "HEAD";
  return Number.parseInt(
    await runGit(daemon.homeRepo.path, ["rev-list", "--count", range]),
    10,
  );
}

/** Files touched by a single commit, so a Kuro commit cannot sweep user edits. */
async function commitPaths(repo: string, head: string): Promise<string[]> {
  return (await runGit(repo, ["show", "--pretty=format:", "--name-only", head]))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

const validAgent = {
  name: "Review Agent",
  role: "Reviews diffs for correctness",
  harness: "claude",
  skills: ["review"],
  permissionMode: "read-only",
  locked: false,
  model: "claude-sonnet",
  args: ["--effort", "high"],
  worktreePreference: "never",
  instructions: "Review only. Report findings with file paths.",
};

const validSquad = {
  name: "Review Squad",
  leader: "review-agent",
  members: ["coder"],
  description: "A review-focused Squad.",
};

test("Agent CRUD and duplicate persist one clean Home Repo document per mutation", async (t) => {
  const { daemon, homeRepoPath, url } = await setup(t);
  const headBefore = await daemon.homeRepo.headCommit();

  const created = await postJson<{ agent: AgentBody }>(
    `${url}/api/agents`,
    validAgent,
  );
  assert.equal(created.status, 201);
  assert.equal(created.body.agent.id, "review-agent");
  assert.equal(created.body.agent.name, "Review Agent");
  assert.equal(created.body.agent.model, "claude-sonnet");
  assert.deepEqual(created.body.agent.args, ["--effort", "high"]);
  assert.equal(created.body.agent.worktreePreference, "never");
  assert.match(created.body.agent.rawMarkdown ?? "", /worktreePreference: never/);
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");

  const createdHead = await daemon.homeRepo.headCommit();
  assert.equal(await commitCount(daemon, headBefore), 1);
  assert.deepEqual(
    await commitPaths(homeRepoPath, createdHead!),
    ["agents/review-agent.md"],
  );

  const fetched = await getJson<{ agent: AgentBody }>(
    `${url}/api/agents/review-agent`,
  );
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.agent.skills[0], "review");

  const updated = await requestJson<{ agent: AgentBody }>(
    `${url}/api/agents/review-agent`,
    "PUT",
    { ...validAgent, role: "Reviews diffs and regressions", args: [] },
  );
  assert.equal(updated.status, 200);
  assert.equal(updated.body.agent.role, "Reviews diffs and regressions");
  assert.deepEqual(updated.body.agent.args, []);
  assert.equal(await commitCount(daemon, createdHead), 1);
  const onDisk = await readFile(
    path.join(homeRepoPath, "agents", "review-agent.md"),
    "utf8",
  );
  assert.match(onDisk, /role: Reviews diffs and regressions/);
  assert.doesNotMatch(onDisk, /args:/);

  const duplicated = await requestJson<{ agent: AgentBody }>(
    `${url}/api/agents/review-agent/duplicate`,
    "POST",
  );
  assert.equal(duplicated.status, 201);
  assert.equal(duplicated.body.agent.id, "review-agent-copy");
  assert.equal(duplicated.body.agent.name, "Review Agent Copy");
  assert.equal(duplicated.body.agent.role, "Reviews diffs and regressions");

  const named = await requestJson<{ agent: AgentBody }>(
    `${url}/api/agents/review-agent/duplicate`,
    "POST",
    { id: "second-reviewer", name: "Second Reviewer" },
  );
  assert.equal(named.status, 201);
  assert.equal(named.body.agent.id, "second-reviewer");

  const conflict = await postJson<ErrorBody>(`${url}/api/agents`, validAgent);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "agent_exists");

  const invalid = await postJson<ErrorBody>(`${url}/api/agents`, {
    name: "Broken",
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, "validation_error");
  assert.ok(invalid.body.error.issues?.some((issue) => issue.path === "role"));
  assert.ok(
    invalid.body.error.issues?.some((issue) => issue.path === "instructions"),
  );

  // A locked Agent is still user-owned: only referential integrity blocks a delete.
  const locked = await postJson<{ agent: AgentBody }>(`${url}/api/agents`, {
    ...validAgent,
    id: "locked-only",
    name: "Locked Only",
    locked: true,
  });
  assert.equal(locked.status, 201);
  assert.equal(locked.body.agent.locked, true);
  const lockedRemoved = await requestJson<{ removed: true }>(
    `${url}/api/agents/locked-only`,
    "DELETE",
  );
  assert.equal(lockedRemoved.status, 200);

  const missing = await getJson<ErrorBody>(`${url}/api/agents/ghost`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "agent_not_found");

  const removed = await requestJson<{ removed: true }>(
    `${url}/api/agents/review-agent-copy`,
    "DELETE",
  );
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { removed: true });
  const deleted = await getJson<ErrorBody>(`${url}/api/agents/review-agent-copy`);
  assert.equal(deleted.status, 404);
  assert.equal(
    await readFile(
      path.join(homeRepoPath, "agents", "review-agent.md"),
      "utf8",
    ).then((content) => content.length > 0),
    true,
  );
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");
});

test("Squad CRUD validates Leader and member references and refuses dangling deletes", async (t) => {
  const { daemon, businessRepo, homeRepoPath, url } = await setup(t);
  await postJson(`${url}/api/agents`, validAgent);

  const created = await postJson<{ squad: SquadBody }>(
    `${url}/api/squads`,
    { ...validSquad, members: ["coder", "coder"] },
  );
  assert.equal(created.status, 201);
  assert.equal(created.body.squad.id, "review-squad");
  assert.deepEqual(created.body.squad.members, ["coder"]);
  assert.match(created.body.squad.rawMarkdown ?? "", /leader: review-agent/);
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");

  const leaderAsMember = await postJson<ErrorBody>(`${url}/api/squads`, {
    ...validSquad,
    id: "invalid-squad",
    members: ["review-agent", "coder"],
  });
  assert.equal(leaderAsMember.status, 400);
  assert.equal(leaderAsMember.body.error.code, "validation_error");

  const unknownMember = await postJson<ErrorBody>(`${url}/api/squads`, {
    ...validSquad,
    id: "unknown-member-squad",
    members: ["ghost"],
  });
  assert.equal(unknownMember.status, 400);
  assert.equal(unknownMember.body.error.code, "unknown_agent");

  const updated = await requestJson<{ squad: SquadBody }>(
    `${url}/api/squads/review-squad`,
    "PUT",
    {
      name: "Reviewers",
      leader: "review-agent",
      members: ["coder", "code-reviewer"],
      description: "Updated review Squad.",
    },
  );
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.squad.members, ["coder", "code-reviewer"]);

  const missing = await getJson<ErrorBody>(`${url}/api/squads/ghost`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "squad_not_found");

  const project = await postJson<{ id: string; squad: string }>(
    `${url}/api/projects`,
    { name: "Squad Project", path: businessRepo, squadId: "review-squad" },
  );
  assert.equal(project.status, 201);
  assert.equal(project.body.squad, "review-squad");

  const squadInUse = await requestJson<ErrorBody>(
    `${url}/api/squads/review-squad`,
    "DELETE",
  );
  assert.equal(squadInUse.status, 409);
  assert.equal(squadInUse.body.error.code, "squad_in_use");

  const agentInUse = await requestJson<ErrorBody>(
    `${url}/api/agents/review-agent`,
    "DELETE",
  );
  assert.equal(agentInUse.status, 409);
  assert.equal(agentInUse.body.error.code, "agent_in_use");
  assert.match(agentInUse.body.error.message, /Squad review-squad/);

  // The stale-facing targets still exist and the repository stayed clean.
  assert.ok(await daemon.homeRepo.findAgent("review-agent"));
  assert.ok(await daemon.homeRepo.findSquad("review-squad"));
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");
});

test("Habit lock toggles commit only the Habit and leave unrelated user edits untouched", async (t) => {
  const { daemon, homeRepoPath, url } = await setup(t);
  const habitPath = path.join(
    homeRepoPath,
    "habits",
    "global",
    "project-conventions.md",
  );
  const before = await readFile(habitPath, "utf8");
  assert.match(before, /locked: false/);

  // A user edit that was never committed must stay dirty and out of Kuro's commit.
  const userFile = path.join(homeRepoPath, "habits", "global", "user-notes.md");
  await writeFile(
    userFile,
    "---\nid: user-notes\ntitle: User Notes\nscope: global\npriority: normal\nlocked: false\ntags: []\n---\n\nA user's own uncommitted note.\n",
    "utf8",
  );
  const headBefore = await daemon.homeRepo.headCommit();

  const locked = await requestJson<{ habit: HabitBody }>(
    `${url}/api/habits/project-conventions`,
    "PATCH",
    { locked: true },
  );
  assert.equal(locked.status, 200);
  assert.equal(locked.body.habit.locked, true);
  assert.match(await readFile(habitPath, "utf8"), /locked: true/);
  assert.equal(await commitCount(daemon, headBefore), 1);
  const head = await daemon.homeRepo.headCommit();
  assert.deepEqual(await commitPaths(homeRepoPath, head!), [
    "habits/global/project-conventions.md",
  ]);
  assert.notEqual(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "the user's own uncommitted file must stay uncommitted",
  );

  const snapshot = await getJson<SnapshotBody>(`${url}/api/home-repo`);
  assert.equal(snapshot.status, 200);
  const habit = snapshot.body.habits.find(
    (candidate) => candidate.id === "project-conventions",
  );
  assert.equal(habit?.locked, true);
  assert.match(habit?.rawMarkdown ?? "", /locked: true/);

  const unlocked = await requestJson<{ habit: HabitBody }>(
    `${url}/api/habits/project-conventions`,
    "PATCH",
    { locked: false },
  );
  assert.equal(unlocked.status, 200);
  assert.equal(unlocked.body.habit.locked, false);
  assert.match(await readFile(habitPath, "utf8"), /locked: false/);

  const missing = await requestJson<ErrorBody>(
    `${url}/api/habits/ghost`,
    "PATCH",
    { locked: true },
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "habit_not_found");

  // Idempotent toggles must not invent empty commits.
  const headAfterUnlock = await daemon.homeRepo.headCommit();
  await requestJson(`${url}/api/habits/project-conventions`, "PATCH", {
    locked: false,
  });
  assert.equal(await daemon.homeRepo.headCommit(), headAfterUnlock);
});

test("concurrent Agent creates are serialized into one commit per mutation", async (t) => {
  const { daemon, homeRepoPath, url } = await setup(t);
  const headBefore = await daemon.homeRepo.headCommit();

  const results = await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      requestJson<{ agent: AgentBody }>(`${url}/api/agents`, "POST", {
        ...validAgent,
        id: `parallel-${index}`,
        name: `Parallel Agent ${index}`,
      }),
    ),
  );
  assert.deepEqual(
    results.map((result) => result.status),
    [201, 201, 201, 201, 201, 201],
  );
  assert.equal(await commitCount(daemon, headBefore), 6);
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");

  const agents = await getJson<{ agents: AgentBody[] }>(`${url}/api/agents`);
  assert.equal(
    agents.body.agents.filter((agent) => agent.id.startsWith("parallel-")).length,
    6,
  );

  for (const result of results) {
    const head = await runGit(homeRepoPath, [
      "log",
      "-1",
      "--format=%H",
      "--",
      `agents/${result.body.agent.id}.md`,
    ]);
    assert.deepEqual(await commitPaths(homeRepoPath, head), [
      `agents/${result.body.agent.id}.md`,
    ]);
  }
});

test("a symlinked agents directory cannot redirect a Home Repo Agent write", async (t) => {
  const { daemon, homeRepoPath, url } = await setup(t);
  const outside = path.join(path.dirname(homeRepoPath), "outside-agents");
  await mkdir(outside, { recursive: true });
  await rm(path.join(homeRepoPath, "agents"), { recursive: true, force: true });
  await symlink(outside, path.join(homeRepoPath, "agents"), "dir");

  const created = await postJson<ErrorBody>(`${url}/api/agents`, {
    ...validAgent,
    id: "escaped-agent",
  });
  assert.equal(created.status, 400);
  assert.equal(created.body.error.code, "home_repo_unsafe_write");
  assert.deepEqual(await readdir(outside), []);
});

test("external Skills are discovered read-only with Home Repo override precedence", async (t) => {
  const externalA = path.join(await makeTempDir("skills-a"), "skills");
  const externalB = path.join(await makeTempDir("skills-b"), "skills");
  t.after(() => removeDir(path.dirname(externalA)));
  t.after(() => removeDir(path.dirname(externalB)));
  const linkedTarget = path.join(path.dirname(externalA), "linked-target");
  await mkdir(externalA, { recursive: true });
  await mkdir(externalB, { recursive: true });
  await mkdir(linkedTarget, { recursive: true });

  await mkdir(path.join(externalA, "review"), { recursive: true });
  await writeFile(
    path.join(externalA, "review", "SKILL.md"),
    "---\nname: review\ndescription: External review skill\n---\n\nReview external body.\n",
    "utf8",
  );
  await writeFile(
    path.join(externalA, "deploy.md"),
    "---\nname: deploy\ndescription: Deploy safely\n---\n\nDeploy body.\n",
    "utf8",
  );
  await writeFile(
    path.join(linkedTarget, "SKILL.md"),
    "---\nname: linked\ndescription: Linked skill\n---\n\nLinked body.\n",
    "utf8",
  );
  await symlink(linkedTarget, path.join(externalA, "linked"), "dir");

  // The same name in a second external root is also shadowed by the Home Repo.
  await mkdir(path.join(externalB, "review"), { recursive: true });
  await writeFile(
    path.join(externalB, "review", "SKILL.md"),
    "---\nname: review\ndescription: Second external review\n---\n\nSecond body.\n",
    "utf8",
  );

  const { daemon, homeRepoPath, url } = await setup(t, {
    externalSkillsDirs: [externalA, externalB],
  });
  await mkdir(path.join(homeRepoPath, "skills", "review"), { recursive: true });
  await writeFile(
    path.join(homeRepoPath, "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: Home Repo review override\n---\n\nHome review body.\n",
    "utf8",
  );
  await writeFile(
    path.join(homeRepoPath, "skills", "local.md"),
    "---\nname: local\ndescription: Home Repo local skill\n---\n\nLocal body.\n",
    "utf8",
  );

  const fingerprintExternal = async (root: string): Promise<string> => {
    const entries: string[] = [];
    for (const file of (await readdir(root, { recursive: true })).sort()) {
      const absolute = path.join(root, file);
      const info = await import("node:fs/promises").then((fs) => fs.stat(absolute));
      if (!info.isFile()) continue;
      entries.push(
        `${file}:${createHash("sha256").update(await readFile(absolute)).digest("hex")}`,
      );
    }
    return entries.join("\n");
  };
  const beforeA = await fingerprintExternal(externalA);
  const beforeB = await fingerprintExternal(externalB);

  const snapshot = await getJson<SnapshotBody>(`${url}/api/home-repo`);
  assert.equal(snapshot.status, 200);
  assert.deepEqual(snapshot.body.externalSkillsDirs, [externalA, externalB]);
  assert.equal(snapshot.body.externalSkillCount, 4);

  const review = snapshot.body.skills.find((skill) => skill.name === "review");
  assert.ok(review);
  assert.equal(review.origin, "home-repo");
  assert.equal(review.description, "Home Repo review override");
  assert.equal(review.overridesExternal, true);
  assert.deepEqual(review.overriddenExternalPaths, [
    path.join(externalA, "review", "SKILL.md"),
    path.join(externalB, "review", "SKILL.md"),
  ]);

  const deploy = snapshot.body.skills.find((skill) => skill.name === "deploy");
  assert.equal(deploy?.origin, "external-readonly");
  assert.equal(deploy?.overridesExternal, false);
  assert.match(deploy?.rawMarkdown ?? "", /Deploy body/);

  const linked = snapshot.body.skills.find((skill) => skill.name === "linked");
  assert.equal(linked?.origin, "external-readonly");
  assert.equal(linked?.relativePath, "linked/SKILL.md");

  const local = snapshot.body.skills.find((skill) => skill.name === "local");
  assert.equal(local?.origin, "home-repo");
  assert.equal(local?.relativePath, "local.md");

  const skillList = await getJson<{
    skills: { name: string }[];
    externalSkillsDirs: string[];
    externalSkillCount: number;
  }>(`${url}/api/skills`);
  assert.equal(skillList.status, 200);
  assert.equal(skillList.body.externalSkillCount, 4);
  assert.deepEqual(skillList.body.externalSkillsDirs, [externalA, externalB]);

  // Mutations never touch external skill roots.
  await postJson(`${url}/api/agents`, validAgent);
  assert.equal(await fingerprintExternal(externalA), beforeA);
  assert.equal(await fingerprintExternal(externalB), beforeB);
});

test("Project notes are exposed in the Home Repo snapshot and never written to the business repository", async (t) => {
  const { businessRepo, homeRepoPath, url } = await setup(t);
  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Notes Project",
    path: businessRepo,
  });
  assert.equal(project.status, 201);

  const notesDir = path.join(homeRepoPath, "projects", project.body.id, "notes");
  await mkdir(notesDir, { recursive: true });
  await writeFile(
    path.join(notesDir, "decisions.md"),
    "---\ntitle: Decisions\n---\n\n# Decisions\n\nUse the existing router.\n",
    "utf8",
  );

  const snapshot = await getJson<SnapshotBody>(`${url}/api/home-repo`);
  assert.equal(snapshot.status, 200);
  const notes = snapshot.body.projects[0]?.notes ?? [];
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.title, "Decisions");
  assert.match(notes[0]?.rawMarkdown ?? "", /existing router/);

  const fetched = await getJson<{
    notes: { id: string; rawMarkdown: string }[];
  }>(`${url}/api/projects/${project.body.id}/notes`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.notes[0]?.id, "notes/decisions.md");

  assert.equal(await runGit(businessRepo, ["status", "--porcelain"]), "");
});

test("the API answers loopback CORS preflights but rejects foreign Origins", async (t) => {
  const { url } = await setup(t);

  const preflight = await fetch(`${url}/api/agents`, {
    method: "OPTIONS",
    headers: {
      origin: "http://127.0.0.1:1420",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get("access-control-allow-origin"),
    "http://127.0.0.1:1420",
  );
  assert.match(
    preflight.headers.get("access-control-allow-methods") ?? "",
    /POST/,
  );

  const foreignRead = await fetch(`${url}/api/agents`, {
    headers: { origin: "https://evil.example" },
  });
  assert.equal(foreignRead.status, 403);
  const body = (await foreignRead.json()) as ErrorBody;
  assert.equal(body.error.code, "forbidden_origin");

  const loopback = await fetch(`${url}/api/agents`, {
    headers: { origin: "http://localhost:1420" },
  });
  assert.equal(loopback.status, 200);
  assert.equal(
    loopback.headers.get("access-control-allow-origin"),
    "http://localhost:1420",
  );
});
