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
  StudioRefreshGuard,
  addArgument,
  agentFormArgsError,
  agentFormFromDefinition,
  agentInputFromForm,
  applyPermissionMode,
  loadSquadStudioAssets,
  pruneSquadDraft,
  refreshAgentForm,
  refreshSquadForm,
  removeArgument,
  skillIsAttached,
  squadFormFromDefinition,
  toggleDiscoveredSkill,
  updateArgument,
  worktreePreferenceOptions,
} from "../src/components/squadStudioState.ts";
import {
  describeHomeRepoError,
  splitMarkdownPreview,
  toggleHabitLock,
  toggleProjectNoteLock,
} from "../src/components/homeRepoState.ts";
import { parseMarkdownFrontmatter } from "../../daemon/src/documents.ts";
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
  const note = notes.find((entry: ProjectNoteDocument) => entry.id === "notes/design.md");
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

test("P1/S5: empty args are never dropped, the harness allowlist is shown, and invalid args are flagged inline", () => {
  const form = {
    ...EMPTY_AGENT_FORM,
    harness: "claude" as const,
    args: ["--effort", "high", ""],
  };
  // The exact array is what the API and the CLI builder receive: the empty row
  // is a validation error, never something the UI silently removes.
  assert.deepEqual(agentInputFromForm(form).args, ["--effort", "high", ""]);
  assert.match(agentFormArgsError(form) ?? "", /may not be empty/);

  const markup = renderToStaticMarkup(
    createElement(AgentForm, {
      form,
      setForm: () => {},
      skills: [],
      harnesses: [],
      saving: false,
      onSubmit: () => {},
      onToggleSkill: () => {},
    }),
  );
  assert.match(markup, /--effort/, "the selected Harness's tuning flags are shown");
  assert.match(markup, /参数不合法/);
  assert.match(markup, /不会被悄悄丢弃/);

  const unknownFlag = renderToStaticMarkup(
    createElement(AgentForm, {
      form: { ...form, args: ["--sandbox=danger"] },
      setForm: () => {},
      skills: [],
      harnesses: [],
      saving: false,
      onSubmit: () => {},
      onToggleSkill: () => {},
    }),
  );
  assert.match(unknownFlag, /--sandbox is not an allowed claude tuning flag/);
});

test("R4/P2#11: only the SINGLE winning Skill is marked attached, matching the Daemon's precedence", () => {
  const codeReview = externalSkill({
    id: "skill-code-review",
    name: "Code Review",
    relativePath: "review/SKILL.md",
  });
  const review = externalSkill({
    id: "skill-review",
    name: "review",
    relativePath: "other/SKILL.md",
  });
  const pool = [codeReview, review];
  const skills = ["review"];

  // `review` is Skill B's exact declared name, which wins over Skill A's stem.
  assert.equal(skillIsAttached(skills, codeReview, pool), false);
  assert.equal(skillIsAttached(skills, review, pool), true);

  // Toggling B off removes the reference that actually resolved to B.
  assert.deepEqual(toggleDiscoveredSkill(skills, review, pool), []);
  // Toggling A off must NOT remove B's winning reference.
  const both = ["review", "Code Review"];
  assert.deepEqual(toggleDiscoveredSkill(both, codeReview, pool), ["review"]);

  const markup = renderToStaticMarkup(
    createElement(AgentForm, {
      form: { ...EMPTY_AGENT_FORM, skills },
      setForm: () => {},
      skills: pool,
      harnesses: [],
      saving: false,
      onSubmit: () => {},
      onToggleSkill: () => {},
      onRemoveSkillReference: () => {},
    }),
  );
  assert.equal(
    (markup.match(/aria-pressed="true"/g) ?? []).length,
    1,
    "exactly one Skill card is checked",
  );
  assert.match(markup, /aria-pressed="true"[^>]*>[\s\S]*?\/review/);
});

