import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * The Vite config is the browser dev/preview transport (`control-plane.md` §6).
 *
 * Two things must never regress: (1) the proxy is a pure pass-through that
 * never reads the Daemon's control token or forges an `Authorization` header —
 * human authority comes from the trusted local client, never from anyone who
 * can reach the Vite port; (2) `/ws` is proxied with `ws: true` in BOTH dev and
 * preview, because the Workbench holds exactly one realtime connection.
 */
const source = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");

test("the renderer is loaded from a relative base so Electron loadFile works", () => {
  assert.match(source, /base:\s*"\.\/"/);
});

test("the Vite dev and preview proxies are plain pass-throughs", () => {
  assert.doesNotMatch(source, /authorization/i);
  assert.doesNotMatch(source, /setHeader/i);
  assert.doesNotMatch(source, /control[._-]?token/i);
  assert.doesNotMatch(source, /KURO_CONTROL_TOKEN/i);
  assert.doesNotMatch(source, /readFileSync/);

  assert.match(source, /"\/api"/);
  assert.match(source, /"\/health"/);
  assert.match(source, /preview:\s*\{/);
  const previewBlock = source.slice(source.indexOf("preview:"));
  assert.match(previewBlock, /port:\s*1420/);
  assert.match(previewBlock, /strictPort:\s*true/);
  assert.match(previewBlock, /"\/api"\s*:\s*\{\s*target:/);
  assert.doesNotMatch(previewBlock, /authorization/i);
});

test("both proxies forward /ws as a WebSocket", () => {
  const wsBlocks = source.match(/"\/ws"\s*:\s*\{[^}]*\}/g) ?? [];
  assert.equal(wsBlocks.length, 2, "dev and preview must both proxy /ws");
  for (const block of wsBlocks) {
    assert.match(block, /target:\s*"http:\/\/127\.0\.0\.1:4317"/);
    assert.match(block, /ws:\s*true/);
    assert.match(block, /changeOrigin:\s*false/);
  }
});

test("xterm stays in its own chunk", () => {
  assert.match(
    source,
    /manualChunks:\s*\{[\s\S]*xterm:\s*\["@xterm\/xterm",\s*"@xterm\/addon-fit"\]/,
  );
});
