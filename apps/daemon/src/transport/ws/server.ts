import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import type { ServerType } from "@hono/node-server";
import {
  wsClientFrameSchema,
  type RealtimeEventRecord,
  type WsServerFrame,
} from "@kuro/core";
import { WebSocketServer, type WebSocket } from "ws";
import {
  constantTimeEquals,
  isLoopbackHost,
  normalizeOrigin,
} from "../../kernel/auth.ts";
import type { EventLog } from "../../kernel/eventLog.ts";
import type { TerminalService } from "../../workspace/terminalService.ts";
import type { TurnRunner } from "../../runtime/turnRunner.ts";
import { extractBearerToken } from "../http/support.ts";
import { TerminalBridge } from "./terminalBridge.ts";

/**
 * The one realtime gateway (`control-plane.md` §6.2).
 *
 * A single `/ws` endpoint carries BOTH domain events (with `afterSeq` replay) and
 * multiplexed PTY traffic, so the Desktop holds one authenticated connection and
 * needs one reconnect path. The gateway is a pure projection: it owns no domain
 * state, only the cursor of what it already sent each client.
 */

export const WS_PATH = "/ws";

export interface RealtimeWsGatewayOptions {
  eventLog: EventLog;
  terminals: TerminalService;
  turnRunner: TurnRunner;
  controlToken: string;
  allowedOrigins: readonly string[];
}

export class RealtimeWsGateway {
  private readonly options: RealtimeWsGatewayOptions;
  private readonly wss: WebSocketServer;
  private readonly connections = new Set<WebSocket>();
  private readonly origins: Set<string>;
  private server: HttpServer | null = null;
  private upgradeHandler:
    | ((req: IncomingMessage, socket: Duplex, head: Buffer) => void)
    | null = null;

  constructor(options: RealtimeWsGatewayOptions) {
    this.options = options;
    this.origins = new Set(options.allowedOrigins.map(normalizeOrigin));
    this.wss = new WebSocketServer({ noServer: true });
  }

  /** Hooks the same HTTP listener the REST API is served from. */
  attach(server: ServerType): void {
    const http = server as HttpServer;
    const handler = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
      this.handleUpgrade(req, socket, head);
    };
    this.server = http;
    this.upgradeHandler = handler;
    http.on("upgrade", handler);
  }

  /** Closes every socket and the underlying WebSocket server. */
  async close(): Promise<void> {
    if (this.server !== null && this.upgradeHandler !== null) {
      this.server.off("upgrade", this.upgradeHandler);
      this.server = null;
      this.upgradeHandler = null;
    }
    for (const socket of [...this.connections]) {
      try {
        socket.terminate();
      } catch {
        // A socket that already died is not a shutdown failure.
      }
    }
    this.connections.clear();
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const host = req.headers.host;
    const requestUrl = new URL(req.url ?? "/", `http://${host ?? "127.0.0.1"}`);
    if (requestUrl.pathname !== WS_PATH) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    if (!isLoopbackHost(host)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !this.origins.has(normalizeOrigin(origin))) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    // A browser cannot set an Authorization header on a WebSocket, so the token
    // may also arrive as `?token=`; both are compared in constant time.
    const headerToken = extractBearerToken(req.headers.authorization);
    const queryToken = requestUrl.searchParams.get("token");
    const presented = headerToken ?? queryToken;
    if (presented === null || !constantTimeEquals(this.options.controlToken, presented)) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.connections.add(ws);
      this.onConnection(ws);
    });
  }

  private onConnection(ws: WebSocket): void {
    const send = (frame: WsServerFrame): void => {
      if (ws.readyState !== ws.OPEN) return;
      try {
        ws.send(JSON.stringify(frame));
      } catch {
        // A socket that died mid-send only loses its own delivery.
      }
    };

    const bridge = new TerminalBridge({
      terminals: this.options.terminals,
      turnRunner: this.options.turnRunner,
      send,
    });

    send({ type: "hello", latestSeq: this.options.eventLog.latestSeq() });

    let lastSentSeq = 0;
    let unsubscribe: (() => void) | null = null;

    ws.on("message", (data: unknown) => {
      const text =
        typeof data === "string"
          ? data
          : Buffer.isBuffer(data)
            ? data.toString("utf8")
            : String(data);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        send({
          type: "error",
          code: "invalid_frame",
          message: "A WebSocket frame must be valid JSON",
        });
        return;
      }
      const frame = wsClientFrameSchema.safeParse(parsed);
      if (!frame.success) {
        send({
          type: "error",
          code: "invalid_frame",
          message: frame.error.issues.map((issue) => issue.message).join("; "),
        });
        return;
      }

      const value = frame.data;
      switch (value.type) {
        case "subscribe": {
          // A re-subscribe replaces the previous listener: one cursor per socket.
          unsubscribe?.();
          const replay = this.options.eventLog.replay(value.afterSeq ?? 0);
          if (replay.kind === "gap") {
            send({
              type: "replay_gap",
              oldestSeq: replay.oldestSeq,
              latestSeq: replay.latestSeq,
            });
            lastSentSeq = replay.latestSeq;
          } else {
            for (const event of replay.events) {
              if (event.seq <= lastSentSeq) continue;
              lastSentSeq = event.seq;
              send(toEventFrame(event));
            }
          }
          unsubscribe = this.options.eventLog.subscribe((event) => {
            if (event.seq <= lastSentSeq) return;
            lastSentSeq = event.seq;
            send(toEventFrame(event));
          });
          return;
        }
        case "ping":
          send({ type: "pong", ts: value.ts });
          return;
        default:
          bridge.handle(value);
          return;
      }
    });

    ws.on("close", () => {
      unsubscribe?.();
      unsubscribe = null;
      bridge.dispose();
      this.connections.delete(ws);
    });
    ws.on("error", () => {
      // The `close` handler owns cleanup; an error only ends this socket.
    });
  }
}

function toEventFrame(event: RealtimeEventRecord): WsServerFrame {
  return {
    type: "event",
    seq: event.seq,
    threadId: event.threadId,
    eventType: event.type,
    payload: event.payload,
    createdAt: event.createdAt,
  };
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  } catch {
    // The peer may already be gone.
  }
  socket.destroy();
}