test("R4/P2#8: a clean Squad form adopts a remote member removal and revision before pruning deleted Agents", () => {
  const a = agent({ id: "agent-a", name: "Agent A" });
  const refresh = { ...agent({ id: "agent-b", name: "Agent B" }), revision: "old" };
  const oldSquad = {
    id: "squad-one",
    name: "Squad One",
    leader: a.id,
    members: [refresh.id],
    description: "A Squad.",
    body: "# Squad",
    revision: "old",
  };
  const updatedSquad = { ...oldSquad, members: [], revision: "new" };

  // The fixed composition: refresh FIRST so a clean form adopts the server's
  // revision, then prune. No false conflict banner.
  const clean = squadFormFromDefinition(oldSquad);
  const refreshed = refreshSquadForm(clean, [updatedSquad]);
  assert.equal(refreshed.remoteChanged, false);
  const pruned = pruneSquadDraft(refreshed.form, [a]);
  assert.equal(pruned.revision, "new");
  assert.deepEqual(pruned.members, []);

  // The old composition (prune first) would look dirty and keep the stale
  // revision, which is exactly the conflict banner this finding is about.
  const stale = refreshSquadForm(
    pruneSquadDraft(clean, [a]),
    [updatedSquad],
  );
  assert.equal(stale.remoteChanged, true);
});

test("R4/P2#7: Daemon and Desktop Preview agree on plain rules and on `---yaml`", () => {
  const plain = [
    "---",
    "",
    "Plain prose line one.",
    "",
    "Plain prose line two.",
    "",
    "---",
    "",
    "# After",
    "",
  ].join("\n");
  assert.deepEqual(parseMarkdownFrontmatter("plain.md", plain).data, {});
  const preview = splitMarkdownPreview(plain);
  assert.equal(preview.frontmatter, null);
  assert.equal(preview.body, plain);
  assert.match(preview.body, /Plain prose line two\./);

  // `---yaml` is never a closing fence in either implementation.
  const yamlFence = "---\n---yaml\nBody prose\n";
  assert.deepEqual(parseMarkdownFrontmatter("yaml.md", yamlFence).data, {});
  assert.equal(splitMarkdownPreview(yamlFence).frontmatter, null);
  assert.equal(splitMarkdownPreview(yamlFence).body, yamlFence);

  // A real mapping is split identically in both.
  const real = "---\nid: x\n---\n\nBody\n";
  assert.equal(parseMarkdownFrontmatter("real.md", real).data.id, "x");
  assert.equal(splitMarkdownPreview(real).frontmatter, "id: x");
});

