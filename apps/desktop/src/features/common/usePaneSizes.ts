import { useCallback, useEffect, useState } from "react";
export { ResizeHandle, type ResizeHandleProps } from "./ResizeHandle.tsx";

/**
 * The Workbench's three resizable panes.
 *
 * Sizes are plain pixels with a hard min/max each, so a drag can never collapse
 * the Sidebar to nothing or push the Inspector off-screen. They live in
 * `localStorage` when there is one — the Node test runner and any SSR pass have
 * no storage at all, so every read and write is guarded.
 *
 * The clamping and storage helpers here are dependency-free, so they can be
 * unit-tested directly. The drag separator itself lives in `ResizeHandle.tsx`
 * (`tsx`, because it is a component) and is re-exported here so every caller has
 * one import seam for "how big is a pane, and how do I resize it".
 */

export const SIDEBAR_RANGE = { min: 200, max: 420, fallback: 252 } as const;
export const INSPECTOR_RANGE = { min: 300, max: 760, fallback: 382 } as const;
export const TERMINAL_RANGE = { min: 160, max: 560, fallback: 280 } as const;

export const PANE_STORAGE_KEYS = {
  sidebarWidth: "kuro.sidebarWidth",
  inspectorWidth: "kuro.inspectorWidth",
  terminalHeight: "kuro.terminalHeight",
} as const;

export type PaneKey = keyof typeof PANE_STORAGE_KEYS;

export function clampSize(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** `null` outside a browser (Node tests, SSR) and when storage is blocked. */
function storage(): Storage | null {
  try {
    const scope = globalThis as { localStorage?: Storage | null };
    return scope.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Reads one persisted length, clamped, falling back on anything unexpected. */
export function readStoredSize(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const store = storage();
  if (store === null) return fallback;
  let raw: string | null = null;
  try {
    raw = store.getItem(key);
  } catch {
    return fallback;
  }
  if (raw === null) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return clampSize(parsed, min, max);
}

/** Best-effort persistence: a quota or privacy error must never break the UI. */
export function writeStoredSize(key: string, value: number): void {
  const store = storage();
  if (store === null) return;
  try {
    store.setItem(key, String(Math.round(value)));
  } catch {
    // Private mode or a full quota: the in-memory size is still correct.
  }
}

export interface PaneSizes {
  sidebarWidth: number;
  inspectorWidth: number;
  terminalHeight: number;
  setSidebarWidth(value: number): void;
  setInspectorWidth(value: number): void;
  setTerminalHeight(value: number): void;
  /** Applies a drag delta (px) to one pane, clamped and persisted. */
  nudge(pane: PaneKey, deltaPx: number): void;
}

const RANGE_BY_PANE: Record<PaneKey, { min: number; max: number }> = {
  sidebarWidth: SIDEBAR_RANGE,
  inspectorWidth: INSPECTOR_RANGE,
  terminalHeight: TERMINAL_RANGE,
};

export function usePaneSizes(): PaneSizes {
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredSize(
      PANE_STORAGE_KEYS.sidebarWidth,
      SIDEBAR_RANGE.fallback,
      SIDEBAR_RANGE.min,
      SIDEBAR_RANGE.max,
    ),
  );
  const [inspectorWidth, setInspectorWidth] = useState(() =>
    readStoredSize(
      PANE_STORAGE_KEYS.inspectorWidth,
      INSPECTOR_RANGE.fallback,
      INSPECTOR_RANGE.min,
      INSPECTOR_RANGE.max,
    ),
  );
  const [terminalHeight, setTerminalHeight] = useState(() =>
    readStoredSize(
      PANE_STORAGE_KEYS.terminalHeight,
      TERMINAL_RANGE.fallback,
      TERMINAL_RANGE.min,
      TERMINAL_RANGE.max,
    ),
  );

  useEffect(() => {
    writeStoredSize(PANE_STORAGE_KEYS.sidebarWidth, sidebarWidth);
  }, [sidebarWidth]);
  useEffect(() => {
    writeStoredSize(PANE_STORAGE_KEYS.inspectorWidth, inspectorWidth);
  }, [inspectorWidth]);
  useEffect(() => {
    writeStoredSize(PANE_STORAGE_KEYS.terminalHeight, terminalHeight);
  }, [terminalHeight]);

  const nudge = useCallback((pane: PaneKey, deltaPx: number) => {
    const range = RANGE_BY_PANE[pane];
    if (pane === "sidebarWidth") {
      setSidebarWidth((current) =>
        clampSize(current + deltaPx, range.min, range.max),
      );
      return;
    }
    if (pane === "inspectorWidth") {
      setInspectorWidth((current) =>
        clampSize(current + deltaPx, range.min, range.max),
      );
      return;
    }
    setTerminalHeight((current) => clampSize(current + deltaPx, range.min, range.max));
  }, []);

  return {
    sidebarWidth,
    inspectorWidth,
    terminalHeight,
    setSidebarWidth: (value) =>
      setSidebarWidth(clampSize(value, SIDEBAR_RANGE.min, SIDEBAR_RANGE.max)),
    setInspectorWidth: (value) =>
      setInspectorWidth(clampSize(value, INSPECTOR_RANGE.min, INSPECTOR_RANGE.max)),
    setTerminalHeight: (value) =>
      setTerminalHeight(clampSize(value, TERMINAL_RANGE.min, TERMINAL_RANGE.max)),
    nudge,
  };
}
