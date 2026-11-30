import type { MissionEvent } from "@kuro/core";

export type MissionEventListener = (event: MissionEvent) => void;

/**
 * In-process fan-out from the authoritative store to live SSE clients. Persisted
 * SQLite events remain the source of truth; this bus only accelerates delivery.
 */
export class MissionEventBus {
  private readonly listeners = new Map<string, Set<MissionEventListener>>();

  subscribe(missionId: string, listener: MissionEventListener): () => void {
    const existing = this.listeners.get(missionId) ?? new Set();
    existing.add(listener);
    this.listeners.set(missionId, existing);
    return () => {
      const current = this.listeners.get(missionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(missionId);
    };
  }

  publish(event: MissionEvent): void {
    const listeners = this.listeners.get(event.missionId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A broken SSE client must never break Mission execution.
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
