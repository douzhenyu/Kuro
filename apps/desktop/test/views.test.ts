import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test, { type TestContext } from "node:test";
import type { AgentDefinition, ProjectNoteDocument, SkillDocument } from "@kuro/core";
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
import { HomeRepoView, SkillCard } from "../src/components/HomeRepoView.tsx";
import {
  AgentForm,
  SquadStudioView,
} from "../src/components/SquadStudioView.tsx";
import {
  EMPTY_AGENT_FORM,
  EMPTY_SQUAD_FORM,
  addArgument,
  agentFormFromDefinition,
  agentInputFromForm,
  applyPermissionMode,
  loadSquadStudioAssets,
  pruneSquadDraft,
  removeArgument,
  updateArgument,
  worktreePreferenceOptions,
} from "../src/components/squadStudioState.ts";
import {
  describeHomeRepoError,
  toggleHabitLock,
  toggleProjectNoteLock,
} from "../src/components/homeRepoState.ts";
import {
  KuroApiError,
  createKuroApiClient,
  type KuroApiClient,
} from "../src/lib/api.ts";

/** The views are rendered, not mounted: `api` is only touched by effects. */
const unusedApi = {} as KuroApiClient;

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "review-agent",
    name: "Review Agent",
    role: "Reviews diffs",
    harness: "claude",
    skills: [],
    permissionMode: "read-only",
    locked: false,
    args: [],
    worktreePreference: "auto",
    instructions: "Review the diff.",
    revision: "a".repeat(64),
    ...overrides,
  };
}

function externalSkill(overrides: Partial<SkillDocument> = {}): SkillDocument {
  return {
    id: "review",
    name: "review",
    description: "External review skill",
    origin: "external-readonly",
    filePath: "/external/skills/review/SKILL.md",
    relativePath: "review/SKILL.md",
    sourceRoot: "/external/skills",
    body: "External body",
    rawMarkdown: "---\nname: review\n---\n\nExternal body\n",
    overridesExternal: false,
    overriddenExternalPaths: [],
    ...overrides,
  };
}

test("Squad Studio and Home Repo views render their real headers and sections", () => {
  const studio = renderToStaticMarkup(
    createElement(SquadStudioView, { api: unusedApi }),
  );
  assert.match(studio, /Squad Studio/);
  assert.match(studio, /Reusable Agents/);
  assert.match(studio, /Reusable Squads/);
  assert.match(studio, /添加参数/);

  const home = renderToStaticMarkup(
    createElement(HomeRepoView, { api: unusedApi }),
  );
  assert.match(home, /Home Repo 资产中心/);
  assert.match(home, /Skills 自动路由池/);
  assert.match(home, /Project Notes/);
});

test("Spec #4: the Agent args editor keeps arguments lossless and renders one input per entry", () => {
  let form = { ...EMPTY_AGENT_FORM, args: ["--label", "a b"] };
  // Editing an unrelated row must not re-split the spaced argument.
  form = { ...form, args: updateArgument(form.args, 0, "--label=value") };
  assert.deepEqual(form.args, ["--label=value", "a b"]);
  form = { ...form, args: addArgument(form.args) };
  assert.deepEqual(form.args, ["--label=value", "a b", ""]);
  form = { ...form, args: updateArgument(form.args, 2, "--third") };
  assert.deepEqual(agentInputFromForm(form).args, ["--label=value", "a b", "--third"]);
  assert.deepEqual(removeArgument(form.args, 1), ["--label=value", "--third"]);

  const markup = renderToStaticMarkup(
    createElement(AgentForm, {
      form: { ...form, args: ["--label", "a b"] },
      setForm: () => {},
      skills: [],
      harnesses: [],
      saving: false,
      onSubmit: () => {},
      onToggleSkill: () => {},
    }),
  );
  assert.match(markup, /aria-label="Argument 1"/);
  assert.match(markup, /aria-label="Argument 2"/);
  assert.match(markup, /value="a b"/, "the spaced argument stays one value");
});

test("Spec #3 / UI: workspace-write hides the impossible `never` worktree preference and explains why", () => {
  assert.deepEqual(worktreePreferenceOptions("workspace-write"), [
    "auto",
    "always",
  ]);
  assert.deepEqual(worktreePreferenceOptions("read-only"), [
    "auto",
    "always",
    "never",
  ]);

  const coerced = applyPermissionMode(
    { ...EMPTY_AGENT_FORM, worktreePreference: "never" },
    "workspace-write",
  );
  assert.equal(coerced.worktreePreference, "auto");

  const markup = renderToStaticMarkup(
    createElement(AgentForm, {
      form: {
        ...EMPTY_AGENT_FORM,
        permissionMode: "workspace-write",
        worktreePreference: "auto",
      },
      setForm: () => {},
      skills: [],
      harnesses: [],
      saving: false,
      onSubmit: () => {},
      onToggleSkill: () => {},
    }),
  );
  assert.doesNotMatch(markup, />never</);
  assert.match(markup, /ADR-0007/);
});

