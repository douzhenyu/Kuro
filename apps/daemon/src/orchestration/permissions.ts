import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  classifyHarnessAction,
  type AgentPermissionMode,
  type HarnessPermissionGate,
  type HarnessPermissionOutcome,
  type HarnessPermissionRequest,
} from "@kuro/core";
import type { MissionEventBus } from "../eventBus.ts";

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS permission_requests_v2 (id TEXT PRIMARY KEY, mission_id TEXT NOT NULL,
  run_id TEXT NOT NULL, agent_id TEXT NOT NULL, kind TEXT NOT NULL, action TEXT NOT NULL,
  reason TEXT NOT NULL, state TEXT NOT NULL, decision_note TEXT, created_at TEXT NOT NULL, decided_at TEXT);
CREATE INDEX IF NOT EXISTS permission_requests_v2_mission ON permission_requests_v2 (mission_id, created_at);`;

export type PermissionRequestStateV2 = "pending" | "allowed" | "denied" | "expired";

export interface PermissionRequestV2 {
  id: string; missionId: string; runId: string; agentId: string; kind: string; action: string;
  reason: string; state: PermissionRequestStateV2; decisionNote: string | null;
  createdAt: string; decidedAt: string | null;
}

export class PermissionRequestNotPendingError extends Error {
  readonly requestId: string;
  readonly state: PermissionRequestStateV2 | "missing";
  constructor(requestId: string, state: PermissionRequestStateV2 | "missing") {
    super(`Permission request ${requestId} is ${state}`);
    this.name = "PermissionRequestNotPendingError";
    this.requestId = requestId;
    this.state = state;
  }
}

export interface CreateGateInput {
  missionId: string; runId: string; agentId: string; permissionMode: AgentPermissionMode;
  worktreePath: string; signal?: AbortSignal;
}

export interface PermissionGateServiceV2Options {
  db: DatabaseSync; bus: MissionEventBus; idFactory?: () => string;
  now?: () => string; timeoutMs?: number;
}

interface PendingRequest {
  record: PermissionRequestV2; resolve: (outcome: HarnessPermissionOutcome) => void;
  onAbort: () => void; timer: NodeJS.Timeout;
}

const DEFAULT_DECISION_TIMEOUT_MS = 10 * 60 * 1000;

export class PermissionGateServiceV2 {
  private readonly db: DatabaseSync;
  private readonly bus: MissionEventBus;
  private readonly idFactory: () => string;
  private readonly now: () => string;
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly releasedRuns = new Set<string>();

  constructor(options: PermissionGateServiceV2Options) {
    this.db = options.db;
    this.bus = options.bus;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date().toISOString());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
    this.db.exec(SCHEMA_V2);
  }

    createGate(input: CreateGateInput): HarnessPermissionGate {
    let released = false;
    return {
      authorize: (request): Promise<HarnessPermissionOutcome> => {
        if (released || this.releasedRuns.has(input.runId)) return Promise.resolve(deny("The Run has already finished"));
        return this.request(input, request);
      },
      release: () => {
        released = true;
        this.releasedRuns.add(input.runId);
        this.expireRun(input.runId, "The Run finished before the user answered");
      },
    };
  }

  private async request(input: CreateGateInput, request: HarnessPermissionRequest): Promise<HarnessPermissionOutcome> {
    const classification = classifyHarnessAction({
      permissionMode: input.permissionMode, worktreePath: input.worktreePath,
      kind: request.kind, action: request.action,
      ...(request.operation !== undefined ? { operation: request.operation } : {}),
    });
    if (classification.risk === "routine") {
      return { decision: "allow", requestId: null, note: classification.reason, autoApproved: true };
    }
    if (input.signal?.aborted === true) return deny("The Run was cancelled before authorization");
    const record = this.insert(input, request, classification.reason);
    this.bus.publish({
      id: 0, missionId: record.missionId, sequence: 0, type: "permission.requested",
      payload: {
        requestId: record.id, runId: record.runId, agentId: record.agentId,
        kind: record.kind, action: record.action, reason: record.reason, classification: classification.reason,
      },
      createdAt: record.createdAt,
    });
    return new Promise<HarnessPermissionOutcome>((resolve) => {
      const onAbort = (): void => {
        const settled = this.settle(record.id, "expired", "The Run was cancelled before the user answered");
        resolve({ decision: "deny", requestId: settled?.id ?? record.id, note: "cancelled", autoApproved: false });
      };
      const timer = setTimeout(() => {
        this.settle(record.id, "expired", "No human answered before the authorization window closed");
        resolve(deny("The authorization window closed"));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(record.id, { record, resolve, onAbort, timer });
      input.signal?.addEventListener("abort", onAbort, { once: true });
      if (input.signal?.aborted === true) onAbort();
    });
  }

    decide(requestId: string, decision: { decision: "allow" | "deny"; note?: string }): PermissionRequestV2 {
    const current = this.get(requestId);
    if (current === null) throw new PermissionRequestNotPendingError(requestId, "missing");
    if (current.state !== "pending") throw new PermissionRequestNotPendingError(requestId, current.state);
    const entry = this.pending.get(requestId);
    const state: PermissionRequestStateV2 = decision.decision === "allow" ? "allowed" : "denied";
    const settled = this.settle(requestId, state, decision.note ?? null);
    const record = settled ?? current;
    entry?.resolve({ decision: decision.decision, requestId: record.id, note: record.decisionNote, autoApproved: false });
    return record;
  }

  listPending(missionId?: string): PermissionRequestV2[] {
    return this.list(missionId).filter((request) => request.state === "pending");
  }

  list(missionId?: string): PermissionRequestV2[] {
    const rows = (missionId === undefined
      ? this.db.prepare("SELECT * FROM permission_requests_v2 ORDER BY created_at, rowid").all()
      : this.db.prepare("SELECT * FROM permission_requests_v2 WHERE mission_id = ? ORDER BY created_at, rowid").all(missionId)) as unknown as PermissionRow[];
    return rows.map(toRecord);
  }

    shutdown(): void {
    for (const [requestId, entry] of [...this.pending]) {
      this.settle(requestId, "expired", "The Daemon stopped before the user answered");
      entry.resolve(deny("The Daemon stopped before the user answered"));
    }
  }

  private get(requestId: string): PermissionRequestV2 | null {
    const row = this.db.prepare("SELECT * FROM permission_requests_v2 WHERE id = ?").get(requestId) as PermissionRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  private insert(input: CreateGateInput, request: HarnessPermissionRequest, reason: string): PermissionRequestV2 {
    const id = this.idFactory();
    this.db.prepare(
      `INSERT INTO permission_requests_v2 (id, mission_id, run_id, agent_id, kind, action, reason, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    ).run(id, input.missionId, input.runId, input.agentId, request.kind, request.action, request.reason || reason, this.now());
    const record = this.get(id);
    if (record === null) throw new Error(`permission request ${id} was not persisted`);
    return record;
  }

  private settle(requestId: string, state: PermissionRequestStateV2, note: string | null): PermissionRequestV2 | null {
    const entry = this.pending.get(requestId);
    if (entry !== undefined) {
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
    }
    const current = this.get(requestId);
    if (current === null || current.state !== "pending") return current;
    const decidedAt = this.now();
    this.db.prepare("UPDATE permission_requests_v2 SET state = ?, decision_note = ?, decided_at = ? WHERE id = ?")
      .run(state, note, decidedAt, requestId);
    const record = this.get(requestId);
    if (record !== null) {
      this.bus.publish({
        id: 0, missionId: record.missionId, sequence: 0, type: "permission.decided",
        payload: {
          requestId: record.id, runId: record.runId, agentId: record.agentId,
          decision: state === "allowed" ? "allow" : state === "denied" ? "deny" : "expired",
          note: record.decisionNote,
        },
        createdAt: decidedAt,
      });
    }
    return record;
  }

  private expireRun(runId: string, note: string): void {
    for (const [requestId, entry] of [...this.pending]) {
      if (entry.record.runId !== runId) continue;
      this.settle(requestId, "expired", note);
      entry.resolve(deny(note));
    }
  }
}

interface PermissionRow {
  id: string; mission_id: string; run_id: string; agent_id: string; kind: string; action: string;
  reason: string; state: string; decision_note: string | null; created_at: string; decided_at: string | null;
}

function toRecord(row: PermissionRow): PermissionRequestV2 {
  return { id: row.id, missionId: row.mission_id, runId: row.run_id, agentId: row.agent_id, kind: row.kind,
    action: row.action, reason: row.reason, state: row.state as PermissionRequestStateV2,
    decisionNote: row.decision_note, createdAt: row.created_at, decidedAt: row.decided_at };
}

function deny(note: string): HarnessPermissionOutcome {
  return { decision: "deny", requestId: null, note, autoApproved: false };
}

