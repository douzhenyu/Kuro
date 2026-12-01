import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * The dev server is a pass-through: it must never read the Daemon's control
 * token nor forge an `Authorization` header for a caller. Human authority is
 * supplied by the trusted local client (or the user's in-session unlock), never
 * by anyone who can reach the Vite port.
 */
test("the Vite dev proxy never injects human control authorization", () => {
  const source = readFileSync(
    new URL("../vite.config.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /authorization/i);
  assert.doesNotMatch(source, /setHeader/i);
  assert.doesNotMatch(source, /control[._-]?token/i);
  assert.doesNotMatch(source, /KURO_CONTROL_TOKEN/i);
  assert.doesNotMatch(source, /readFileSync/);
  // The proxy itself still exists as a plain pass-through.
  assert.match(source, /"\/api"/);
  assert.match(source, /"\/health"/);
});
