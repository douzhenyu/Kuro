import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_DRAFT,
  clearSubmittedDraft,
  deliveryModeFor,
  draftFor,
  setDraftMessage,
  setDraftMode,
  type ComposerDrafts,
} from "../src/features/thread/composer/drafts.ts";

/**
 * Per-Thread Composer drafts (B#7).
 *
 * The Composer is one component across every Thread, so a draft leak here means
 * Thread B receives Thread A's text — or, worse, A's `"interrupt"` intent.
 */

test("an unseen Thread starts empty and queued", () => {
  assert.deepEqual(draftFor({}, "thr_a"), EMPTY_DRAFT);
  assert.deepEqual(draftFor({}, "thr_a"), { message: "", mode: "queue" });
});

test("each Thread keeps its own text", () => {
  let drafts: ComposerDrafts = {};
  drafts = setDraftMessage(drafts, "thr_a", "draft for A");
  drafts = setDraftMessage(drafts, "thr_b", "draft for B");
  assert.equal(draftFor(drafts, "thr_a").message, "draft for A");
  assert.equal(draftFor(drafts, "thr_b").message, "draft for B");
  assert.equal(draftFor(drafts, "thr_c").message, "");
});

test("a retained interrupt mode never leaks into another Thread", () => {
  let drafts: ComposerDrafts = {};
  drafts = setDraftMode(drafts, "thr_a", "interrupt");
  assert.equal(draftFor(drafts, "thr_a").mode, "interrupt");
  assert.equal(draftFor(drafts, "thr_b").mode, "queue");
  // Switching back preserves A's intent, which is exactly the point.
  assert.equal(draftFor(drafts, "thr_a").mode, "interrupt");
});

test("clearing only touches a draft that still holds the submitted text", () => {
  const drafts = setDraftMessage({}, "thr_a", "hello");
  assert.equal(clearSubmittedDraft(drafts, "thr_a", "something else"), drafts);
  assert.equal(clearSubmittedDraft(drafts, "thr_missing", "hello"), drafts);

  const cleared = clearSubmittedDraft(drafts, "thr_a", "hello");
  assert.equal(draftFor(cleared, "thr_a").message, "");
});

test("text typed while a send is in flight survives the clear attempt", () => {
  const submitted = setDraftMessage({}, "thr_a", "first");
  const typedMore = setDraftMessage(submitted, "thr_a", "first and a follow-up");
  const result = clearSubmittedDraft(typedMore, "thr_a", "first");
  assert.equal(draftFor(result, "thr_a").message, "first and a follow-up");
});

test("delivery mode only interrupts a running Thread", () => {
  assert.equal(deliveryModeFor({ state: "running" }, "interrupt"), "interrupt");
  assert.equal(deliveryModeFor({ state: "idle" }, "interrupt"), "queue");
  assert.equal(deliveryModeFor({ state: "waiting" }, "queue"), "queue");
});

test("writing the same value returns the same record, so React can skip it", () => {
  const drafts = setDraftMessage({}, "thr_a", "same");
  assert.equal(setDraftMessage(drafts, "thr_a", "same"), drafts);
  assert.equal(setDraftMode(drafts, "thr_a", "queue"), drafts);
});
