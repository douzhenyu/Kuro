import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { App } from "../src/App.tsx";
import { ShellErrorBanner } from "../src/components/ShellErrorBanner.tsx";
import { createKuroApiClient } from "../src/lib/api.ts";

/**
 * A native shell that cannot supervise its Daemon must SAY so (ADR-0014).
 *
 * Static rendering keeps this test free of effects: the banner is part of the
 * shell's first paint, so it must be present before any polling would run.
 */
const offlineClient = createKuroApiClient({
  baseUrl: "http://127.0.0.1:9",
  fetchImpl: (async () => {
    throw new Error("daemon is not running");
  }) as unknown as typeof fetch,
});

test("the shell startup error is rendered inside the app shell", () => {
  const message =
    "Kuro Daemon bundle not found. The packaged app must ship `daemon/main.mjs`";
  const markup = renderToStaticMarkup(
    createElement(App, { api: offlineClient, shellError: message }),
  );
  assert.match(markup, /role="alert"/);
  assert.match(markup, /data-testid="shell-error"/);
  assert.match(markup, /Kuro Daemon 未启动/);
  assert.ok(markup.includes(message), "the real shell error must be shown verbatim");
});

test("no banner is rendered when the shell started its Daemon", () => {
  const markup = renderToStaticMarkup(
    createElement(App, { api: offlineClient, shellError: null }),
  );
  assert.equal(markup.includes('data-testid="shell-error"'), false);
});

test("the banner is a standalone, accessible alert", () => {
  const markup = renderToStaticMarkup(
    createElement(ShellErrorBanner, { message: "boom" }),
  );
  assert.match(markup, /role="alert"/);
  assert.match(markup, />boom</);
});