test("P1/S7 + Spec #8: a deleted Agent is pruned, stale refreshes are ignored, and a dirty draft conflicts instead of clobbering", async (t) => {
  const { api } = await setup(t);
  const create = (id: string, name: string) =>
    api.createAgent({
      id,
      name,
      role: "Reviews diffs",
      harness: "claude",
      skills: [],
      permissionMode: "read-only",
      locked: false,
      args: [],
      worktreePreference: "auto",
      instructions: "Review the diff.",
    });
  const a1 = await create("draft-agent", "Draft Agent");
  const a2 = await create("member-two", "Member Two");
  const a3 = await create("member-three", "Member Three");
  const squad = await api.createSquad({
    name: "Draft Squad",
    leader: a1.id,
    members: [],
    description: "Draft Squad.",
  });

  // A dirty Squad draft references a3, which another client then deletes.
  const squadDraft = {
    ...squadFormFromDefinition(squad),
    members: [a2.id, a3.id],
  };
  await api.deleteAgent(a3.id);
  const afterDelete = await loadSquadStudioAssets(api);
  const pruned = refreshSquadForm(
    pruneSquadDraft(squadDraft, afterDelete.agents),
    afterDelete.squads,
  );
  assert.deepEqual(pruned.form.members, [a2.id]);
  assert.ok(!afterDelete.agents.some((agent) => agent.id === a3.id));

  // An out-of-order stale response still containing a3 is discarded.
  const guard = new StudioRefreshGuard();
  const staleToken = guard.begin();
  const freshToken = guard.begin();
  assert.equal(guard.isCurrent(staleToken), false);
  const staleAssets = {
    agents: [...afterDelete.agents, a3],
    squads: afterDelete.squads,
    skills: [],
    harnesses: [],
  };
  let visibleAgents = afterDelete.agents;
  if (guard.isCurrent(staleToken)) visibleAgents = staleAssets.agents;
  if (guard.isCurrent(freshToken)) visibleAgents = afterDelete.agents;
  assert.ok(
    !visibleAgents.some((agent) => agent.id === a3.id),
    "a stale refresh never resurrects a deleted Agent",
  );

  // A dirty Agent draft keeps its original expectedRevision across a refresh
  // performed after another client edited the same document.
  const agentDraft = {
    ...agentFormFromDefinition(a1),
    role: "Unsaved local role",
  };
  const otherClient = await api.updateAgent(a1.id, {
    ...agentInputFromForm(agentFormFromDefinition(a1)),
    role: "Other client role",
  });
  assert.notEqual(otherClient.revision, agentDraft.revision);

  const refreshedAssets = await loadSquadStudioAssets(api);
  const refreshed = refreshAgentForm(agentDraft, refreshedAssets.agents);
  assert.equal(refreshed.remoteChanged, true);
  assert.equal(refreshed.form.role, "Unsaved local role");
  assert.equal(
    refreshed.form.revision,
    agentDraft.revision,
    "the original expectedRevision is preserved, never silently bumped",
  );

  // Saving the dirty draft therefore fails as a conflict, not a silent overwrite.
  const conflict = await api
    .updateAgent(a1.id, agentInputFromForm(refreshed.form))
    .then(
      () => null,
      (error: unknown) => error,
    );
  assert.ok(conflict instanceof KuroApiError);
  assert.equal(conflict.code, "document_conflict");
  assert.equal(
    (await api.listAgents()).find((agent) => agent.id === a1.id)?.role,
    "Other client role",
    "the other client's write survives",
  );

  // A CLEAN form adopts the server's newest revision on refresh.
  const clean = refreshAgentForm(agentFormFromDefinition(otherClient), [
    otherClient,
  ]);
  assert.equal(clean.remoteChanged, false);
  assert.equal(clean.form.revision, otherClient.revision);
});

test("P2/#4: a clean form adopts a remote update silently, while a dirty draft keeps its own baseline revision", async (t) => {
  const { api } = await setup(t);
  const created = await api.createAgent({
    id: "baseline-agent",
    name: "Baseline Agent",
    role: "v1 role",
    harness: "claude",
    skills: [],
    permissionMode: "read-only",
    locked: false,
    args: [],
    worktreePreference: "auto",
    instructions: "v1 instructions",
  });

  // The user opens the form but edits nothing, then another client updates the
  // document. Refresh must adopt v2 fields AND v2 revision without a banner.
  const opened = agentFormFromDefinition(created);
  const v2 = await api.updateAgent(created.id, {
    ...agentInputFromForm(opened),
    role: "v2 role",
    instructions: "v2 instructions",
  });
  const cleanRefresh = refreshAgentForm(opened, [v2]);
  assert.equal(cleanRefresh.remoteChanged, false);
  assert.equal(cleanRefresh.form.role, "v2 role");
  assert.equal(cleanRefresh.form.instructions, "v2 instructions");
  assert.equal(cleanRefresh.form.revision, v2.revision);
  assert.equal(cleanRefresh.form.baseline?.role, "v2 role");

  // Now the user edits locally, another client moves the server on, and the
  // draft keeps BOTH its fields and its original expectedRevision.
  const draft = { ...agentFormFromDefinition(v2), role: "unsaved local role" };
  const v3 = await api.updateAgent(created.id, {
    ...agentInputFromForm(agentFormFromDefinition(v2)),
    instructions: "v3 instructions",
  });
  const dirtyRefresh = refreshAgentForm(draft, [v3]);
  assert.equal(dirtyRefresh.remoteChanged, true);
  assert.equal(dirtyRefresh.form.role, "unsaved local role");
  assert.equal(dirtyRefresh.form.revision, v2.revision);

  const conflict = await api
    .updateAgent(created.id, agentInputFromForm(dirtyRefresh.form))
    .then(
      () => null,
      (error: unknown) => error,
    );
  assert.ok(conflict instanceof KuroApiError);
  assert.equal(conflict.code, "document_conflict");
});

