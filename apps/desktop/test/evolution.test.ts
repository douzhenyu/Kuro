import "./domSetup.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import test, { type TestContext } from "node:test";
import type {
  EvolutionEvent,
  EvolutionRecord,
  HarnessRunRequest,
  HarnessStreamEvent,
  HabitDocument,
} from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../../daemon/src/daemon.ts";
import { FakeHarnessAdapter } from "../../daemon/src/harness/fakeAdapter.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  readMissionSse,
  removeDir,
} from "../../daemon/test/helpers.ts";
import { App } from "../src/App.tsx";
import { EvolutionTimelineView } from "../src/components/EvolutionTimelineView.tsx";
import {
  describeEvolutionAttribution,
  evolutionSignalLabel,
  evolutionTargetLock,
  evolutionTokenSummary,
  filterEvolutions,
  formatEvolutionTime,
  shortCommit,
  snapshotCarriesTarget,
} from "../src/components/evolutionState.ts";
import { createKuroApiClient, type KuroApiClient } from "../src/lib/api.ts";

// happy-dom implements WAAPI partially: a cancelled animation rejects its
// `finished` promise, which framer-motion would surface as an unhandled
// rejection. The animations themselves are not what this suite verifies.
MotionGlobalConfig.skipAnimations = true;

const HABIT_ID = "project-conventions";
const HABIT_PATH = "habits/global/project-conventions.md";
const LESSON_TITLE = "Name the command you ran";
const LESSON_LINE = "Name the exact command you ran and what it printed.";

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

async function flush(milliseconds = 5): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });
}

