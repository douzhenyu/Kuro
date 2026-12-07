import type {
  CheckpointRecord,
  PermissionRequestView,
  ProjectRecord,
  RealtimeEventType,
  SubtaskOutcome,
  SubtaskRecord,
  ThreadDetail,
  ThreadRecord,
  TimelineItemKind,
  TimelineItemPayload,
  TimelineItemRecord,
} from "@kuro/core";

/**
 * The Workbench's deterministic state projection (`control-plane.md` §6.2).
 *
 * Pure and browser-free: every function returns a NEW state and never mutates
 * its input, so the same reducer runs in the app, in a headless client, and in
 * `node --test`. The Daemon's append-only event log is the only source of
 * truth; `afterSeq` replay plus these functions is what makes a refresh or a
 * sleep/wake seamless.
 */

export interface WorkbenchState {
  projects: ProjectRecord[];
  threads: Record<string, ThreadRecord>;
  /** Display order (newest activity first). */
  threadOrder: string[];
  details: Record<string, ThreadDetail>;
  /**
   * Bumped on `workspace.diff_changed` / `workspace.checkpoint_created` so the
   * Inspector refetches without the daemon pushing whole diffs.
   */
  diffRevisionByThread: Record<string, number>;
  /** The newest event `seq` folded into this state. */
  lastSeq: number;
}

