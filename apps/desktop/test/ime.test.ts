import assert from "node:assert/strict";
import test from "node:test";
import { isImeComposing, shortcutIsBlocked } from "../src/lib/ime.ts";

/**
 * Chinese/Japanese input methods (B#9).
 *
 * A candidate confirmation reaches the app as a plain `Enter` keydown, so the
 * guard has to recognise BOTH signals every engine uses: the `isComposing` flag
 * (on the synthetic event or its native counterpart) and the legacy
 * `keyCode === 229`.
 */

test("a native composition flag is honoured", () => {
  assert.equal(isImeComposing({ isComposing: true }), true);
  assert.equal(isImeComposing({ isComposing: false }), false);
});

test("a React-style nativeEvent composition flag is honoured", () => {
  assert.equal(isImeComposing({ isComposing: false, nativeEvent: { isComposing: true } }), true);
  assert.equal(isImeComposing({ nativeEvent: { isComposing: false } }), false);
});

test("keyCode 229 marks a composition on either event shape", () => {
  assert.equal(isImeComposing({ keyCode: 229 }), true);
  assert.equal(isImeComposing({ keyCode: 229, isComposing: false }), true);
  assert.equal(isImeComposing({ nativeEvent: { keyCode: 229 } }), true);
  assert.equal(isImeComposing({ keyCode: 13 }), false);
});

test("a missing event is never a composition", () => {
  assert.equal(isImeComposing(undefined), false);
  assert.equal(isImeComposing(null), false);
  assert.equal(isImeComposing({}), false);
});

test("a global shortcut yields to an IME or an already-handled key", () => {
  assert.equal(shortcutIsBlocked({ isComposing: true }), true);
  assert.equal(shortcutIsBlocked({ keyCode: 229 }), true);
  assert.equal(shortcutIsBlocked({ defaultPrevented: true }), true);
  assert.equal(shortcutIsBlocked({ defaultPrevented: false }), false);
  assert.equal(shortcutIsBlocked(undefined), false);
});
