import type { RealtimeEventType } from "@kuro/core";

/**
 * The one realtime client for `/ws` (`control-plane.md` §6.2).
 *
 * A single authenticated WebSocket carries BOTH the domain event stream (with
 * `afterSeq` replay) and the multiplexed PTY frames, so the Workbench holds one
 * connection and needs one reconnect path. Reconnects use capped exponential
 * backoff and always resume from the newest `seq` this client has folded in.
 */

export type RealtimeConnectionStatus = "connecting" | "connected" | "disconnected";

export interface RealtimeEventFrame {
  type: "event";
  seq: number;
  threadId: string | null;
  eventType: RealtimeEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ReplayGapFrame {
  type: "replay_gap";
  oldestSeq: number;
  latestSeq: number;
}

export type TerminalFrame =
  | { type: "terminal.opened"; terminalId: string; cwd: string; shell: string }
  | { type: "terminal.output"; terminalId: string; data: string }
  | { type: "terminal.exited"; terminalId: string; exitCode: number | null };

export interface KuroWsClient {
  connect(): void;
  disconnect(): void;
  /** Re-authenticates (browser dev unlock) and reconnects when needed. */
  updateToken(token: string | null): void;
  readonly lastSeq: number;
  readonly status: RealtimeConnectionStatus;
  /**
   * Increments every time a NEW socket finishes its handshake (B#11).
   *
   * A reconnect — including the one `updateToken` performs during live token
   * rotation — replaces the socket the PTYs were opened on, so consumers key
   * their terminal generation off this number instead of guessing from
   * `disconnected -> connected` transitions alone.
   */
  readonly connectionId: number;
  onEvent(listener: (frame: RealtimeEventFrame) => void): () => void;
  onReplayGap(listener: (frame: ReplayGapFrame) => void): () => void;
  onStatusChange(
    listener: (status: RealtimeConnectionStatus) => void,
  ): () => void;
  /** Fires once per successfully opened socket, with its new `connectionId`. */
  onConnected(listener: (connectionId: number) => void): () => void;
  onTerminalFrame(listener: (frame: TerminalFrame) => void): () => void;

  openTerminal(terminalId: string, threadId: string, cols: number, rows: number): void;
  sendTerminalInput(terminalId: string, data: string): void;
  resizeTerminal(terminalId: string, cols: number, rows: number): void;
  closeTerminal(terminalId: string): void;
}

/** The minimal socket shape this client drives (DOM `WebSocket` compatible). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export type WebSocketCtor = new (url: string) => WebSocketLike;

export interface KuroWsClientOptions {
  /** The Daemon base URL; empty means "this page's origin" (Vite proxy). */
  baseUrl?: string;
  controlToken?: string | null;
  controlTokenProvider?: () => string | null;
  WebSocketImpl?: WebSocketCtor;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  pingIntervalMs?: number;
}

const OPEN = 1;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 5_000;
const DEFAULT_PING_INTERVAL_MS = 20_000;

function resolveSocketUrl(baseUrl: string, token: string): string {
  const scope = globalThis as { location?: { href?: string } };
  const fallback = scope.location?.href ?? "http://127.0.0.1:4317";
  const url = new URL(baseUrl.trim().length > 0 ? baseUrl : fallback);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws";
  url.search = `?token=${encodeURIComponent(token)}`;
  url.hash = "";
  return url.toString();
}

