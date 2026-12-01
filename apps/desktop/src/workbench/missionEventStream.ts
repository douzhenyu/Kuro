import type { MissionEvent } from "@kuro/core";
import { isTerminalMissionState } from "@kuro/core";
import type { KuroApiClient } from "../lib/api";
import {
  isSignificantEvent,
  reconnectDelay,
  STREAM_MAX_RECONNECT_ATTEMPTS,
} from "./missionStream";

export interface MissionEventStreamController {
  /** Starts a fresh stream for a selection (from `after`, usually 0). */
  open(missionId: string, after: number): void;
  /** Re-opens the stream only if it is closed or belongs to another Mission. */
  ensure(missionId: string): void;
  /** Closes the stream and cancels any pending reconnect. */
  close(missionId?: string): void;
}

export interface MissionEventStreamOptions {
  api: Pick<KuroApiClient, "streamMissionEvents" | "getMission">;
  /** True while this Mission is still the one the Workbench displays. */
  isMissionActive(missionId: string): boolean;
  /** True while a follow-up turn is being submitted for this Mission. */
  isTurnInFlight(): boolean;
  onEvent(event: MissionEvent): void;
  onSignificantEvent(missionId: string): void;
  /** Called only when reconnection is exhausted (a real, unrecovered error). */
  onError(message: string): void;
  /** Called when a stream that had failed starts delivering events again. */
  onRecovered?(): void;
}

interface StreamHandle {
  missionId: string;
  lastSequence: number;
  closed: boolean;
  terminal: boolean;
  close: () => void;
}

/**
 * Owns the one Mission SSE subscription: live deltas, a bounded reconnect that
 * resumes from the last sequence it saw, and the distinction between a clean
 * end (the Mission settled) and a real transport drop.
 */
export function createMissionEventStream(
  options: MissionEventStreamOptions,
): MissionEventStreamController {
  let handle: StreamHandle | null = null;
  let epoch = 0;
  let reconnectAttempts = 0;
  let reconnectTimer: number | null = null;
  // Survives reconnect attempts: a stream that failed must report recovery on
  // the first event after a successful reconnect.
  let streamHadError = false;

  const clearReconnect = (): void => {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const close = (missionId?: string): void => {
    if (missionId !== undefined) {
      if (handle === null || handle.missionId !== missionId) return;
    }
    epoch += 1;
    handle?.close();
    handle = null;
    clearReconnect();
    streamHadError = false;
  };

  const scheduleReconnect = (missionId: string): void => {
    if (!options.isMissionActive(missionId)) return;
    const attempt = reconnectAttempts;
    if (attempt >= STREAM_MAX_RECONNECT_ATTEMPTS) {
      options.onError("Mission 事件流已断开，请手动刷新重试。");
      return;
    }
    reconnectAttempts = attempt + 1;
    clearReconnect();
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      open(missionId, handle?.lastSequence ?? 0);
    }, reconnectDelay(attempt));
  };

  const open = (missionId: string, after: number): void => {
    if (!options.isMissionActive(missionId)) return;
    handle?.close();
    handle = null;
    clearReconnect();
    const currentEpoch = ++epoch;
    const entry: StreamHandle = {
      missionId,
      lastSequence: after,
      closed: false,
      terminal: false,
      close: () => {},
    };
    handle = entry;
    const isCurrent = (): boolean =>
      epoch === currentEpoch &&
      handle === entry &&
      options.isMissionActive(missionId);

    entry.close = options.api.streamMissionEvents(missionId, {
      after,
      onEvent: (event) => {
        if (!isCurrent()) return;
        reconnectAttempts = 0;
        if (event.sequence > entry.lastSequence) {
          entry.lastSequence = event.sequence;
        }
        if (streamHadError) {
          streamHadError = false;
          options.onRecovered?.();
        }
        options.onEvent(event);
        if (isSignificantEvent(event)) options.onSignificantEvent(missionId);
      },
      onError: () => {
        if (!isCurrent()) return;
        // A drop is retried silently; only an exhausted retry budget surfaces an
        // error banner, so a recovered stream leaves the Workbench calm.
        entry.closed = true;
        streamHadError = true;
        scheduleReconnect(missionId);
      },
      onClose: (reason) => {
        if (!isCurrent()) return;
        entry.closed = true;
        if (reason === "terminal") {
          entry.terminal = true;
          // A follow-up turn on a finished Mission re-opens the stream; a
          // normal terminal close must not reconnect forever.
          if (options.isTurnInFlight()) scheduleReconnect(missionId);
          return;
        }
        // A clean EOF without an end marker is a drop only while the Mission is
        // live. Ask the Daemon before burning a reconnect.
        void (async () => {
          const detail = await options.api
            .getMission(missionId)
            .catch(() => null);
          if (!isCurrent()) return;
          if (
            detail !== null &&
            isTerminalMissionState(detail.mission.state) &&
            !options.isTurnInFlight()
          ) {
            entry.terminal = true;
            return;
          }
          scheduleReconnect(missionId);
        })();
      },
    });
  };

  const ensure = (missionId: string): void => {
    if (!options.isMissionActive(missionId)) return;
    if (handle?.missionId === missionId && !handle.closed) return;
    reconnectAttempts = 0;
    open(missionId, handle?.lastSequence ?? 0);
  };

  return { open, ensure, close };
}
