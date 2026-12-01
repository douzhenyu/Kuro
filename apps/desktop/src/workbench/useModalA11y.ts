import { useEffect, useRef } from "react";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A LIFO stack of mounted modals. Only the topmost modal may react to Escape or
 * trap Tab, so two simultaneously mounted dialogs never fight over the keyboard
 * or close each other.
 */
const modalStack: symbol[] = [];

/**
 * Modal focus management for a dialog that is mounted while open: focus moves
 * into the dialog, Tab/Shift+Tab stay inside it, Escape closes it, and focus
 * returns to the element that opened it. A dialog must never leave a keyboard
 * user stranded behind the overlay.
 */
export function useModalA11y(onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const idRef = useRef<symbol>(Symbol("kuro-modal"));
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const id = idRef.current;
    modalStack.push(id);
    const isTopmost = (): boolean =>
      modalStack[modalStack.length - 1] === id;
    const dialog = ref.current;
    if (dialog === null) return;
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const focusables = (): HTMLElement[] =>
      [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
    // Prefer the first form field so the user can type immediately; the close
    // button is still reachable with Shift+Tab.
    const fields = focusables();
    const first =
      fields.find((element) =>
        ["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName),
      ) ??
      fields[0] ??
      dialog;
    first.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isTopmost()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const elements = focusables();
      if (elements.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const active = document.activeElement;
      const index = elements.findIndex((element) => element === active);
      const nextIndex = event.shiftKey ? index - 1 : index + 1;
      const wrapped = (nextIndex + elements.length) % elements.length;
      if (
        index === -1 ||
        (event.shiftKey && index === 0) ||
        (!event.shiftKey && index === elements.length - 1)
      ) {
        event.preventDefault();
        elements[wrapped]?.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      const index = modalStack.indexOf(id);
      if (index !== -1) modalStack.splice(index, 1);
      // Only restore focus when the LAST modal closes: a background modal's
      // cleanup must never steal focus from the modal still on top.
      if (modalStack.length === 0) previous?.focus();
    };
  }, []);

  return ref;
}
