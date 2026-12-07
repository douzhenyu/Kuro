import assert from "node:assert/strict";
import test from "node:test";
import { createLatestRequestGuard } from "../src/lib/latestRequest.ts";

test("only the newest request for the active scope stays current", () => {
  let activeThread: string | null = "thr_a";
  const guard = createLatestRequestGuard(() => activeThread);

  const first = guard.begin("thr_a");
  assert.equal(first(), true);

  const second = guard.begin("thr_a");
  assert.equal(first(), false);
  assert.equal(second(), true);

  // Switching threads immediately invalidates the in-flight request for thr_a.
  activeThread = "thr_b";
  assert.equal(second(), false);

  // Even switching back cannot revive an invalidated request after a new one starts.
  const third = guard.begin("thr_b");
  activeThread = "thr_a";
  assert.equal(third(), false);
  assert.equal(second(), false);
});

test("invalidate() cancels every in-flight request without changing scope", () => {
  const guard = createLatestRequestGuard(() => "thr_a");
  const req = guard.begin("thr_a");
  assert.equal(req(), true);
  guard.invalidate();
  assert.equal(req(), false);
});
