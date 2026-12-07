import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { App } from "../src/App.tsx";
import { ShellErrorBanner } from "../src/features/common/ShellErrorBanner.tsx";
import { createKuroApiClient } from "../src/client/api.ts";
import { resolveHostBridge } from "../src/client/hostBridge.ts";
import { createKuroWsClient } from "../src/client/wsClient.ts";

/**
 * A shell that cannot supervise its Daemon must SAY so (`control-plane.md` §8.1).
 *
 * Static rendering keeps this test free of effects: the banner is part of the
 * shell's first paint, so it must be present before any polling would run.
 */
const offlineApi = createKuroApiClient({
  baseUrl: "http://127.0.0.1:9",
  fetchImpl: (async () => {
    throw new Error("daemon is not running");
  }) as unknown as typeof fetch,
});
const offlineWs = createKuroWsClient({ baseUrl: "http://127.0.0.1:9" });
const browserBridge = resolveHostBridge({ isShell: () => false });

function render(shellError: string | null): string {
  return renderToStaticMarkup(
    createElement(App, {
      api: offlineApi,
      ws: offlineWs,
      bridge: browserBridge,
      shellError,
    }),
  );
}

test("the shell startup error is rendered inside the app shell", () => {
  const message =
    "Kuro Daemon entry not found: dist-electron/daemon/main.mjs (run `pnpm stage:daemon`)";
  const markup = render(message);
  assert.match(markup, /role="alert"/);
  assert.match(markup, /data-testid="shell-error"/);
  assert.match(markup, /Kuro Daemon 未启动/);
  assert.ok(
    markup.includes(message),
    "the real shell error must be shown verbatim",
  );
});

test("no banner is rendered when the shell started its Daemon", () => {
  const markup = render(null);
  assert.equal(markup.includes('data-testid="shell-error"'), false);
});

test("the app still renders its three panes and empty state around the banner", () => {
  const markup = render("boom");
  // Sidebar, workspace empty state, and the settings trigger all survive.
  assert.match(markup, /Kuro/);
  assert.match(markup, /workbench/);
  assert.match(markup, /Kuro 统一 Agent 控制面/);
});

test("the banner is a standalone, accessible alert", () => {
  const markup = renderToStaticMarkup(
    createElement(ShellErrorBanner, { message: "boom" }),
  );
  assert.match(markup, /role="alert"/);
  assert.match(markup, />boom</);
});
