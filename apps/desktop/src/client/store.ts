import { HARNESS_IDS, SUBTASK_STATES } from "@kuro/core";
import type {
  CheckpointRecord,
  HarnessId,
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

/**
 * Replaces the project registry and the thread list after an HTTP snapshot.
 *
 * A snapshot is authoritative: a Thread that is no longer in the list is gone,
 * so its cached detail and diff revision are dropped instead of lingering as a
 * ghost the Sidebar can never reach again (B#2).
 */
export function hydrateProjectsAndThreads(
  state: WorkbenchState,
  projects: ProjectRecord[],
  threads: ThreadRecord[],
): WorkbenchState {
  const byId: Record<string, ThreadRecord> = {};
  for (const thread of threads) byId[thread.id] = thread;
  const prune = <T>(entries: Record<string, T>): Record<string, T> => {
    const kept: Record<string, T> = {};
    let dropped = false;
    for (const [id, value] of Object.entries(entries)) {
      if (byId[id] !== undefined) kept[id] = value;
      else dropped = true;
    }
    return dropped ? kept : entries;
  };
  return {
    ...state,
    projects,
    threads: byId,
    threadOrder: sortThreads(threads).map((thread) => thread.id),
    details: prune(state.details),
    diffRevisionByThread: prune(state.diffRevisionByThread),
  };
}

interface StreamingPayload {
  text?: unknown;
  streaming?: unknown;
}

/**
 * Merges one snapshot item into the live item it may be racing.
 *
 * A detail reload that was issued before a WebSocket delta (or finalization)
 * landed answers with a SHORTER, still-streaming `assistant_text` than this
 * client already holds. A finalized snapshot (`streaming !== true`) is always
 * authoritative; while the snapshot is still streaming, a longer live item wins
 * and keeps its own `streaming` flag (so a late streaming snapshot can never
 * revert a completed answer back to a spinning truncated prefix).
 */
function mergeStreamingItem(
  live: TimelineItemRecord,
  snapshot: TimelineItemRecord,
): TimelineItemRecord {
  if (live.kind !== "assistant_text" || snapshot.kind !== "assistant_text") {
    return snapshot;
  }
  const livePayload = live.payload as StreamingPayload;
  const snapshotPayload = snapshot.payload as StreamingPayload;
  if (snapshotPayload.streaming !== true) {
    return snapshot;
  }
  const liveText = typeof livePayload.text === "string" ? livePayload.text : "";
  const snapshotText =
    typeof snapshotPayload.text === "string" ? snapshotPayload.text : "";
  if (liveText.length <= snapshotText.length) return snapshot;
  return {
    ...snapshot,
    payload: {
      ...snapshot.payload,
      text: liveText,
      streaming: livePayload.streaming === true,
    } as TimelineItemPayload,
    updatedAt:
      live.updatedAt > snapshot.updatedAt ? live.updatedAt : snapshot.updatedAt,
  };
}

function preserveStreamingItems(
  live: readonly TimelineItemRecord[],
  snapshot: readonly TimelineItemRecord[],
): TimelineItemRecord[] {
  const liveById = new Map<string, TimelineItemRecord>();
  for (const item of live) liveById.set(item.id, item);
  return snapshot.map((item) => {
    const current = liveById.get(item.id);
    return current === undefined ? item : mergeStreamingItem(current, item);
  });
}

/** Folds one `GET /api/threads/:id` answer into the state. */
export function hydrateThreadDetail(
  state: WorkbenchState,
  detail: ThreadDetail,
): WorkbenchState {
  const withThread = upsertThread(state, detail.thread);
  const live = state.details[detail.thread.id];
  const merged: ThreadDetail =
    live === undefined
      ? detail
      : {
          ...detail,
          items: preserveStreamingItems(live.items, detail.items),
        };
  return {
    ...withThread,
    details: { ...withThread.details, [detail.thread.id]: merged },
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

/**
 * Bumps one Thread's diff revision, so the Inspector refetches. Exported for the
 * session's `replay_gap` recovery, which must refresh the open diff too (B#1).
 */
export function bumpDiffRevision(
  state: WorkbenchState,
  threadId: string,
): WorkbenchState {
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

const SUBTASK_STATE_SET: ReadonlySet<string> = new Set<string>(SUBTASK_STATES);
const HARNESS_ID_SET: ReadonlySet<string> = new Set<string>(HARNESS_IDS);

/** Terminal states: the Daemon stamps `finishedAt` the moment one is reached. */
function isTerminalSubtask(state: SubtaskRecord["state"]): boolean {
  return state === "done" || state === "failed" || state === "cancelled";
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    items.push(entry);
  }
  return items;
}

function outcomeFrom(value: unknown): SubtaskOutcome | null | undefined {
  if (value === null || value === undefined) return null;
  const record = asRecord(value);
  if (record === null) return undefined;
  const summary = record["summary"];
  const artifacts = stringArray(record["artifacts"]);
  const decisions = stringArray(record["decisions"]);
  const rejected = stringArray(record["rejected"]);
  const commit = record["commit"];
  const verification = record["verification"];
  if (
    typeof summary !== "string" ||
    artifacts === null ||
    decisions === null ||
    rejected === null ||
    !(typeof commit === "string" || commit === null) ||
    !(typeof verification === "string" || verification === null || verification === undefined)
  ) {
    return undefined;
  }
  return {
    summary,
    artifacts,
    decisions,
    rejected,
    verification: typeof verification === "string" ? verification : null,
    commit,
  };
}

/**
 * Reads the whole `SubtaskRecord` a `subtask.updated` event carries alongside
 * its flat patch fields (`delegator.ts`). Anything short of a complete record
 * returns `null`, so the caller falls back to the flat-field fold below and an
 * older Daemon keeps working byte for byte.
 */
function fullSubtaskFrom(event: RealtimeEventInput): SubtaskRecord | null {
  const record = asRecord(event.payload["subtask"]);
  if (record === null) return null;
  const id = asString(record["id"]);
  const batchId = asString(record["batchId"]);
  const subtaskThreadId = asString(record["threadId"]);
  const agentLabel = asString(record["agentLabel"]);
  const harnessId = asString(record["harnessId"]);
  const objective = record["objective"];
  const createdAt = asString(record["createdAt"]);
  const writeScope = stringArray(record["writeScope"]);
  const state = asString(record["state"]);
  const outcome = outcomeFrom(record["outcome"]);
  const idempotencyKey = record["idempotencyKey"];
  const error = record["error"];
  const finishedAt = record["finishedAt"];
  if (
    id === null ||
    batchId === null ||
    subtaskThreadId === null ||
    agentLabel === null ||
    harnessId === null ||
    !HARNESS_ID_SET.has(harnessId) ||
    typeof objective !== "string" ||
    createdAt === null ||
    writeScope === null ||
    state === null ||
    !SUBTASK_STATE_SET.has(state) ||
    outcome === undefined ||
    typeof record["runVerify"] !== "boolean" ||
    !(typeof error === "string" || error === null) ||
    !(typeof finishedAt === "string" || finishedAt === null) ||
    !(typeof idempotencyKey === "string" || idempotencyKey === null || idempotencyKey === undefined)
  ) {
    return null;
  }
  return {
    id,
    batchId,
    threadId: subtaskThreadId,
    idempotencyKey: typeof idempotencyKey === "string" ? idempotencyKey : null,
    agentLabel,
    harnessId: harnessId as HarnessId,
    objective,
    writeScope,
    runVerify: record["runVerify"] as boolean,
    state: state as SubtaskRecord["state"],
    outcome,
    error,
    createdAt,
    finishedAt,
  };
}

/**
 * Folds the flat fields a `subtask.updated` event carries over the record the
 * store already knows. Used when the event predates (or loses) the embedded
 * `subtask`, so a partial payload still moves the card forward.
 */
function partialSubtaskFrom(
  event: RealtimeEventInput,
  threadId: string,
  subtaskId: string,
  existing: SubtaskRecord | undefined,
): SubtaskRecord {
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
  const reportedState = asString(event.payload["state"]);
  const state: SubtaskRecord["state"] =
    reportedState !== null && SUBTASK_STATE_SET.has(reportedState)
      ? (reportedState as SubtaskRecord["state"])
      : (existing?.state ?? "running");
  const reportedError = asString(event.payload["error"]);
  return {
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
    state,
    outcome,
    // A successful run clears a stale error; a failure or cancel keeps the last
    // one so the card can still explain why it stopped.
    error: reportedError ?? (state === "done" ? null : (existing?.error ?? null)),
    createdAt: existing?.createdAt ?? event.createdAt,
    finishedAt:
      asString(event.payload["finishedAt"]) ??
      (isTerminalSubtask(state)
        ? (existing?.finishedAt ?? event.createdAt)
        : (existing?.finishedAt ?? null)),
  };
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
    const full = fullSubtaskFrom(event);
    const updated: SubtaskRecord =
      full !== null && full.id === subtaskId
        ? full
        : partialSubtaskFrom(event, threadId, subtaskId, existing);
    return {
      ...detail,
      subtasks: detail.subtasks.some((entry) => entry.id === subtaskId)
        ? detail.subtasks.map((entry) => (entry.id === subtaskId ? updated : entry))
        : [...detail.subtasks, updated],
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
