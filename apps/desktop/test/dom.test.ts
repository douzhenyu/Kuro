import "./domSetup.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createElement, type ReactElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import test, { type TestContext } from "node:test";
import type {
  AgentDefinition,
  HomeReposSnapshot,
  SquadDefinition,
} from "@kuro/core";
import { createDaemon } from "../../daemon/src/daemon.ts";
import { FakeHarnessAdapter } from "../../daemon/src/harness/fakeAdapter.ts";
import {
  gitCommit,
  makeGitRepository,
  makeTempDir,
  removeDir,
  runGit,
} from "../../daemon/test/helpers.ts";
import { HomeRepoView } from "../src/components/HomeRepoView.tsx";
import { SquadStudioView } from "../src/components/SquadStudioView.tsx";
import { createKuroApiClient, type KuroApiClient } from "../src/lib/api.ts";

/** One mounted view, flushed through React's own `act` environment. */
async function mount(element: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

/** Lets effects, fetches, and re-renders settle. */
async function flush(milliseconds = 5): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });
}

async function waitForDom(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await flush(10);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function buttons(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll("button")] as HTMLElement[];
}

function buttonByText(
  container: HTMLElement,
  text: string,
): HTMLElement | undefined {
  return buttons(container).find(
    (button) => button.textContent?.trim() === text,
  );
}

async function click(element: HTMLElement | undefined): Promise<void> {
  assert.ok(element, "the clickable element exists");
  await act(async () => {
    element.click();
  });
}

function agent(id: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id,
    name: `Agent ${id.toUpperCase()}`,
    role: "Reviews diffs",
    harness: "claude",
    skills: [],
    permissionMode: "read-only",
    locked: false,
    args: [],
    worktreePreference: "auto",
    instructions: "Review.",
    revision: "a".repeat(64),
    ...overrides,
  };
}

function squad(
  id: string,
  leader: string,
  members: string[],
): SquadDefinition {
  return {
    id,
    name: `Squad ${id}`,
    leader,
    members,
    description: "A Squad.",
    body: "# Squad",
    revision: "b".repeat(64),
  };
}

