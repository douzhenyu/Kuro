import type { MissionEventType } from "@kuro/core";
import type { MissionEventBus } from "../eventBus.ts";
import type { RuntimeStore } from "../store.ts";

/**
 * Runs `apply` in one immediate SQLite transaction and publishes the events it
 * appended only after the commit, so the SSE stream never observes state a
 * rollback erased (ADR-0009).
 */
export function commitMissionEvents<T>(
  store: RuntimeStore,
  bus: MissionEventBus,
  missionId: string,
  apply: (
    append: (type: MissionEventType, payload: Record<string, unknown>) => void,
  ) => T,
): T {
  const { result, events } = store.withTransaction(() => {
    const appended: ReturnType<RuntimeStore["appendEvent"]>[] = [];
    const value = apply((type, payload) => {
      appended.push(store.appendEvent({ missionId, type, payload }));
    });
    return { result: value, events: appended };
  });
  for (const event of events) bus.publish(event);
  return result;
}
