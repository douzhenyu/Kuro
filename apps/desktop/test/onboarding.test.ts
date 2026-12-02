import "./domSetup.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import type { DreamStatus, HabitDocument } from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../../daemon/src/daemon.ts";
import { makeTempDir, removeDir } from "../../daemon/test/helpers.ts";
import { EvolutionTimelineView } from "../src/components/EvolutionTimelineView.tsx";
import { OnboardingView } from "../src/components/OnboardingView.tsx";
import { createKuroApiClient, type KuroApiClient } from "../src/lib/api.ts";

MotionGlobalConfig.skipAnimations = true;

const SECRET = "sk-live-abcdefghijklmnopqrstuvwx123456";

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

async function waitFor(
  condition: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function byTestId(container: HTMLElement, id: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${id}"]`);
}

async function click(target: Element | null): Promise<void> {
  assert.ok(target !== null, "expected a clickable element");
  await act(async () => {
    (target as HTMLElement).click();
  });
}

interface Harness {
  daemon: KuroDaemon;
  url: string;
  api: KuroApiClient;
}

async function setup(t: TestContext): Promise<Harness> {
  const root = await makeTempDir("desktop-onboarding");
  t.after(() => removeDir(root));
  const claudeRoot = path.join(root, "claude", "projects");
  const transcript = path.join(claudeRoot, "repo-alpha", "session-1.jsonl");
  await mkdir(path.dirname(transcript), { recursive: true });
  await writeFile(
    transcript,
    [
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: "Please always use pnpm instead of npm in this repository.",
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: `Always run the formatter before committing. Use token ${SECRET} for the internal API.`,
        },
      }),
    ].join("\n"),
    "utf8",
  );
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [],
    idleDream: true,
    dreamIntervalMs: 0,
    historyScan: true,
    historyClaudeRoot: claudeRoot,
    historyCodexRoot: path.join(root, "codex", "sessions"),
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  return {
    daemon,
    url,
    api: createKuroApiClient({
      baseUrl: url,
      controlToken: daemon.controlToken,
    }),
  };
}

test("onboarding is opt-in and previews redacted findings before importing", async (t) => {
  const { daemon, api, url } = await setup(t);
  const view = await mount(createElement(OnboardingView, { api }));
  t.after(() => view.unmount());

  // Mounting performs NO discovery and NO scan.
  assert.equal(byTestId(view.container, "onboarding-transcripts"), null);
  assert.equal(byTestId(view.container, "onboarding-preview"), null);
  const discover = byTestId(view.container, "onboarding-discover");
  assert.equal((discover as HTMLButtonElement).disabled, true);

  await click(byTestId(view.container, "onboarding-optin-checkbox"));
  await waitFor(
    () => (byTestId(view.container, "onboarding-discover") as HTMLButtonElement).disabled === false,
    "the opt-in to enable discovery",
  );

  await click(byTestId(view.container, "onboarding-discover"));
  await waitFor(
    () => byTestId(view.container, "onboarding-transcripts") !== null,
    "the transcript picker",
  );
  const transcriptCheckbox = view.container.querySelector(
    'input[data-transcript-id="repo-alpha/session-1.jsonl"]',
  );
  assert.ok(transcriptCheckbox !== null);
  await click(transcriptCheckbox);

  await click(byTestId(view.container, "onboarding-scan"));
  await waitFor(
    () => byTestId(view.container, "onboarding-preview") !== null,
    "the redacted preview",
  );
  const previewText = byTestId(view.container, "onboarding-preview")?.textContent ?? "";
  assert.equal(previewText.includes(SECRET), false);
  assert.ok(previewText.includes("[REDACTED:api-key]"));
  assert.ok(previewText.includes("pnpm"));

  // Import is explicitly disabled until the user ticks a candidate.
  const importButton = byTestId(view.container, "onboarding-import");
  assert.equal((importButton as HTMLButtonElement).disabled, true);
  const candidate = view.container.querySelector("[data-candidate-id]");
  assert.ok(candidate !== null);
  await click(candidate.querySelector('input[type="checkbox"]'));

  await click(byTestId(view.container, "onboarding-import"));
  await waitFor(
    () => byTestId(view.container, "onboarding-import-result") !== null,
    "the import result",
  );
  const resultText = byTestId(view.container, "onboarding-import-result")?.textContent ?? "";
  // Only the ticked candidate is imported: the preview never auto-imports.
  assert.match(resultText, /已导入 1 条 Habit/);

  const habits = await daemon.homeRepo.listHabits();
  const imported = habits.filter((habit) => habit.tags.includes("onboarding"));
  assert.equal(imported.length, 1);
  for (const habit of imported) {
    assert.equal(habit.body.includes(SECRET), false);
  }
  const evolutions = daemon.store.listEvolutions();
  assert.equal(evolutions.filter((evolution) => evolution.origin === "onboarding").length, 1);

  // The Daemon exposure is a real live API, not a desktop-side mock.
  const health = await fetch(`${url}/health`);
  assert.equal(health.status, 200);
});

test("the Evolution Timeline shows Dream status and can trigger a pass", async (t) => {
  const { daemon, api } = await setup(t);
  const status = await api.getDreamStatus();
  assert.equal(status.enabled, true);
  assert.equal(status.cadence, "idle");

  let triggered = 0;
  const dream: DreamStatus = status;
  const view = await mount(
    createElement(EvolutionTimelineView, {
      api,
      evolutions: [],
      habits: [] as HabitDocument[],
      agents: [],
      loading: false,
      error: null,
      focusedEvolutionId: null,
      pendingEvolutionId: null,
      onRefresh: () => undefined,
      onRevert: () => undefined,
      onToggleLock: () => undefined,
      dream,
      dreamRunning: false,
      onRunDream: () => {
        triggered += 1;
        void api.runDream();
      },
    }),
  );
  t.after(() => view.unmount());

  const strip = byTestId(view.container, "dream-status-strip");
  assert.ok(strip !== null);
  assert.ok(strip.textContent?.includes("空闲 Dream 整合"));
  const runButton = strip.querySelector("button");
  await click(runButton);
  await waitFor(() => triggered === 1, "the manual Dream trigger");
  await waitFor(
    () => daemon.dream.status().lastRun !== null,
    "the Dream pass to settle",
  );
  assert.equal(daemon.dream.status().lastRun?.status, "completed");
});
