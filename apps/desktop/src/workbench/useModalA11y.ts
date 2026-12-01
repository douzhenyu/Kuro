import { useEffect, useRef } from "react";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface ModalEntry {
  id: symbol;
  dialog: HTMLElement;
  focusFirst: () => void;
}

/** LIFO stack of mounted dialogs, so focus returns top-down, never behind. */
const modalStack: ModalEntry[] = [];
/**
 * The element focused before the FIRST dialog opened. Restoring it (rather than
 * a per-dialog "previous" element) keeps focus on the real trigger even when
 * intermediate triggers were detached while dialogs were stacked.
 */
let rootTrigger: HTMLElement | null = null;

function focusFirstIn(dialog: HTMLElement): void {
  const fields = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
  const first =
    fields.find((element) =>
      ["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName),
    ) ??
    fields[0] ??
    dialog;
  first.focus();
}

/**
 * The thin wrapper around Radix Dialog's focus scope that owns STACK focus
 * restoration. Radix handles `aria-modal`, Escape, and Tab trapping; this hook
 * records the original root trigger, moves focus into the newly topmost dialog
 * when one closes, and restores the root trigger only when the last dialog
 * closes (and only if it is still connected).
 */
export function useModalA11y() {
  const ref = useRef<HTMLDivElement>(null);
  const idRef = useRef<symbol>(Symbol("kuro-modal"));

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    const id = idRef.current;
    if (modalStack.length === 0) {
      rootTrigger =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    }
    const entry: ModalEntry = {
      id,
      dialog,
      focusFirst: () => focusFirstIn(dialog),
    };
    modalStack.push(entry);
    focusFirstIn(dialog);

    return () => {
      const index = modalStack.findIndex((candidate) => candidate.id === id);
      if (index !== -1) modalStack.splice(index, 1);
      const top = modalStack[modalStack.length - 1];
      if (top !== undefined) {
        // Closing the topmost (or a background) dialog returns focus into the
        // newly topmost dialog, never behind the overlay.
        top.focusFirst();
        return;
      }
      const trigger = rootTrigger;
      rootTrigger = null;
      if (trigger !== null && trigger.isConnected) {
        trigger.focus();
      } else {
        (document.body as HTMLElement | null)?.focus?.();
      }
    };
  }, []);

  return ref;
}
