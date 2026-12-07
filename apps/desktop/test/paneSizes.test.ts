import assert from "node:assert/strict";
import test from "node:test";
import {
  clampSidePanesForViewport,
  INSPECTOR_RANGE,
  MIN_CENTER_WIDTH,
  SIDEBAR_RANGE,
} from "../src/features/common/usePaneSizes.ts";

/**
 * The three-pane layout must never starve the Timeline (B#P2-6).
 *
 * These tests pin the arithmetic only — the hook itself is a thin wrapper over
 * `clampSidePanesForViewport`, so a real viewport width is all the coverage the
 * layout rule needs.
 */

test("a wide window leaves both side panes exactly as they were", () => {
  assert.deepEqual(clampSidePanesForViewport(420, 760, 1600, true), {
    sidebarWidth: 420,
    inspectorWidth: 760,
  });
});

test("a 1,024 px window keeps at least 360 px for the center pane", () => {
  const clamped = clampSidePanesForViewport(420, 760, 1024, true);
  assert.ok(clamped.sidebarWidth + clamped.inspectorWidth <= 1024 - MIN_CENTER_WIDTH);
  assert.equal(clamped.sidebarWidth, SIDEBAR_RANGE.min);
  assert.equal(clamped.inspectorWidth, 1024 - MIN_CENTER_WIDTH - SIDEBAR_RANGE.min);

  const small = clampSidePanesForViewport(252, 382, 1024, true);
  assert.ok(small.sidebarWidth + small.inspectorWidth <= 1024 - MIN_CENTER_WIDTH);
});

test("the Inspector gives ground before the Sidebar does", () => {
  // 900 - 360 = 540 available; the Sidebar keeps its floor, the Inspector shrinks.
  const clamped = clampSidePanesForViewport(420, 760, 900, true);
  assert.equal(clamped.sidebarWidth, SIDEBAR_RANGE.min);
  assert.equal(clamped.inspectorWidth, 540 - SIDEBAR_RANGE.min);
});

test("a closed Inspector frees its width entirely", () => {
  assert.deepEqual(clampSidePanesForViewport(420, 760, 1024, false), {
    sidebarWidth: 420,
    inspectorWidth: 0,
  });
});

test("both panes shrink below their floors rather than crowd out the center", () => {
  const clamped = clampSidePanesForViewport(420, 760, 700, true);
  assert.equal(clamped.sidebarWidth + clamped.inspectorWidth, 700 - MIN_CENTER_WIDTH);
});

test("an unreasonable width never yields negative panes", () => {
  const clamped = clampSidePanesForViewport(420, 760, 100, true);
  assert.ok(clamped.sidebarWidth >= 0);
  assert.ok(clamped.inspectorWidth >= 0);
  assert.ok(clamped.sidebarWidth + clamped.inspectorWidth <= 100);
});

test("stored extremes are clamped into their own ranges first", () => {
  const clamped = clampSidePanesForViewport(9_999, 9_999, 2_000, true);
  assert.equal(clamped.sidebarWidth, SIDEBAR_RANGE.max);
  assert.equal(clamped.inspectorWidth, INSPECTOR_RANGE.max);
});