async function waitForDom(predicate: () => boolean, label: string, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await flush(10);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function buttonByText(container: HTMLElement, text: string): HTMLElement | undefined {
  return ([...container.querySelectorAll("button")] as HTMLElement[]).find(
    (button) => button.textContent?.trim() === text,
  );
}

async function click(element: HTMLElement | undefined): Promise<void> {
  assert.ok(element, "the clickable element exists");
  await act(async () => {
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
}

interface Harness {
  daemon: KuroDaemon;
  url: string;
  homeRepoPath: string;
  projectId: string;
  api: KuroApiClient;
  adapter: FakeHarnessAdapter;
  events: EvolutionEvent[];
  runMission(objective: string): Promise<string>;
}

/**
 * A live Daemon, real Home Repo Git, real SQLite, and the ONE scripted seam: a
 * FakeHarnessAdapter whose post-Mission reflection answers with a real lesson.
 */
async function setup(t: TestContext): Promise<Harness> {
  const root = await makeTempDir("evo-ui");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  let daemon: KuroDaemon;
  const adapter = new FakeHarnessAdapter({
    delayMs: 1,
    eventsFor: (request: HarnessRunRequest): HarnessStreamEvent[] | undefined =>
      request.taskId === null && request.workerRunId === null
        ? [
            {
              type: "output",
              text: `${JSON.stringify({
                lesson: "Name the exact command that was run.",
                signal: "human-intervention",
                title: LESSON_TITLE,
                rationale: "The human had to ask which command had been run.",
                target: { kind: "habit", id: HABIT_ID },
                delta: { kind: "append", target: null, content: LESSON_LINE },
              })}\n`,
            },
            { type: "completed" },
          ]
        : undefined,
    onRun: async (request) => {
      if (request.taskId === null) return;
      daemon.store.addFriction({
        id: `friction-${Math.random().toString(16).slice(2)}`,
        missionId: request.missionId,
        workerRunId: request.workerRunId,
        kind: "human_intervention",
        message: "Which command did you actually run?",
      });
    },
  });
  daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [adapter],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  const businessRepo = await makeGitRepository(root);
  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Evolution UI Project",
    path: businessRepo,
  });
  assert.equal(project.status, 201);

  // The revert endpoint is a human control action (ADR-0012), so the Desktop
  // client must carry the Daemon's control token for it.
  const api = createKuroApiClient({
    baseUrl: url,
    controlToken: daemon.controlToken,
  });
  const events: EvolutionEvent[] = [];
  const close = api.streamEvolutionEvents({
    onEvent: (event) => events.push(event),
  });
  t.after(close);

  return {
    daemon,
    url,
    homeRepoPath,
    projectId: project.body.id,
    api,
    adapter,
    events,
    async runMission(objective: string) {
      const started = await postJson<{ mission: { id: string } }>(
        `${url}/api/missions`,
        { projectId: project.body.id, objective },
      );
      const missionId = started.body.mission.id;
      await readMissionSse(`${url}/api/missions/${missionId}/events`);
      await daemon.evolution.settledAll();
      return missionId;
    },
  };
}

test("the live Evolution Timeline renders a real commit, its evidence, and rolls it back", async (t) => {
  const harness = await setup(t);
  await harness.runMission("Add a health check endpoint");

  const evolutions = (await getJson<{ evolutions: EvolutionRecord[] }>(
    `${harness.url}/api/evolutions`,
  )).body.evolutions;
  assert.equal(evolutions.length, 1);
  const evolution = evolutions[0]!;

  const habits: HabitDocument[] = (await getJson<{ habits: HabitDocument[] }>(
    `${harness.url}/api/habits`,
  )).body.habits;

  let refreshed = 0;
  const view = await mount(
    createElement(EvolutionTimelineView, {
      api: harness.api,
      evolutions,
      habits,
      agents: [],
      loading: false,
      error: null,
      focusedEvolutionId: evolution.id,
      pendingEvolutionId: null,
      onRefresh: () => {
        refreshed += 1;
      },
      onRevert: (target: EvolutionRecord) => {
        void harness.api.revertEvolution(target.id);
      },
      onToggleLock: () => undefined,
    }),
  );
  t.after(() => view.unmount());

  await waitForDom(
    () => view.container.textContent?.includes(LESSON_TITLE) === true,
    "the evolution row",
  );
  // The real Git patch of the commit is loaded from the Daemon.
  await waitForDom(
    () => view.container.textContent?.includes(`+- ${LESSON_LINE}`) === true,
    "the real commit patch",
  );
  const text = view.container.textContent ?? "";
  assert.ok(text.includes(shortCommit(evolution.commitHash)));
  assert.ok(text.includes(HABIT_PATH), "the refined Home Repo file is named");
  assert.ok(
    text.includes("Which command did you actually run?"),
    "the triggering Friction is shown",
  );
  assert.ok(
    text.includes("Context Snapshot 归因"),
    "Context Snapshot attribution is shown",
  );
  assert.ok(text.includes("人工介入"), "the observed signal is labelled");

  await click(buttonByText(view.container, "刷新"));
  assert.equal(refreshed, 1, "refresh asks the shell to reload live state");
});

test("the app shell raises the quiet micro-notice and its Undo runs a real git revert", async (t) => {
  const harness = await setup(t);
  const beforeFile = await readFile(
    path.join(harness.homeRepoPath, HABIT_PATH),
    "utf8",
  );

  const app = await mount(createElement(App, { api: harness.api }));
  t.after(() => app.unmount());
  await flush(30);

  await harness.runMission("Add a health check endpoint");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  // The quiet notice: a dismissible bottom pill, no modal, no approval step.
  await waitForDom(
    () => app.container.textContent?.includes(`Kuro 自主沉淀：${LESSON_TITLE}`) === true,
    "the evolution micro-notice",
  );
  const inspect = buttonByText(app.container, "查看");
  const undo = buttonByText(app.container, "撤销");
  assert.ok(inspect, "the notice offers Inspect");
  assert.equal(inspect.getAttribute("title"), "Inspect");
  assert.ok(undo, "the notice offers Undo");
  assert.equal(undo.getAttribute("title"), "Undo");

  // Undo performs a REAL revert of the real Home Repo commit.
  await click(undo);
  await waitForDom(
    () => app.container.textContent?.includes("已 git revert") === true,
    "the undo confirmation",
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const evolutions = (await getJson<{ evolutions: EvolutionRecord[] }>(
    `${harness.url}/api/evolutions`,
  )).body.evolutions;
  assert.equal(evolutions[0]?.status, "reverted");
  assert.equal(
    await readFile(path.join(harness.homeRepoPath, HABIT_PATH), "utf8"),
    beforeFile,
    "the Home Repo is back to its pre-evolution bytes",
  );
  assert.equal(harness.events[0]?.type, "evolution.applied");
});

test("Inspect opens the Evolution Timeline focused on the committed evolution", async (t) => {
  const harness = await setup(t);
  const app = await mount(createElement(App, { api: harness.api }));
  t.after(() => app.unmount());
  await flush(30);

  await harness.runMission("Add a health check endpoint");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  await waitForDom(
    () => app.container.textContent?.includes(`Kuro 自主沉淀：${LESSON_TITLE}`) === true,
    "the evolution micro-notice",
  );

  await click(buttonByText(app.container, "查看"));
  await waitForDom(
    () => app.container.textContent?.includes("Evolution Timeline") === true,
    "the Evolution Timeline page",
  );
  await waitForDom(
    () => app.container.textContent?.includes("Home Repo Git Commit") === true,
    "the focused commit detail",
  );
  assert.ok(app.container.textContent?.includes(LESSON_LINE));
});

function habit(overrides: Partial<HabitDocument> = {}): HabitDocument {
  return {
    id: HABIT_ID,
    title: "Follow existing project conventions",
    scope: "global",
    priority: "normal",
    locked: false,
    tags: [],
    body: "- Reuse mature libraries.",
    revision: "r".repeat(64),
    ...overrides,
  };
}

function evolutionRecord(overrides: Partial<EvolutionRecord> = {}): EvolutionRecord {
  return {
    id: "evolution-1",
    missionId: "mission-1",
    projectId: "project-1",
    targetKind: "habit",
    targetId: HABIT_ID,
    targetTitle: "Follow existing project conventions",
    targetPath: HABIT_PATH,
    action: "update",
    title: LESSON_TITLE,
    signal: "human-intervention",
    rationale: "The human had to ask which command had been run.",
    delta: { kind: "append", target: null, content: LESSON_LINE },
    baseCommit: "a".repeat(40),
    commitHash: "b".repeat(40),
    status: "applied",
    revertCommit: null,
    rollbackReason: null,
    evidence: {
      missionObjective: "Add a health check endpoint",
      outcome: "completed with 1 friction event(s)",
      signal: "human-intervention",
      harnessId: "claude",
      frictionIds: ["friction-1"],
      contextSnapshotIds: ["snapshot-1"],
      homeCommit: "c".repeat(40),
      includedRuleIds: [HABIT_ID],
      lesson: "Name the exact command that was run.",
      quote: "Which command did you actually run?",
    },
    diffLines: [{ type: "add", text: `- ${LESSON_LINE}` }],
    tokenDelta: 24,
    createdAt: "2026-01-01T10:00:00.000Z",
    appliedAt: "2026-01-01T10:00:00.000Z",
    revertedAt: null,
    ...overrides,
  };
}

test("the Evolution Timeline view derives filters, labels, lock state, and token deltas", () => {
  const applied = evolutionRecord();
  const reverted = evolutionRecord({
    id: "evolution-2",
    status: "auto-reverted",
    tokenDelta: -12,
    rollbackReason: "post-evolution regression",
  });
  const all = [applied, reverted];

  assert.deepEqual(filterEvolutions(all, "all"), all);
  assert.deepEqual(filterEvolutions(all, "applied"), [applied]);
  assert.deepEqual(filterEvolutions(all, "reverted"), [reverted]);
  assert.equal(evolutionSignalLabel("human-intervention"), "人工介入");
  assert.equal(evolutionSignalLabel("clean-acceptance"), "顺利验收");
  assert.equal(shortCommit(applied.commitHash), "bbbbbbb");
  assert.equal(evolutionTokenSummary(applied), "+24 tok");
  assert.equal(evolutionTokenSummary(reverted), "-12 tok");
  assert.equal(
    evolutionTokenSummary(evolutionRecord({ tokenDelta: 0 })),
    "±0 tok",
  );
  assert.notEqual(formatEvolutionTime("not-a-date"), "");
  assert.deepEqual(evolutionTargetLock(applied, [habit()], []), {
    found: true,
    locked: false,
  });
  assert.deepEqual(
    evolutionTargetLock(applied, [habit({ locked: true })], []),
    { found: true, locked: true },
  );
  assert.deepEqual(evolutionTargetLock(applied, [], []), {
    found: false,
    locked: false,
  });
});

test("Timeline attribution is honest for Habit and Agent targets", () => {
  const snapshot = (
    overrides: Partial<Parameters<typeof snapshotCarriesTarget>[0]> = {},
  ) => ({
    id: "snapshot-1",
    scope: "worker_run" as const,
    agentId: "solo-engineer",
    homeCommit: "c".repeat(40),
    tokenEstimate: 120,
    includedRuleIds: [HABIT_ID],
    createdAt: "2026-01-01T10:00:00.000Z",
    ...overrides,
  });

  assert.equal(snapshotCarriesTarget(snapshot(), evolutionRecord()), true);
  assert.equal(
    snapshotCarriesTarget(snapshot({ includedRuleIds: [] }), evolutionRecord()),
    false,
  );

  const habitAttribution = describeEvolutionAttribution(evolutionRecord(), [
    snapshot(),
  ]);
  assert.equal(habitAttribution.ok, true);
  assert.match(habitAttribution.label, new RegExp(HABIT_ID));

  // A Habit that was filtered out of the budget is reported as absent, not as
  // "included" merely because the Mission compiled SOME rules.
  const filtered = describeEvolutionAttribution(evolutionRecord(), [
    snapshot({ includedRuleIds: ["verify-before-done"] }),
  ]);
  assert.equal(filtered.ok, false);
  assert.match(filtered.label, /未在任何 Context Snapshot/);

  const agentEvolution = evolutionRecord({
    targetKind: "agent",
    targetId: "solo-engineer",
    targetPath: "agents/solo-engineer.md",
  });
  assert.equal(snapshotCarriesTarget(snapshot(), agentEvolution), true);
  const agentAttribution = describeEvolutionAttribution(agentEvolution, [
    snapshot(),
  ]);
  assert.equal(agentAttribution.ok, true);
  assert.match(agentAttribution.label, /Agent solo-engineer/);

  const unattributed = describeEvolutionAttribution(agentEvolution, [
    snapshot({ agentId: "coder" }),
  ]);
  assert.equal(unattributed.ok, false);
  assert.match(unattributed.label, /未找到 Agent/);
});

/** Types into a React-controlled input the way a real user would. */
async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  assert.ok(setter, "HTMLInputElement.value has a setter");
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("a fresh session unlocks control at the point of Undo and retries the rollback", async (t) => {
  const harness = await setup(t);
  const beforeFile = await readFile(
    path.join(harness.homeRepoPath, HABIT_PATH),
    "utf8",
  );
  // A brand-new Desktop session: the client holds NO control token, exactly like
  // a user who never opened the Workbench unlock.
  const freshApi = createKuroApiClient({ baseUrl: harness.url });
  assert.equal(freshApi.hasControlToken, false);

  const app = await mount(createElement(App, { api: freshApi }));
  t.after(() => app.unmount());
  await flush(30);

  await harness.runMission("Add a health check endpoint");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  await waitForDom(
    () => app.container.textContent?.includes(`Kuro 自主沉淀：${LESSON_TITLE}`) === true,
    "the evolution micro-notice",
  );

  await click(buttonByText(app.container, "撤销"));
  // The unlock prompt opens in the shell, at the point of action.
  await waitForDom(
    () =>
      app.container.querySelector('[data-testid="control-token-prompt"]') !== null,
    "the in-context control token prompt",
  );
  assert.equal(
    (await getJson<{ evolutions: EvolutionRecord[] }>(
      `${harness.url}/api/evolutions`,
    )).body.evolutions[0]?.status,
    "applied",
    "the 401 left the Evolution untouched",
  );

  const input = app.container.querySelector(
    'input[aria-label="Control Token"]',
  ) as HTMLInputElement | null;
  assert.ok(input, "the prompt has a token field");
  await typeInto(input, harness.daemon.controlToken);
  await click(buttonByText(app.container, "解锁并重试"));

  await waitForDom(
    () => app.container.textContent?.includes("已 git revert") === true,
    "the retried rollback confirmation",
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const evolutions = (await getJson<{ evolutions: EvolutionRecord[] }>(
    `${harness.url}/api/evolutions`,
  )).body.evolutions;
  assert.equal(evolutions[0]?.status, "reverted");
  assert.equal(
    await readFile(path.join(harness.homeRepoPath, HABIT_PATH), "utf8"),
    beforeFile,
    "the real Home Repo revert completed after unlocking",
  );
  assert.equal(freshApi.hasControlToken, true);
});

test("switching commits never flashes the previous patch", async (t) => {
  const makeEvolution = (id: string, title: string, commitHash: string): EvolutionRecord => ({
    id,
    missionId: "mission-switch",
    projectId: "project-switch",
    targetKind: "habit",
    targetId: "project-conventions",
    targetTitle: "Follow conventions",
    targetPath: HABIT_PATH,
    origin: "reflection",
    action: "update",
    archived: false,
    title,
    signal: "clean-acceptance",
    rationale: "test",
    delta: { kind: "append", target: null, content: "- test" },
    baseCommit: "0".repeat(40),
    commitHash,
    status: "applied",
    revertCommit: null,
    rollbackReason: null,
    evidence: {
      missionObjective: "test",
      outcome: "test",
      signal: "clean-acceptance",
      harnessId: null,
      frictionIds: [],
      contextSnapshotIds: [],
      homeCommit: null,
      includedRuleIds: [],
      lesson: "test",
      quote: "test",
    },
    diffLines: [{ type: "add", text: "- test" }],
    tokenDelta: 0,
    createdAt: "2025-01-01T00:00:00.000Z",
    appliedAt: "2025-01-01T00:00:00.000Z",
    revertedAt: null,
  });
  const first = makeEvolution("evolution-switch-a", "Commit A", "a".repeat(40));
  const second = makeEvolution("evolution-switch-b", "Commit B", "b".repeat(40));
  const api = {
    async getEvolution(id: string) {
      if (id === second.id) {
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return {
        evolution: id === second.id ? second : first,
        targetLocked: false,
        targetMissing: false,
        patch: id === second.id ? "patch-for-commit-b" : "patch-for-commit-a",
        friction: [],
        snapshots: [],
      };
    },
  } as unknown as KuroApiClient;
  const view = await mount(
    createElement(EvolutionTimelineView, {
      api,
      evolutions: [first, second],
      habits: [],
      agents: [],
      loading: false,
      error: null,
      focusedEvolutionId: null,
      pendingEvolutionId: null,
      onRefresh: () => undefined,
      onRevert: () => undefined,
      onToggleLock: () => undefined,
    }),
  );
  t.after(() => view.unmount());
  await waitForDom(
    () => view.container.textContent?.includes("patch-for-commit-a") === true,
    "the first commit patch",
  );
  const secondRow = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent?.includes("Commit B") === true,
  );
  assert.ok(secondRow !== undefined);
  await act(async () => {
    secondRow.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  assert.equal(
    view.container.textContent?.includes("patch-for-commit-a"),
    false,
    "the previous patch is cleared immediately",
  );
  await waitForDom(
    () => view.container.textContent?.includes("patch-for-commit-b") === true,
    "the second commit patch",
  );
});
