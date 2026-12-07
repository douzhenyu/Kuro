/**
 * Input-method (IME) guards for every keyboard surface in the Workbench.
 *
 * A Chinese/Japanese/Korean input method delivers the very same `keydown` a
 * physical keyboard does: typing `Enter` to confirm a candidate arrives as
 * `key === "Enter"`, and Safari/Chrome report `keyCode === 229` while the
 * composition is still open. Browsers also set `isComposing` on both the React
 * synthetic event and its native counterpart, but which one is populated varies
 * by engine, so both are read.
 *
 * This module is deliberately DOM-free: it accepts any object that exposes the
 * `isComposing` / `keyCode` shape (a React `KeyboardEvent`, a native
 * `KeyboardEvent`, or a test literal).
 */

/** The subset of a keyboard event that decides "is an IME composing right now?". */
export interface CompositionAwareEvent {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

/**
 * `true` while an IME candidate window owns the keystroke.
 *
 * `keyCode === 229` is the belt-and-braces signal: some engines (and every
 * engine mid-composition on Safari) only report 229 while `isComposing` is
 * still `false`.
 */
export function isImeComposing(event: CompositionAwareEvent | null | undefined): boolean {
  if (event === null || event === undefined) return false;
  if (event.isComposing === true) return true;
  if (event.nativeEvent?.isComposing === true) return true;
  if (event.keyCode === 229) return true;
  return event.nativeEvent?.keyCode === 229;
}

/**
 * `true` when a global shortcut must not run for this keydown: an IME owns the
 * key, or an inner surface already handled it (`defaultPrevented`).
 */
export function shortcutIsBlocked(
  event: (CompositionAwareEvent & { defaultPrevented?: boolean }) | null | undefined,
): boolean {
  if (event === null || event === undefined) return false;
  if (event.defaultPrevented === true) return true;
  return isImeComposing(event);
}