/** One `event` frame from `/ws`, exactly as `server.ts` sends it. */
export interface RealtimeEventInput {
  seq: number;
  threadId: string | null;
  eventType: RealtimeEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export function createInitialWorkbenchState(): WorkbenchState {
  return {
    projects: [],
    threads: {},
    threadOrder: [],
    details: {},
    diffRevisionByThread: {},
    lastSeq: 0,
  };
}

/* ------------------------------------------------------------------ reads */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sortThreads(threads: readonly ThreadRecord[]): ThreadRecord[] {
  return [...threads].sort((left, right) => {
    if (left.updatedAt === right.updatedAt) return left.id.localeCompare(right.id);
    return left.updatedAt < right.updatedAt ? 1 : -1;
  });
}

function isThread(value: unknown): value is ThreadRecord {
  const record = asRecord(value);
  return record !== null && asString(record.id) !== null && asString(record.projectId) !== null;
}

function upsertThread(
  state: WorkbenchState,
  thread: ThreadRecord,
): WorkbenchState {
  const threads = { ...state.threads, [thread.id]: thread };
  const detail = state.details[thread.id];
  return {
    ...state,
    threads,
    threadOrder: sortThreads(Object.values(threads)).map((entry) => entry.id),
    details:
      detail === undefined
        ? state.details
        : { ...state.details, [thread.id]: { ...detail, thread } },
  };
}

/* --------------------------------------------------------------- hydration */

/** Replaces the project registry and the thread list after an HTTP snapshot. */
export function hydrateProjectsAndThreads(
  state: WorkbenchState,
  projects: ProjectRecord[],
  threads: ThreadRecord[],
): WorkbenchState {
  const byId: Record<string, ThreadRecord> = {};
  for (const thread of threads) byId[thread.id] = thread;
  return {
    ...state,
    projects,
    threads: byId,
    threadOrder: sortThreads(threads).map((thread) => thread.id),
  };
}

/** Folds one `GET /api/threads/:id` answer into the state. */
export function hydrateThreadDetail(
  state: WorkbenchState,
  detail: ThreadDetail,
): WorkbenchState {
  const withThread = upsertThread(state, detail.thread);
  return {
    ...withThread,
    details: { ...withThread.details, [detail.thread.id]: detail },
  };
}

/* ----------------------------------------------------------------- reducer */

function withDetail(
  state: WorkbenchState,
  threadId: string,
  update: (detail: ThreadDetail) => ThreadDetail,
): WorkbenchState {
  const detail = state.details[threadId];
  if (detail === undefined) return state;
  return {
    ...state,
    details: { ...state.details, [threadId]: update(detail) },
  };
}

function bumpDiffRevision(state: WorkbenchState, threadId: string): WorkbenchState {
  return {
    ...state,
    diffRevisionByThread: {
      ...state.diffRevisionByThread,
      [threadId]: (state.diffRevisionByThread[threadId] ?? 0) + 1,
    },
  };
}

function sortItems(items: readonly TimelineItemRecord[]): TimelineItemRecord[] {
  return [...items].sort((left, right) => left.seq - right.seq);
}

function appendItem(
  detail: ThreadDetail,
  item: TimelineItemRecord,
): ThreadDetail {
  if (detail.items.some((existing) => existing.id === item.id)) return detail;
  return { ...detail, items: sortItems([...detail.items, item]) };
}

function updateItem(
  detail: ThreadDetail,
  itemId: string,
  update: (item: TimelineItemRecord) => TimelineItemRecord,
): ThreadDetail {
  let matched = false;
  const items = detail.items.map((item) => {
    if (item.id !== itemId) return item;
    matched = true;
    return update(item);
  });
  return matched ? { ...detail, items } : detail;
}

function itemFromEvent(
  event: RealtimeEventInput,
  threadId: string,
): TimelineItemRecord | null {
  const itemId = asString(event.payload["itemId"]);
  const kind = asString(event.payload["kind"]) as TimelineItemKind | null;
  const seq = asNumber(event.payload["seq"]);
  if (itemId === null || kind === null || seq === null) return null;
  const payload = asRecord(event.payload["payload"]);
  if (payload === null) return null;
  return {
    id: itemId,
    threadId,
    turnId: asString(event.payload["turnId"]),
    seq,
    kind,
    payload: payload as unknown as TimelineItemPayload,
    createdAt: event.createdAt,
    updatedAt: event.createdAt,
  };
}

function applyTimelineEvent(
  state: WorkbenchState,
  event: RealtimeEventInput,
  threadId: string,
): WorkbenchState {
  if (event.eventType === "timeline.item_added") {
    const item = itemFromEvent(event, threadId);
    if (item === null) return state;
    return withDetail(state, threadId, (detail) => appendItem(detail, item));
  }
  if (event.eventType === "timeline.item_delta") {
    const itemId = asString(event.payload["itemId"]);
    const delta = event.payload["delta"];
    if (itemId === null || typeof delta !== "string") return state;
    return withDetail(state, threadId, (detail) =>
      updateItem(detail, itemId, (item) => {
        if (item.kind !== "assistant_text") return item;
        const current = item.payload as { text?: unknown };
        const text = typeof current.text === "string" ? current.text : "";
        return {
          ...item,
          payload: { ...item.payload, text: text + delta } as TimelineItemPayload,
          updatedAt: event.createdAt,
        };
      }),
    );
  }
  // timeline.item_updated
  const itemId = asString(event.payload["itemId"]);
  const payload = asRecord(event.payload["payload"]);
  if (itemId === null || payload === null) return state;
  return withDetail(state, threadId, (detail) =>
    updateItem(detail, itemId, (item) => ({
      ...item,
      payload: payload as unknown as TimelineItemPayload,
      updatedAt: event.createdAt,
    })),
  );
}

function permissionFromRequested(
  event: RealtimeEventInput,
  threadId: string,
): PermissionRequestView | null {
  const requestId = asString(event.payload["requestId"]);
  if (requestId === null) return null;
  return {
    id: requestId,
    threadId,
    turnId: asString(event.payload["turnId"]),
    kind: asString(event.payload["kind"]) ?? "unknown",
    action: asString(event.payload["action"]) ?? "",
    reason: asString(event.payload["reason"]) ?? "",
    state: "pending",
    decisionNote: null,
    createdAt: event.createdAt,
    decidedAt: null,
  };
}

function applyPermissionEvent(
  state: WorkbenchState,
  event: RealtimeEventInput,
  threadId: string,
): WorkbenchState {
  const requestId = asString(event.payload["requestId"]);
  if (requestId === null) return state;

  if (event.eventType === "permission.requested") {
    const requested = permissionFromRequested(event, threadId);
    if (requested === null) return state;
    return withDetail(state, threadId, (detail) => ({
      ...detail,
      pendingPermissions: detail.pendingPermissions.some(
        (entry) => entry.id === requestId,
      )
        ? detail.pendingPermissions
        : [...detail.pendingPermissions, requested],
      items: detail.items.map((item) => {
        if (item.kind !== "permission") return item;
        const payload = item.payload as { requestId?: unknown };
        return payload.requestId === requestId
          ? { ...item, payload: { ...item.payload, state: "pending" } as TimelineItemPayload }
          : item;
      }),
    }));
  }

  // permission.decided
  const stateValue = asString(event.payload["state"]);
  const decisionState =
    stateValue === "allowed" || stateValue === "denied" || stateValue === "expired"
      ? stateValue
      : asString(event.payload["decision"]) === "allow"
        ? "allowed"
        : "denied";
  const note = asString(event.payload["note"]);
  return withDetail(state, threadId, (detail) => ({
    ...detail,
    pendingPermissions: detail.pendingPermissions.filter(
      (entry) => entry.id !== requestId,
    ),
    items: detail.items.map((item) => {
      if (item.kind !== "permission") return item;
      const payload = item.payload as { requestId?: unknown };
      if (payload.requestId !== requestId) return item;
      return {
        ...item,
        payload: {
          ...item.payload,
          state: decisionState,
          decisionNote: note,
        } as TimelineItemPayload,
        updatedAt: event.createdAt,
      };
    }),
  }));
}

function applySubtaskUpdated(
  state: WorkbenchState,
  event: RealtimeEventInput,
  threadId: string,
): WorkbenchState {
  const subtaskId = asString(event.payload["subtaskId"]);
  if (subtaskId === null) return state;
  return withDetail(state, threadId, (detail) => {
    const existing = detail.subtasks.find((entry) => entry.id === subtaskId);
    const summary = asString(event.payload["summary"]);
    const commit = asString(event.payload["commit"]);
    const outcome: SubtaskOutcome | null =
      summary === null && commit === null
        ? (existing?.outcome ?? null)
        : {
            summary: summary ?? existing?.outcome?.summary ?? "",
            artifacts: existing?.outcome?.artifacts ?? [],
            decisions: existing?.outcome?.decisions ?? [],
            rejected: existing?.outcome?.rejected ?? [],
            commit,
          };
    const updated: SubtaskRecord = {
      id: subtaskId,
      batchId: asString(event.payload["batchId"]) ?? existing?.batchId ?? "",
      threadId,
      idempotencyKey: existing?.idempotencyKey ?? null,
      agentLabel:
        asString(event.payload["agentLabel"]) ?? existing?.agentLabel ?? "sub-agent",
      harnessId: existing?.harnessId ?? "claude",
      objective: existing?.objective ?? "",
      writeScope: existing?.writeScope ?? [],
      runVerify: existing?.runVerify ?? false,
      state:
        (asString(event.payload["state"]) as SubtaskRecord["state"] | null) ??
        existing?.state ??
        "running",
      outcome,
      error: asString(event.payload["error"]) ?? existing?.error ?? null,
      createdAt: existing?.createdAt ?? event.createdAt,
      finishedAt: existing?.finishedAt ?? null,
    };
    return {
      ...detail,
      subtasks: existing === undefined
        ? [...detail.subtasks, updated]
        : detail.subtasks.map((entry) => (entry.id === subtaskId ? updated : entry)),
    };
  });
}

/**
 * Folds one realtime event into the state. Handles all 11
 * `RealtimeEventType` variants; an event for a Thread whose detail is not yet
 * hydrated is simply ignored (the HTTP snapshot will carry it).
 */
export function applyRealtimeEvent(
  state: WorkbenchState,
  event: RealtimeEventInput,
): WorkbenchState {
  const withSeq: WorkbenchState = {
    ...state,
    lastSeq: Math.max(state.lastSeq, event.seq),
  };
  const threadId = event.threadId;
  if (threadId === null) return withSeq;

  switch (event.eventType) {
    case "thread.created":
    case "thread.updated": {
      const thread = event.payload["thread"];
      return isThread(thread) ? upsertThread(withSeq, thread) : withSeq;
    }
    case "thread.deleted": {
      const target = asString(event.payload["threadId"]) ?? threadId;
      const threads = { ...withSeq.threads };
      const details = { ...withSeq.details };
      const diffRevisionByThread = { ...withSeq.diffRevisionByThread };
      delete threads[target];
      delete details[target];
      delete diffRevisionByThread[target];
      return {
        ...withSeq,
        threads,
        details,
        diffRevisionByThread,
        threadOrder: withSeq.threadOrder.filter((id) => id !== target),
      };
    }
    case "timeline.item_added":
    case "timeline.item_delta":
    case "timeline.item_updated":
      return applyTimelineEvent(withSeq, event, threadId);
    case "permission.requested":
    case "permission.decided":
      return applyPermissionEvent(withSeq, event, threadId);
    case "workspace.diff_changed":
      return bumpDiffRevision(withSeq, threadId);
    case "workspace.checkpoint_created": {
      const checkpoint = asRecord(event.payload["checkpoint"]);
      const bumped = bumpDiffRevision(withSeq, threadId);
      if (checkpoint === null) return bumped;
      return withDetail(bumped, threadId, (detail) => ({
        ...detail,
        checkpoints: detail.checkpoints.some(
          (entry) => entry.id === checkpoint["id"],
        )
          ? detail.checkpoints
          : [...detail.checkpoints, checkpoint as unknown as CheckpointRecord],
      }));
    }
    case "subtask.updated":
      return applySubtaskUpdated(withSeq, event, threadId);
    default:
      return withSeq;
  }
}