function parseFrame(data: unknown): Record<string, unknown> | null {
  if (typeof data !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(data);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createKuroWsClient(
  options: KuroWsClientOptions = {},
): KuroWsClient {
  const baseUrl = options.baseUrl ?? "";
  const WebSocketImpl =
    options.WebSocketImpl ??
    ((globalThis as { WebSocket?: WebSocketCtor }).WebSocket as
      | WebSocketCtor
      | undefined);
  const reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;

  let token: string | null =
    typeof options.controlToken === "string" && options.controlToken.trim().length > 0
      ? options.controlToken.trim()
      : null;
  const readToken = (): string | null => {
    if (options.controlTokenProvider !== undefined) {
      const provided = options.controlTokenProvider();
      return provided !== null && provided.trim().length > 0 ? provided.trim() : null;
    }
    return token;
  };

  let socket: WebSocketLike | null = null;
  let lastSeq = 0;
  let status: RealtimeConnectionStatus = "disconnected";
  /** Counts sockets that reached `open`; 0 means "no connection yet" (B#11). */
  let connectionId = 0;
  let attempts = 0;
  let closedByUser = true;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const eventListeners = new Set<(frame: RealtimeEventFrame) => void>();
  const gapListeners = new Set<(frame: ReplayGapFrame) => void>();
  const statusListeners = new Set<(status: RealtimeConnectionStatus) => void>();
  const connectedListeners = new Set<(connectionId: number) => void>();
  const terminalListeners = new Set<(frame: TerminalFrame) => void>();

  const setStatus = (next: RealtimeConnectionStatus): void => {
    if (status === next) return;
    status = next;
    for (const listener of statusListeners) listener(next);
  };

  const stopPing = (): void => {
    if (pingTimer !== null) clearInterval(pingTimer);
    pingTimer = null;
  };

  const send = (frame: unknown): void => {
    if (socket === null || socket.readyState !== OPEN) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // A socket that died mid-send only loses its own frame.
    }
  };

  const scheduleReconnect = (): void => {
    if (closedByUser) return;
    if (reconnectTimer !== null) return;
    const delay = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** attempts);
    attempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, delay);
  };

  const handleFrame = (raw: unknown): void => {
    const frame = parseFrame(raw);
    if (frame === null) return;
    switch (frame["type"]) {
      case "hello": {
        // Replay resumes from the newest seq this client already folded in.
        send({
          type: "subscribe",
          ...(lastSeq > 0 ? { afterSeq: lastSeq } : {}),
        });
        return;
      }
      case "event": {
        const seq = frame["seq"];
        if (typeof seq !== "number") return;
        lastSeq = Math.max(lastSeq, seq);
        const event: RealtimeEventFrame = {
          type: "event",
          seq,
          threadId: typeof frame["threadId"] === "string" ? frame["threadId"] : null,
          eventType: frame["eventType"] as RealtimeEventType,
          payload:
            typeof frame["payload"] === "object" && frame["payload"] !== null
              ? (frame["payload"] as Record<string, unknown>)
              : {},
          createdAt: typeof frame["createdAt"] === "string" ? frame["createdAt"] : "",
        };
        for (const listener of eventListeners) listener(event);
        return;
      }
      case "replay_gap": {
        const oldest = frame["oldestSeq"];
        const latest = frame["latestSeq"];
        if (typeof latest === "number") lastSeq = Math.max(lastSeq, latest);
        const gap: ReplayGapFrame = {
          type: "replay_gap",
          oldestSeq: typeof oldest === "number" ? oldest : 0,
          latestSeq: typeof latest === "number" ? latest : lastSeq,
        };
        for (const listener of gapListeners) listener(gap);
        return;
      }
      case "terminal.opened":
      case "terminal.output":
      case "terminal.exited": {
        const frameValue = frame as unknown as TerminalFrame;
        for (const listener of terminalListeners) listener(frameValue);
        return;
      }
      default:
        return;
    }
  };

  const open = (): void => {
    if (socket !== null) return;
    if (WebSocketImpl === undefined) return;
    const currentToken = readToken();
    if (currentToken === null) {
      setStatus("disconnected");
      return;
    }
    closedByUser = false;
    setStatus("connecting");
    let next: WebSocketLike;
    try {
      next = new WebSocketImpl(resolveSocketUrl(baseUrl, currentToken));
    } catch {
      setStatus("disconnected");
      scheduleReconnect();
      return;
    }
    socket = next;
    next.onmessage = (event) => handleFrame(event.data);
    next.onopen = () => {
      if (socket !== next) return;
      attempts = 0;
      // A new socket means every PTY opened on the previous one is gone.
      connectionId += 1;
      setStatus("connected");
      for (const listener of connectedListeners) listener(connectionId);
      stopPing();
      pingTimer = setInterval(() => {
        send({ type: "ping", ts: Date.now() });
      }, pingIntervalMs);
    };
    next.onerror = () => {
      // The close handler owns teardown and reconnection.
    };
    next.onclose = () => {
      // A socket this client already dropped must not touch the replacement.
      if (socket !== next) return;
      socket = null;
      stopPing();
      setStatus("disconnected");
      scheduleReconnect();
    };
  };

  const closeSocket = (): void => {
    const current = socket;
    socket = null;
    stopPing();
    if (current !== null) {
      try {
        current.close();
      } catch {
        // Already closed.
      }
    }
  };

  return {
    connect() {
      closedByUser = false;
      open();
    },
    disconnect() {
      closedByUser = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      closeSocket();
      setStatus("disconnected");
    },
    updateToken(next) {
      const normalised =
        next !== null && next.trim().length > 0 ? next.trim() : null;
      const unchanged = normalised === token;
      token = normalised;
      if (normalised === null) {
        this.disconnect();
        return;
      }
      if (unchanged && status !== "disconnected") return;
      // Reconnect so the handshake presents the new token.
      if (socket !== null) closeSocket();
      closedByUser = false;
      attempts = 0;
      open();
    },
    get lastSeq() {
      return lastSeq;
    },
    get status() {
      return status;
    },
    get connectionId() {
      return connectionId;
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onReplayGap(listener) {
      gapListeners.add(listener);
      return () => gapListeners.delete(listener);
    },
    onStatusChange(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    onConnected(listener) {
      connectedListeners.add(listener);
      return () => connectedListeners.delete(listener);
    },
    onTerminalFrame(listener) {
      terminalListeners.add(listener);
      return () => terminalListeners.delete(listener);
    },
    openTerminal(terminalId, threadId, cols, rows) {
      send({ type: "terminal.open", terminalId, threadId, cols, rows });
    },
    sendTerminalInput(terminalId, data) {
      send({ type: "terminal.input", terminalId, data });
    },
    resizeTerminal(terminalId, cols, rows) {
      send({ type: "terminal.resize", terminalId, cols, rows });
    },
    closeTerminal(terminalId) {
      send({ type: "terminal.close", terminalId });
    },
  };
}
