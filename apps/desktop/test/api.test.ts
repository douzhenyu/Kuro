import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createDaemon } from "../../daemon/src/daemon.ts";
import { FakeHarnessAdapter } from "../../daemon/src/harness/fakeAdapter.ts";
import {
  freePort,
  gitCommit,
  makeGitRepository,
  makeTempDir,
  removeDir,
  runGit,
} from "../../daemon/test/helpers.ts";
import { KuroApiError, createKuroApiClient } from "../src/lib/api.ts";

const agentInput = {
  name: "UI Reviewer",
  role: "Reviews UI changes",
  harness: "claude",
  skills: ["review"],
  permissionMode: "read-only",
  locked: false,
  model: "claude-sonnet",
  args: ["--effort", "high"],
  worktreePreference: "never",
  instructions: "Review the diff and report concrete findings.",
};

async function setup(t: TestContext, externalSkillsDir: string) {
  const root = await makeTempDir("desktop-api");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: await freePort(),
    adapters: [new FakeHarnessAdapter()],
    externalSkillsDirs: [externalSkillsDir],
  });
  t.after(() => daemon.stop());
  const address = await daemon.start();
  return {
    root,
    homeRepoPath,
    daemon,
    url: address.url,
    api: createKuroApiClient({ baseUrl: address.url }),
  };
}

test("the Desktop API client reads live Home Repo assets from a running Daemon", async (t) => {
  const externalRoot = path.join(await makeTempDir("desktop-skills"), "skills");
  t.after(() => removeDir(path.dirname(externalRoot)));
  await mkdir(path.join(externalRoot, "review"), { recursive: true });
  await writeFile(
    path.join(externalRoot, "review", "SKILL.md"),
    "---\nname: review\ndescription: External review\n---\n\nExternal body.\n",
    "utf8",
  );

  const { api } = await setup(t, externalRoot);
  const snapshot = await api.getHomeRepo();
  assert.equal(snapshot.habits.length, 3);
  assert.equal(snapshot.agents.length, 4);
  assert.equal(snapshot.squads.length, 1);
  assert.deepEqual(snapshot.externalSkillsDirs, [externalRoot]);
  assert.equal(snapshot.externalSkillCount, 1);
  assert.equal(snapshot.skills[0]?.origin, "external-readonly");

  const harnesses = await api.listHarnesses();
  assert.deepEqual(
    harnesses.map((harness) => harness.id),
    ["claude", "codex", "opencode", "pi"],
  );
  assert.equal(harnesses.find((harness) => harness.id === "claude")?.installed, true);
});

test("the Desktop API client drives Agent, Squad, and Habit mutations end to end", async (t) => {
  const externalRoot = path.join(await makeTempDir("desktop-mutations"), "skills");
  t.after(() => removeDir(path.dirname(externalRoot)));
  const { api, homeRepoPath } = await setup(t, externalRoot);

  const agent = await api.createAgent(agentInput);
  assert.equal(agent.id, "ui-reviewer");
  assert.equal(agent.worktreePreference, "never");

  const duplicate = await api.duplicateAgent(agent.id, { name: "UI Reviewer 2" });
  assert.equal(duplicate.id, "ui-reviewer-copy");
  assert.equal(duplicate.name, "UI Reviewer 2");

  const updated = await api.updateAgent(agent.id, {
    ...agentInput,
    role: "Reviews UI regressions",
    args: [],
  });
  assert.equal(updated.role, "Reviews UI regressions");
  assert.deepEqual(updated.args, []);
  assert.deepEqual(
    (await api.listAgents())
      .map((entry) => entry.id)
      .filter((id) => id.startsWith("ui-reviewer"))
      .sort(),
    ["ui-reviewer", "ui-reviewer-copy"],
  );

  const squad = await api.createSquad({
    name: "UI Squad",
    leader: "ui-reviewer",
    members: [duplicate.id, "coder"],
    description: "UI review Squad.",
  });
  assert.equal(squad.id, "ui-squad");
  assert.deepEqual(squad.members, ["ui-reviewer-copy", "coder"]);

  await assert.rejects(api.deleteAgent("ui-reviewer"), (error: unknown) => {
    assert.ok(error instanceof KuroApiError);
    assert.equal(error.status, 409);
    assert.equal(error.code, "agent_in_use");
    assert.match(error.message, /Squad ui-squad/);
    return true;
  });

  const locked = await api.setHabitLocked("project-conventions", true);
  assert.equal(locked.locked, true);
  const unlocked = await api.setHabitLocked("project-conventions", false);
  assert.equal(unlocked.locked, false);

  await assert.rejects(api.updateAgent("ghost", agentInput), (error: unknown) => {
    assert.ok(error instanceof KuroApiError);
    assert.equal(error.status, 404);
    assert.equal(error.code, "agent_not_found");
    return true;
  });

  await assert.rejects(api.createAgent(agentInput), (error: unknown) => {
    assert.ok(error instanceof KuroApiError);
    assert.equal(error.status, 409);
    assert.equal(error.code, "agent_exists");
    return true;
  });

  await assert.rejects(
    api.createAgent({ ...agentInput, harness: "not-a-harness" as never }),
    (error: unknown) => {
      assert.ok(error instanceof KuroApiError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "validation_error");
      assert.ok(error.issues.some((issue) => issue.path === "harness"));
      return true;
    },
  );

  await api.deleteSquad(squad.id);
  await api.deleteAgent(duplicate.id);
  assert.equal(
    (await api.listSquads()).some((entry) => entry.id === squad.id),
    false,
  );
  assert.equal(
    (await api.listAgents()).some((entry) => entry.id === duplicate.id),
    false,
  );

  // Every mutation ended in its own clean Home Repo commit.
  const status = await import("node:child_process").then(({ execFile }) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        "git",
        ["status", "--porcelain"],
        { cwd: homeRepoPath },
        (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
      );
    }),
  );
  assert.equal(status, "");
});