test("Spec #8: a deleted Agent is pruned from a Squad draft and a deleted Leader falls back", () => {
  const draft = {
    ...EMPTY_SQUAD_FORM,
    leader: "gone-leader",
    members: ["gone-member", "coder"],
  };
  const agents = [agent({ id: "coder", name: "Coder" })];
  const pruned = pruneSquadDraft(draft, agents);
  assert.equal(pruned.leader, "coder");
  assert.deepEqual(pruned.members, []);

  const stable = pruneSquadDraft(
    { ...EMPTY_SQUAD_FORM, leader: "coder", members: ["review-agent"] },
    [agent({ id: "coder" }), agent({ id: "review-agent" })],
  );
  assert.equal(stable.leader, "coder");
  assert.deepEqual(stable.members, ["review-agent"]);

  const form = agentFormFromDefinition(
    agent({ args: ["--fast", "a b"], revision: "b".repeat(64) }),
  );
  assert.deepEqual(form.args, ["--fast", "a b"]);
  assert.equal(form.revision, "b".repeat(64));
});

test("S9: Squad Studio loads its four endpoints directly and never re-scans the whole Home Repo", async () => {
  const calls: string[] = [];
  const fake = {
    async listAgents() {
      calls.push("listAgents");
      return [agent()];
    },
    async listSquads() {
      calls.push("listSquads");
      return [];
    },
    async listSkills() {
      calls.push("listSkills");
      return { skills: [externalSkill()], externalSkillsDirs: [], externalSkillCount: 1 };
    },
    async listHarnesses() {
      calls.push("listHarnesses");
      return [];
    },
    async getHomeRepo() {
      calls.push("getHomeRepo");
      throw new Error("Squad Studio must not load the full Home Repo snapshot");
    },
  };
  const assets = await loadSquadStudioAssets(fake as unknown as KuroApiClient);
  assert.deepEqual(calls.sort(), [
    "listAgents",
    "listHarnesses",
    "listSkills",
    "listSquads",
  ]);
  assert.equal(calls.filter((call) => call === "listSkills").length, 1);
  assert.equal(assets.agents.length, 1);
  assert.equal(assets.skills.length, 1);
});

test("Skill origin and Home Repo override are visible in the rendered Skill card", () => {
  const externalMarkup = renderToStaticMarkup(
    createElement(SkillCard, {
      skill: externalSkill(),
      selected: false,
      onSelect: () => {},
    }),
  );
  assert.match(externalMarkup, /只读/);

  const overrideMarkup = renderToStaticMarkup(
    createElement(SkillCard, {
      skill: externalSkill({
        id: "review-home",
        origin: "home-repo",
        overridesExternal: true,
        overriddenExternalPaths: ["/external/skills/review/SKILL.md"],
      }),
      selected: true,
      onSelect: () => {},
    }),
  );
  assert.match(overrideMarkup, /Home Repo/);
  assert.match(overrideMarkup, /覆盖 1 个外部同名/);
});

async function setup(t: TestContext) {
  const root = await makeTempDir("desktop-views");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: await freePort(),
    adapters: [new FakeHarnessAdapter()],
    externalSkillsDirs: [],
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

test("Habit and Project-note lock toggles drive the live Daemon client with revisions", async (t) => {
  const { homeRepoPath, root, url, api } = await setup(t);

  const habits = await api.listHabits();
  const habit = habits.find((entry) => entry.id === "project-conventions");
  assert.ok(habit);
  assert.equal(habit.locked, false);
  const lockedHabit = await toggleHabitLock(api, habit);
  assert.equal(lockedHabit.locked, true);
  assert.match(lockedHabit.revision, /^[0-9a-f]{64}$/);
  const habitFile = path.join(
    homeRepoPath,
    "habits",
    "global",
    "project-conventions.md",
  );
  const habitRaw = await readFile(habitFile, "utf8");
  assert.match(habitRaw, /locked: true/);
  await assert.rejects(
    api.setHabitLocked(habit.id, false, habit.revision),
    (error: unknown) => {
      assert.ok(error instanceof KuroApiError);
      assert.equal(error.code, "document_conflict");
      return true;
    },
  );

  const businessRepo = await makeGitRepository(root, "notes-business");
  const response = await fetch(`${url}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "View Notes", path: businessRepo }),
  });
  assert.equal(response.status, 201);
  const project = (await response.json()) as { id: string };
  const notesDir = path.join(homeRepoPath, "projects", project.id, "notes");
  await mkdir(notesDir, { recursive: true });
  const noteRaw = "---\ntitle: Design\nlocked: false\n---\n\n# Design\n\nBody.\n";
  await writeFile(path.join(notesDir, "design.md"), noteRaw, "utf8");
  await runGit(homeRepoPath, ["add", "--", "projects"]);
  await gitCommit(homeRepoPath, "test: add a committed project note");

  const notes = await api.getProjectNotes(project.id);
  const note = notes.find((entry: ProjectNoteDocument) => entry.id === "notes/design");
  assert.ok(note);
  assert.equal(note.locked, false);
  const lockedNote = await toggleProjectNoteLock(api, note);
  assert.equal(lockedNote.locked, true);
  assert.equal(
    await readFile(path.join(notesDir, "design.md"), "utf8"),
    noteRaw.replace("locked: false", "locked: true"),
  );

  const staleError = await api
    .setProjectNoteLocked(note.projectId, note.id, false, note.revision)
    .then(
      () => null,
      (error: unknown) => error,
    );
  assert.ok(staleError instanceof KuroApiError);
  assert.equal(staleError.code, "document_conflict");
  assert.match(describeHomeRepoError(staleError), /revision 过期/);
});
