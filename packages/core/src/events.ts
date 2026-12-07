import { z } from "zod";

/**
 * The realtime contract (ADR-0016, `control-plane.md` §6.2): one globally
 * ordered event log plus the single WebSocket frame union that carries both the
 * domain event stream and multiplexed PTY terminal traffic. PURE schemas only.
 */

/** Every domain mutation the Desktop's deterministic reducer understands. */
export const REALTIME_EVENT_TYPES = [
  "thread.created",
  "thread.updated",
  "thread.deleted",
  "timeline.item_added",
  "timeline.item_delta",
  "timeline.item_updated",
  "permission.requested",
  "permission.decided",
  "workspace.diff_changed",
  "workspace.checkpoint_created",
  "subtask.updated",
] as const;

export type RealtimeEventType = (typeof REALTIME_EVENT_TYPES)[number];

export const realtimeEventTypeSchema = z.enum(REALTIME_EVENT_TYPES);

/** One append-only log record; `seq` is the only reconnect cursor. */
export interface RealtimeEventRecord {
  seq: number;
  /** `null` for Project-level or Daemon-wide events. */
  threadId: string | null;
  type: RealtimeEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export const realtimeEventRecordSchema = z.object({
  seq: z.number().int().min(0),
  threadId: z.string().min(1).nullable(),
  type: realtimeEventTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string().min(1),
});

const terminalColsSchema = z.number().int().min(1).max(2000);
const terminalRowsSchema = z.number().int().min(1).max(2000);

/** Frames the Desktop sends over `/ws`. */
export const wsClientFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("subscribe"),
    /** The client's newest known `seq`; omitted on a first connection. */
    afterSeq: z.number().int().min(0).optional(),
  }),
  z.object({
    type: z.literal("ping"),
    ts: z.number(),
  }),
  z.object({
    type: z.literal("terminal.open"),
    terminalId: z.string().min(1),
    threadId: z.string().min(1),
    cols: terminalColsSchema,
    rows: terminalRowsSchema,
  }),
  z.object({
    type: z.literal("terminal.input"),
    terminalId: z.string().min(1),
    data: z.string(),
  }),
  z.object({
    type: z.literal("terminal.resize"),
    terminalId: z.string().min(1),
    cols: terminalColsSchema,
    rows: terminalRowsSchema,
  }),
  z.object({
    type: z.literal("terminal.close"),
    terminalId: z.string().min(1),
  }),
]);

export type WsClientFrame = z.infer<typeof wsClientFrameSchema>;

/** Frames the Daemon sends over `/ws`. */
export const wsServerFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    latestSeq: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("event"),
    seq: z.number().int().min(0),
    threadId: z.string().min(1).nullable(),
    eventType: realtimeEventTypeSchema,
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.string().min(1),
  }),
  z.object({
    type: z.literal("replay_gap"),
    oldestSeq: z.number().int().min(0),
    latestSeq: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("pong"),
    ts: z.number(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string().min(1),
    message: z.string(),
  }),
  z.object({
    type: z.literal("terminal.opened"),
    terminalId: z.string().min(1),
    cwd: z.string().min(1),
    shell: z.string().min(1),
  }),
  z.object({
    type: z.literal("terminal.output"),
    terminalId: z.string().min(1),
    data: z.string(),
  }),
  z.object({
    type: z.literal("terminal.exited"),
    terminalId: z.string().min(1),
    exitCode: z.number().int().nullable(),
  }),
]);

export type WsServerFrame = z.infer<typeof wsServerFrameSchema>;