test("P2/#10: a legacy Skill reference (id or stem) shows attached and toggling it off removes every match", () => {
  const skill = externalSkill({
    id: "skill-row-1",
    name: "code-review",
    relativePath: "review/SKILL.md",
  });

  // A hand-written binding names the folder stem, not the declared name.
  const stemForm = {
    ...agentFormFromDefinition(agent({ skills: ["review"] })),
  };
  assert.equal(skillIsAttached(stemForm.skills, skill), true);
  assert.deepEqual(toggleDiscoveredSkill(stemForm.skills, skill), []);

  // An id reference plus the stem both disappear on one toggle.
  const mixed = ["skill-row-1", "review", "other"];
  assert.deepEqual(toggleDiscoveredSkill(mixed, skill), ["other"]);

  // Attaching writes the canonical declared name.
  assert.deepEqual(toggleDiscoveredSkill([], skill), ["code-review"]);

  const attachedMarkup = renderToStaticMarkup(
    createElement(AgentForm, {
      form: { ...EMPTY_AGENT_FORM, skills: ["review"] },
      setForm: () => {},
      skills: [skill],
      harnesses: [],
      saving: false,
      onSubmit: () => {},
      onToggleSkill: () => {},
      onRemoveSkillReference: () => {},
    }),
  );
  assert.match(attachedMarkup, /aria-pressed="true"/);
  assert.match(attachedMarkup, /\/code-review/);

  // An unmatched legacy reference is always visible and removable.
  const unmatchedMarkup = renderToStaticMarkup(
    createElement(AgentForm, {
      form: { ...EMPTY_AGENT_FORM, skills: ["ghost-skill"] },
      setForm: () => {},
      skills: [skill],
      harnesses: [],
      saving: false,
      onSubmit: () => {},
      onToggleSkill: () => {},
      onRemoveSkillReference: () => {},
    }),
  );
  assert.match(unmatchedMarkup, /ghost-skill/);
  assert.match(unmatchedMarkup, /移除未匹配的 Skill 引用 ghost-skill/);
});

test("R5/Spec#2: duplicate declared Skill names keep both cards independently selectable", () => {
  const first = externalSkill({
    id: "review",
    name: "review",
    relativePath: "root-a/review/SKILL.md",
  });
  const second = externalSkill({
    id: "review-2",
    name: "review",
    relativePath: "root-b/review/SKILL.md",
  });
  const pool = [first, second];

  // Selecting the second card stores its unique id so it actually resolves to
  // the second card instead of being hijacked by the first card's name.
  const attachedSecond = toggleDiscoveredSkill([], second, pool);
  assert.deepEqual(attachedSecond, ["review-2"]);
  assert.equal(skillIsAttached(attachedSecond, first, pool), false);
  assert.equal(skillIsAttached(attachedSecond, second, pool), true);

  // Selecting the first card still stores the canonical declared name.
  const attachedBoth = toggleDiscoveredSkill(attachedSecond, first, pool);
  assert.deepEqual(attachedBoth, ["review-2", "review"]);
  assert.equal(skillIsAttached(attachedBoth, first, pool), true);
  assert.equal(skillIsAttached(attachedBoth, second, pool), true);

  // Toggling the second card off leaves only the first card attached.
  const onlyFirst = toggleDiscoveredSkill(attachedBoth, second, pool);
  assert.deepEqual(onlyFirst, ["review"]);
  assert.equal(skillIsAttached(onlyFirst, first, pool), true);
  assert.equal(skillIsAttached(onlyFirst, second, pool), false);
});