test("the Desktop API client surfaces live Project notes from the Home Repo", async (t) => {
  const externalRoot = path.join(await makeTempDir("desktop-notes"), "skills");
  t.after(() => removeDir(path.dirname(externalRoot)));
  const { api, homeRepoPath, root } = await setup(t, externalRoot);
  const businessRepo = await makeGitRepository(root, "notes-business");

  const response = await fetch(`${api.baseUrl}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Notes Project", path: businessRepo }),
  });
  assert.equal(response.status, 201);
  const project = (await response.json()) as { id: string };

  const notesDir = path.join(homeRepoPath, "projects", project.id, "notes");
  await mkdir(notesDir, { recursive: true });
  await writeFile(
    path.join(notesDir, "design.md"),
    "---\ntitle: Design Notes\n---\n\n# Design Notes\n\nShip the smallest slice.\n",
    "utf8",
  );

  const notes = await api.getProjectNotes(project.id);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.title, "Design Notes");
  assert.match(notes[0]?.rawMarkdown ?? "", /smallest slice/);

  const snapshot = await api.getHomeRepo();
  assert.equal(snapshot.projects[0]?.notes[0]?.id, "notes/design.md");
});

test("Spec #5: the Desktop API client locks `.md`, `..md`, and `notes/arch.md` notes segment-by-segment", async (t) => {
  const externalRoot = path.join(await makeTempDir("desktop-note-ids"), "skills");
  t.after(() => removeDir(path.dirname(externalRoot)));
  const { api, homeRepoPath, root } = await setup(t, externalRoot);
  const businessRepo = await makeGitRepository(root, "note-ids-business");
  const response = await fetch(`${api.baseUrl}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Note Ids Project", path: businessRepo }),
  });
  assert.equal(response.status, 201);
  const project = (await response.json()) as { id: string };

  const projectDir = path.join(homeRepoPath, "projects", project.id);
  await mkdir(path.join(projectDir, "notes"), { recursive: true });
  const noteRaw = "---\ntitle: Note\nlocked: false\n---\n\n# Note\n";
  for (const relative of [".md", "..md", "notes/arch.md"]) {
    await writeFile(path.join(projectDir, ...relative.split("/")), noteRaw, "utf8");
  }
  await runGit(homeRepoPath, ["add", "--", `projects/${project.id}`]);
  await gitCommit(homeRepoPath, "test: add oddly named notes");

  const notes = await api.getProjectNotes(project.id);
  const ids = notes.map((note) => note.id).sort();
  assert.deepEqual(ids, [".md", "..md", "notes/arch.md"].sort());
  assert.ok(ids.every((id) => id !== "" && id !== "." && id !== ".."));

  const dotDot = notes.find((note) => note.id === "..md");
  assert.ok(dotDot);
  const lockedDotDot = await api.setProjectNoteLocked(
    project.id,
    dotDot.id,
    true,
    dotDot.revision,
  );
  assert.equal(lockedDotDot.id, "..md");
  assert.equal(lockedDotDot.locked, true);
  assert.match(
    await readFile(path.join(projectDir, "..md"), "utf8"),
    /locked: true/,
  );

  const arch = notes.find((note) => note.id === "notes/arch.md");
  assert.ok(arch);
  const lockedArch = await api.setProjectNoteLocked(
    project.id,
    arch.id,
    true,
    arch.revision,
  );
  assert.equal(lockedArch.id, "notes/arch.md");
  assert.equal(lockedArch.locked, true);
  assert.match(
    await readFile(path.join(projectDir, "notes", "arch.md"), "utf8"),
    /locked: true/,
  );
});

test("the API client only sends the human control token in memory and only on control calls", async () => {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const client = createKuroApiClient({
    baseUrl: "http://fake-daemon",
    fetchImpl: (async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return new Response(JSON.stringify({ request: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
  });

  assert.equal(client.hasControlToken, false);
  await client.decidePermission("mission", "request", { decision: "allow" });
  assert.equal(calls[0]?.headers.authorization, undefined);
  // A read-only call never carries authority either.
  await client.listProjects().catch(() => undefined);
  assert.equal(calls[1]?.headers.authorization, undefined);

  client.setControlToken("session-token");
  assert.equal(client.hasControlToken, true);
  await client.decidePermission("mission", "request", { decision: "deny" });
  assert.equal(calls[2]?.headers.authorization, "Bearer session-token");

  // A host-provided getter is honoured lazily, so a rotating value works.
  let hostToken: string | null = "host-token";
  const hostClient = createKuroApiClient({
    baseUrl: "http://fake-daemon",
    controlToken: () => hostToken,
  });
  assert.equal(hostClient.hasControlToken, true);
  hostToken = null;
  assert.equal(hostClient.hasControlToken, false);
});