/** A deferred a test resolves explicitly, to hold a request in flight. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function studioApi(options: {
  agents: AgentDefinition[];
  squads?: SquadDefinition[];
  deleteAgent?: (id: string) => Promise<void>;
  listAgents?: () => Promise<AgentDefinition[]>;
  updateAgent?: (id: string) => Promise<AgentDefinition>;
  updateSquad?: (id: string) => Promise<SquadDefinition>;
}) {
  const state = { agents: options.agents, squads: options.squads ?? [] };
  const api = {
    async listAgents() {
      return options.listAgents
        ? await options.listAgents()
        : [...state.agents];
    },
    async listSquads() {
      return [...state.squads];
    },
    async listSkills() {
      return { skills: [], externalSkillsDirs: [], externalSkillCount: 0 };
    },
    async listHarnesses() {
      return [];
    },
    async deleteAgent(id: string) {
      if (options.deleteAgent) await options.deleteAgent(id);
      state.agents = state.agents.filter((entry) => entry.id !== id);
    },
    async updateAgent(id: string) {
      if (options.updateAgent) return options.updateAgent(id);
      throw new Error("not used");
    },
    async createAgent() {
      throw new Error("not used");
    },
    async duplicateAgent() {
      throw new Error("not used");
    },
    async deleteSquad() {
      throw new Error("not used");
    },
    async updateSquad(id: string) {
      if (options.updateSquad) return options.updateSquad(id);
      throw new Error("not used");
    },
    async createSquad() {
      throw new Error("not used");
    },
  };
  return { api: api as unknown as KuroApiClient, state };
}

test("P2/#11: deleting Agent A while opening Agent B keeps B's draft intact", async (t) => {
  const gate = deferred();
  const { api } = studioApi({
    agents: [agent("agent-a"), agent("agent-b")],
    deleteAgent: async () => {
      await gate.promise;
    },
  });
  const view = await mount(createElement(SquadStudioView, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => view.container.querySelector('[data-agent-id="agent-a"]') !== null,
    "the Agent cards",
  );

  await click(
    view.container
      .querySelector('[data-agent-id="agent-a"]')
      ?.querySelector("button"),
  );
  await waitForDom(
    () => view.container.textContent?.includes("编辑 Agent · agent-a") ?? false,
    "Agent A's form",
  );

  // Delete A and — before it resolves — open B.
  const deleteA = buttons(
    view.container.querySelector('[data-agent-id="agent-a"]') as HTMLElement,
  ).find((button) => button.textContent?.trim() === "删除");
  await click(deleteA);
  const editB = buttons(
    view.container.querySelector('[data-agent-id="agent-b"]') as HTMLElement,
  ).find((button) => button.textContent?.trim() === "编辑");
  await click(editB);
  await waitForDom(
    () => view.container.textContent?.includes("编辑 Agent · agent-b") ?? false,
    "Agent B's form",
  );

  gate.resolve();
  await flush();
  await waitForDom(
    () => view.container.querySelector('[data-agent-id="agent-a"]') === null,
    "Agent A to disappear",
  );
  assert.match(
    view.container.textContent ?? "",
    /编辑 Agent · agent-b/,
    "the delete completion must not wipe Agent B's newer draft",
  );
  const nameInput = view.container.querySelector(
    'input[placeholder="Review Agent"]',
  ) as HTMLInputElement | null;
  assert.equal(nameInput?.value, "Agent AGENT-B");
});

test("R4/P2#8: refreshing a clean Squad form adopts a remotely removed member and deleted Agent without a conflict banner", async (t) => {
  const a = agent("agent-a");
  const b = agent("agent-b");
  const { api, state } = studioApi({
    agents: [a, b],
    squads: [squad("squad-one", a.id, [b.id])],
  });
  const view = await mount(createElement(SquadStudioView, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => view.container.querySelector('[data-squad-id="squad-one"]') !== null,
    "the Squad card",
  );
  await click(
    buttons(
      view.container.querySelector('[data-squad-id="squad-one"]') as HTMLElement,
    ).find((button) => button.textContent?.trim() === "编辑"),
  );
  await waitForDom(
    () => view.container.textContent?.includes("编辑 Squad · squad-one") ?? false,
    "the Squad form",
  );

  // Another client removes the member and deletes that Agent.
  state.agents = [a];
  state.squads = [
    {
      ...squad("squad-one", a.id, []),
      name: "Squad One v2",
      revision: "d".repeat(64),
    },
  ];
  await click(buttonByText(view.container, "刷新"));

  await waitForDom(
    () =>
      (view.container.querySelector(
        "[data-squad-form] input",
      ) as HTMLInputElement | null)?.value === "Squad One v2",
    "the server's latest Squad to be adopted",
  );
  assert.equal(
    view.container.querySelectorAll(
      '[data-squad-form] [aria-pressed="true"]',
    ).length,
    0,
    "the removed member is no longer selected",
  );
  assert.doesNotMatch(
    view.container.textContent ?? "",
    /远端文档已在你编辑期间被修改/,
    "a clean form must never show a conflict banner",
  );
});

test("R4/P2#9: resolving Agent A's save never wipes the Agent B draft opened while it was in flight", async (t) => {
  const gate = deferred();
  const saved = agent("agent-a", {
    name: "Agent A updated",
    revision: "e".repeat(64),
  });
  const { api } = studioApi({
    agents: [agent("agent-a"), agent("agent-b")],
    updateAgent: async () => {
      await gate.promise;
      return saved;
    },
  });
  const view = await mount(createElement(SquadStudioView, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => view.container.querySelector('[data-agent-id="agent-a"]') !== null,
    "the Agent cards",
  );

  await click(
    buttons(
      view.container.querySelector('[data-agent-id="agent-a"]') as HTMLElement,
    ).find((button) => button.textContent?.trim() === "编辑"),
  );
  await waitForDom(
    () => view.container.textContent?.includes("编辑 Agent · agent-a") ?? false,
    "Agent A's form",
  );
  await click(buttonByText(view.container, "保存修改"));

  // Open B while A's save is still pending.
  await click(
    buttons(
      view.container.querySelector('[data-agent-id="agent-b"]') as HTMLElement,
    ).find((button) => button.textContent?.trim() === "编辑"),
  );
  await waitForDom(
    () => view.container.textContent?.includes("编辑 Agent · agent-b") ?? false,
    "Agent B's form",
  );

  gate.resolve();
  await flush();
  await waitForDom(
    () => view.container.textContent?.includes("编辑 Agent · agent-b") ?? false,
    "Agent B's draft to survive the save",
  );
  const nameInput = view.container.querySelector(
    'input[placeholder="Review Agent"]',
  ) as HTMLInputElement | null;
  assert.equal(nameInput?.value, "Agent AGENT-B");
});

test("R4/P2#9: resolving Squad A's save never wipes the Squad B draft opened while it was in flight", async (t) => {
  const gate = deferred();
  const saved = {
    ...squad("squad-one", "agent-a", []),
    name: "Squad One updated",
    revision: "f".repeat(64),
  };
  const { api } = studioApi({
    agents: [agent("agent-a")],
    squads: [squad("squad-one", "agent-a", []), squad("squad-two", "agent-a", [])],
    updateSquad: async () => {
      await gate.promise;
      return saved;
    },
  });
  const view = await mount(createElement(SquadStudioView, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => view.container.querySelector('[data-squad-id="squad-one"]') !== null,
    "the Squad cards",
  );

  await click(
    buttons(
      view.container.querySelector('[data-squad-id="squad-one"]') as HTMLElement,
    ).find((button) => button.textContent?.trim() === "编辑"),
  );
  await waitForDom(
    () => view.container.textContent?.includes("编辑 Squad · squad-one") ?? false,
    "Squad A's form",
  );
  await click(buttonByText(view.container, "保存修改"));

  await click(
    buttons(
      view.container.querySelector('[data-squad-id="squad-two"]') as HTMLElement,
    ).find((button) => button.textContent?.trim() === "编辑"),
  );
  await waitForDom(
    () => view.container.textContent?.includes("编辑 Squad · squad-two") ?? false,
    "Squad B's form",
  );

  gate.resolve();
  await flush();
  await waitForDom(
    () => view.container.textContent?.includes("编辑 Squad · squad-two") ?? false,
    "Squad B's draft to survive the save",
  );
  const nameInput = view.container.querySelector(
    '[data-squad-form] input',
  ) as HTMLInputElement | null;
  assert.equal(nameInput?.value, "Squad squad-two");
});

test("P2/#11: deleting an Agent prunes the live Squad draft and an out-of-order refresh never resurrects it", async (t) => {
  const gate = deferred();
  const staleGate = deferred();
  let listCalls = 0;
  const agents: AgentDefinition[] = [agent("agent-a"), agent("agent-b")];
  let liveAgents = [...agents];
  const { api } = studioApi({
    agents,
    squads: [squad("squad-one", "agent-a", ["agent-b"])],
    deleteAgent: async (id) => {
      await gate.promise;
      liveAgents = liveAgents.filter((entry) => entry.id !== id);
    },
    listAgents: async () => {
      listCalls += 1;
      if (listCalls === 1) return [...liveAgents];
      // Call 2 is the user's refresh: it captured the PRE-delete list and only
      // resolves after the delete's own load, so it must be discarded.
      if (listCalls === 2) {
        const stale = [...liveAgents];
        await staleGate.promise;
        return stale;
      }
      return [...liveAgents];
    },
  });
  const view = await mount(createElement(SquadStudioView, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () =>
      view.container.querySelector('[data-squad-id="squad-one"]') !== null,
    "the Squad card",
  );

  const squadEdit = buttons(
    view.container.querySelector(
      '[data-squad-id="squad-one"]',
    ) as HTMLElement,
  ).find((button) => button.textContent?.trim() === "编辑");
  await click(squadEdit);
  await waitForDom(
    () => view.container.querySelectorAll('[aria-pressed="true"]').length > 0,
    "the draft's selected member",
  );

  // Start deleting the LEADER A, then issue a stale refresh, then let the
  // delete's own (newer) load win.
  const deleteA = buttons(
    view.container.querySelector('[data-agent-id="agent-a"]') as HTMLElement,
  ).find((button) => button.textContent?.trim() === "删除");
  await click(deleteA);
  await click(buttonByText(view.container, "刷新"));
  gate.resolve();
  await waitForDom(
    () => view.container.querySelector('[data-agent-id="agent-a"]') === null,
    "the deleted Agent to disappear",
  );
  staleGate.resolve();
  await flush(30);
  assert.equal(
    view.container.querySelector('[data-agent-id="agent-a"]'),
    null,
    "the stale refresh never resurrects the deleted Agent",
  );

  // The live Squad draft fell back to the only remaining Agent and dropped the
  // member that is now its Leader.
  const leaderSelect = view.container.querySelector(
    "[data-squad-form] select",
  ) as HTMLSelectElement | null;
  assert.equal(leaderSelect?.value, "agent-b");
  assert.equal(
    view.container.querySelectorAll(
      '[data-squad-id="squad-one"] [aria-pressed="true"]',
    ).length,
    0,
  );
});

// ---------------------------------------------------------------------------
// P2/#12: real Markdown preview through react-markdown + remark-gfm
// ---------------------------------------------------------------------------

function snapshotWithMarkdown(): HomeReposSnapshot {
  const rawMarkdown = [
    "---",
    "id: doc-habit",
    "title: Preview Habit",
    "scope: global",
    "priority: normal",
    "tags: [docs]",
    "locked: false",
    "---",
    "",
    "# Doc Title",
    "",
    "A paragraph with `inline code`.",
    "",
    "- first item",
    "- second item",
    "",
    "```ts",
    "const answer = 42;",
    "```",
    "",
  ].join("\n");
  return {
    homeRepoPath: "/tmp/kuro-home",
    headCommit: "abcdef1234567890",
    externalSkillsDirs: [],
    externalSkillCount: 0,
    habits: [
      {
        id: "doc-habit",
        title: "Preview Habit",
        scope: "global",
        priority: "normal",
        locked: false,
        tags: ["docs"],
        body: "# Doc Title\n",
        rawMarkdown,
        revision: "c".repeat(64),
      },
    ],
    skills: [],
    agents: [],
    squads: [],
    projects: [],
  };
}

test("P2/#12: HomeRepoView renders real HTML Markdown in Preview and raw frontmatter in Source", async (t) => {
  const snapshot = snapshotWithMarkdown();
  const api = {
    async getHomeRepo() {
      return snapshot;
    },
    async setHabitLocked() {
      throw new Error("not used");
    },
    async setProjectNoteLocked() {
      throw new Error("not used");
    },
  } as unknown as KuroApiClient;
  const view = await mount(createElement(HomeRepoView, { api }));
  t.after(() => view.unmount());
  await waitForDom(() => buttonByText(view.container, "自动托管") !== undefined, "the Habit list");

  const habitRow = [...view.container.querySelectorAll('[role="button"]')].find(
    (element) => element.textContent?.includes("Preview Habit"),
  ) as HTMLElement | undefined;
  await click(habitRow);
  await waitForDom(
    () =>
      view.container.querySelector("[data-markdown-preview] h1")?.textContent ===
      "Doc Title",
    "rendered Markdown",
  );
  const previewPane = view.container.querySelector(
    "[data-markdown-preview]",
  ) as HTMLElement;
  const preview = view.container.textContent ?? "";
  assert.equal(previewPane.querySelector("h1")?.textContent, "Doc Title");
  assert.equal(previewPane.querySelectorAll("li").length, 2);
  assert.equal(
    previewPane.querySelector("pre code")?.textContent?.trim(),
    "const answer = 42;",
  );
  assert.ok(previewPane.querySelector("code"));
  assert.ok(preview.includes("A paragraph with"));
  // The frontmatter metadata summary is rendered, not dumped as raw text.
  assert.ok(preview.includes("doc-habit"));

  const sourceTab = [...view.container.querySelectorAll('[role="tab"]')].find(
    (element) => element.textContent?.trim() === "Source",
  ) as HTMLElement | undefined;
  await click(sourceTab);
  await waitForDom(
    () =>
      view.container
        .querySelector("[data-markdown-source]")
        ?.textContent?.includes("id: doc-habit") ?? false,
    "the raw Source view",
  );
  const source =
    view.container.querySelector("[data-markdown-source]")?.textContent ?? "";
  assert.match(source, /^---/);
  assert.match(source, /id: doc-habit/);
  assert.match(source, /# Doc Title/);
});

// ---------------------------------------------------------------------------
// P2/#11 (DOM): Lock/Unlock a Habit and a Project note against the live Daemon
// ---------------------------------------------------------------------------

async function setupDaemon(t: TestContext) {
  const root = await makeTempDir("desktop-dom");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [new FakeHarnessAdapter()],
    externalSkillsDirs: [],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  return {
    root,
    homeRepoPath,
    url,
    api: createKuroApiClient({ baseUrl: url }),
  };
}

test("P2/#11: clicking Lock/Unlock on a Habit and a Project note calls the live Daemon and updates the DOM", async (t) => {
  const { root, homeRepoPath, url, api } = await setupDaemon(t);

  const businessRepo = await makeGitRepository(root, "dom-business");
  const response = await fetch(`${url}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "DOM Notes", path: businessRepo }),
  });
  assert.equal(response.status, 201);
  const project = (await response.json()) as { id: string };
  const notesDir = path.join(homeRepoPath, "projects", project.id, "notes");
  await mkdir(notesDir, { recursive: true });
  const notePath = path.join(notesDir, "design.md");
  await writeFile(
    notePath,
    "---\ntitle: Design\nlocked: false\n---\n\n# Design\n\nBody.\n",
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", "projects"]);
  await gitCommit(homeRepoPath, "test: add a committed note");

  const view = await mount(createElement(HomeRepoView, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => buttonByText(view.container, "自动托管") !== undefined,
    "the Habit list",
  );

  const habitRow = [...view.container.querySelectorAll('[role="button"]')].find(
    (element) =>
      element.textContent?.includes("Follow existing project conventions"),
  ) as HTMLElement | undefined;
  assert.ok(habitRow);
  await click(buttonByText(habitRow, "自动托管"));
  await waitForDom(
    () => buttonByText(habitRow, "已锁定") !== undefined,
    "the Habit to render as locked",
  );
  assert.match(
    await readFile(
      path.join(homeRepoPath, "habits", "global", "project-conventions.md"),
      "utf8",
    ),
    /locked: true/,
  );

  await waitForDom(
    () =>
      view.container.querySelector('[aria-label="锁定笔记 Design"]') !== null,
    "the Project note",
  );
  await click(
    view.container.querySelector(
      '[aria-label="锁定笔记 Design"]',
    ) as HTMLElement,
  );
  await waitForDom(
    () =>
      view.container.querySelector('[aria-label="解锁笔记 Design"]') !== null,
    "the note to render as locked",
  );
  assert.match(await readFile(notePath, "utf8"), /locked: true/);
});
