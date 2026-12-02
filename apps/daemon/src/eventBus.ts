import type { EvolutionEvent, MissionEvent } from "@kuro/core";

export type MissionEventListener = (event: MissionEvent) => void;

/**
 * In-process fan-out from the authoritative store to live SSE clients. Persisted
 * SQLite events remain the source of truth; this bus only accelerates delivery.
 */
export class MissionEventBus {
  private readonly listeners = new Map<string, Set<MissionEventListener>>();
  private readonly globalListeners = new Set<MissionEventListener>();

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

  /**
   * Observes EVERY Mission event, regardless of which Mission it belongs to.
   * Post-Mission reflection lives here: a terminal `mission.completed` is the
   * only trigger, and it is published from every completion path (a Leader
   * turn, the delivery boundary, and the acceptance merge).
   */
  subscribeAll(listener: MissionEventListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  publish(event: MissionEvent): void {
    const listeners = this.listeners.get(event.missionId);
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // A broken SSE client must never break Mission execution.
        }
      }
    }
    for (const listener of [...this.globalListeners]) {
      try {
        listener(event);
      } catch {
        // A subscriber failure must never break Mission execution.
      }
    }
  }

  clear(): void {
    this.listeners.clear();
    this.globalListeners.clear();
  }
}

export type EvolutionEventListener = (event: EvolutionEvent) => void;

/**
 * In-process fan-out of `Evolution` timeline events to live Desktop clients.
 * Persisted SQLite Evolution rows remain the source of truth; this bus only
 * delivers the quiet micro-notice (applied / reverted) without polling.
 */
export class EvolutionEventBus {
  private readonly listeners = new Set<EvolutionEventListener>();

  subscribe(listener: EvolutionEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(event: EvolutionEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A broken client must never break the Evolution itself.
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
