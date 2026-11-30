import type { HarnessAdapter, HarnessId } from "@kuro/core";

/** Resolves the adapter for an Agent's bound Harness. */
export class HarnessAdapterRegistry {
  private readonly adapters = new Map<HarnessId, HarnessAdapter>();

  constructor(adapters: readonly HarnessAdapter[]) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.descriptor.id, adapter);
    }
  }

  find(harnessId: HarnessId): HarnessAdapter | null {
    return this.adapters.get(harnessId) ?? null;
  }
}
