import "./domSetup.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import type { DreamStatus } from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../../daemon/src/daemon.ts";
import { serializeDocument } from "../../daemon/src/documents.ts";
import {
  gitCommit,
  makeTempDir,
  removeDir,
  runGit,
} from "../../daemon/test/helpers.ts";
import { App } from "../src/App.tsx";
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

async function writeHabit(
  homeRepoPath: string,
  id: string,
  body: string,
): Promise<void> {
  const relativePath = `habits/global/${id}.md`;
  const target = path.join(homeRepoPath, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(
    target,
    serializeDocument(
      {
        id,
        title: id,
        scope: "global",
        priority: "normal",
        locked: false,
        tags: ["test"],
      },
      body,
    ),
    "utf8",
  );
  await runGit(homeRepoPath, ["add", relativePath]);
  await gitCommit(homeRepoPath, `test: add habit ${id}`);
}

function buttonByText(
  container: HTMLElement,
  text: string,
): HTMLElement | undefined {
  return ([...container.querySelectorAll("button")] as HTMLElement[]).find(
    (button) => button.textContent?.trim() === text,
  );
}

function buttonContainingText(
  container: HTMLElement,
  text: string,
): HTMLElement | undefined {
  return ([...container.querySelectorAll("button")] as HTMLElement[]).find(
    (button) => button.textContent?.includes(text) === true,
  );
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
    "input[data-transcript-id]",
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

test("the app's Dream button hits the live API, renders the commit, and rolls it back", async (t) => {
  const { daemon, api, url } = await setup(t);
  // Put a real duplicate in the Home Repo so the live pass has something to do.
  const homeRepoPath = daemon.paths.homeRepoPath;
  await writeHabit(
    homeRepoPath,
    "alpha-habits",
    "- Keep commits small.\n- Prefer early returns.",
  );
  await writeHabit(
    homeRepoPath,
    "beta-habits",
    "- Keep commits small.\n- Use named exports.",
  );

  const app = await mount(createElement(App, { api }));
  t.after(() => app.unmount());
  // Navigate to the Evolution Timeline through the real Sidebar.
  await waitFor(
    () => buttonContainingText(app.container, "Evolution Timeline") !== undefined,
    "the Sidebar navigation",
  );
  await click(buttonContainingText(app.container, "Evolution Timeline"));
  await waitFor(
    () => byTestId(app.container, "dream-status-strip") !== null,
    "the Dream status strip on the timeline",
  );
  const runButton = buttonByText(app.container, "立即整合");
  assert.ok(runButton !== undefined);
  await click(runButton);
  await waitFor(
    () => daemon.store.listEvolutions().length > 0,
    "the live Dream pass to create a commit",
  );
  await waitFor(
    () => app.container.textContent?.includes("空闲 Dream") === true,
    "the Dream cadence badge on the commit row",
  );
  await waitFor(
    () => buttonContainingText(app.container, "一键 Git Revert") !== undefined,
    "the Dream commit detail and its rollback action",
  );
  await click(buttonContainingText(app.container, "一键 Git Revert"));
  await waitFor(
    () => daemon.store.listEvolutions()[0]?.status === "reverted",
    "the real git revert of the Dream commit",
  );
  const evolutions = daemon.store.listEvolutions();
  assert.equal(evolutions[0]?.origin, "dream");
  assert.equal(evolutions[0]?.status, "reverted");
});

test("revoking onboarding consent discards an in-flight scan response", async (t) => {
  const { daemon, url } = await setup(t);
  let releaseScan: (() => void) | null = null;
  const scanGate = new Promise<void>((resolve) => {
    releaseScan = resolve;
  });
  const delayedFetch: typeof fetch = async (input, init) => {
    const target = String(input);
    if (target.includes("/api/onboarding/history/scan")) {
      await scanGate;
    }
    return fetch(input, init);
  };
  const api = createKuroApiClient({
    baseUrl: url,
    controlToken: daemon.controlToken,
    fetchImpl: delayedFetch,
  });
  const view = await mount(createElement(OnboardingView, { api }));
  t.after(() => view.unmount());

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
  await click(view.container.querySelector("input[data-transcript-id]"));
  await click(byTestId(view.container, "onboarding-scan"));
  // Revoke consent BEFORE the delayed scan response is allowed to return.
  await click(byTestId(view.container, "onboarding-optin-checkbox"));
  releaseScan?.();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  assert.equal(byTestId(view.container, "onboarding-preview"), null);
  assert.ok(
    view.container.textContent?.includes("已撤销同意") === true,
    "the revocation notice is shown",
  );

  // Re-enabling consent must not leave the view stuck in a loading state.
  await click(byTestId(view.container, "onboarding-optin-checkbox"));
  await waitFor(
    () =>
      (byTestId(view.container, "onboarding-discover") as HTMLButtonElement)
        .disabled === false,
    "the discover action to become usable after re-enabling consent",
  );
  await click(byTestId(view.container, "onboarding-discover"));
  await waitFor(
    () => byTestId(view.container, "onboarding-transcripts") !== null,
    "a fresh catalog after re-enabling consent",
  );
});

test("discovery requires the human control token and unlocks in context", async (t) => {
  const { daemon, url } = await setup(t);
  const api = createKuroApiClient({ baseUrl: url });
  const view = await mount(createElement(OnboardingView, { api }));
  t.after(() => view.unmount());

  await click(byTestId(view.container, "onboarding-optin-checkbox"));
  await click(byTestId(view.container, "onboarding-discover"));
  await waitFor(
    () => view.container.querySelector('input[type="password"]') !== null,
    "the in-context control-token prompt",
  );
  const input = view.container.querySelector(
    'input[type="password"]',
  ) as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    setter?.call(input, daemon.controlToken);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await click(buttonContainingText(view.container, "解锁并重试"));
  await waitFor(
    () => byTestId(view.container, "onboarding-transcripts") !== null,
    "the catalog after unlocking control",
  );
});
