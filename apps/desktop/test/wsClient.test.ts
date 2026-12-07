import assert from "node:assert/strict";
import test from "node:test";
import {
  createKuroWsClient,
  type WebSocketLike,
} from "../src/client/wsClient.ts";

/**
 * The WebSocket client's connection generation (B#11).
 *
 * Every PTY lives on one socket, so a replaced socket must be observable. The
 * terminal drawer keys its tab generations off `connectionId`; if that number
 * ever failed to move on a live token rotation, a tab would keep typing into a
 * dead PTY.
 */

class FakeSocket implements WebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  /** Drives the handshake the way a real socket would. */
  accept(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function createClient() {
  const sockets: FakeSocket[] = [];
  const client = createKuroWsClient({
    baseUrl: "http://127.0.0.1:4317",
    controlToken: "token-one",
    reconnectBaseMs: 5,
    reconnectMaxMs: 5,
    pingIntervalMs: 1_000_000,
    WebSocketImpl: class extends FakeSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    } as unknown as new (url: string) => WebSocketLike,
  });
  return { client, sockets };
}

test("connectionId starts at zero and advances on every opened socket", () => {
  const { client, sockets } = createClient();
  const connected: number[] = [];
  client.onConnected((id) => connected.push(id));

  assert.equal(client.connectionId, 0);
  assert.equal(client.status, "disconnected");

  client.connect();
  assert.equal(client.status, "connecting");
  assert.equal(client.connectionId, 0);

  const first = sockets[0];
  assert.ok(first !== undefined);
  first.accept();
  assert.equal(client.status, "connected");
  assert.equal(client.connectionId, 1);
  assert.deepEqual(connected, [1]);

  client.disconnect();
  assert.equal(client.status, "disconnected");
});

test("a live token rotation reconnects and bumps the generation", () => {
  const { client, sockets } = createClient();
  const statuses: string[] = [];
  const connected: number[] = [];
  client.onStatusChange((status) => statuses.push(status));
  client.onConnected((id) => connected.push(id));

  client.connect();
  sockets[0]?.accept();
  assert.equal(client.connectionId, 1);

  // The rotation presents a new token to the handshake, so the old socket is
  // dropped and a new one is opened: `connected -> connecting -> connected`.
  client.updateToken("token-two");
  assert.equal(client.status, "connecting");
  const second = sockets[1];
  assert.ok(second !== undefined);
  assert.match(second.url, /token=token-two/);
  second.accept();

  assert.equal(client.status, "connected");
  assert.equal(client.connectionId, 2);
  assert.deepEqual(connected, [1, 2]);
  assert.deepEqual(statuses, ["connecting", "connected", "connecting", "connected"]);

  // An unchanged token on a live socket must NOT churn the connection.
  client.updateToken("token-two");
  assert.equal(client.connectionId, 2);
  assert.equal(sockets.length, 2);

  client.disconnect();
});

test("re-authenticating with no token disconnects", () => {
  const { client, sockets } = createClient();
  client.connect();
  sockets[0]?.accept();
  client.updateToken(null);
  assert.equal(client.status, "disconnected");
  assert.equal(client.connectionId, 1);
});

test("a terminal frame still reaches its listener after the generation check", () => {
  const { client, sockets } = createClient();
  const frames: string[] = [];
  client.onTerminalFrame((frame) => frames.push(frame.type));
  client.connect();
  sockets[0]?.accept();
  sockets[0]?.deliver({
    type: "terminal.opened",
    terminalId: "kuro-thr_1-t1-0",
    cwd: "/repo",
    shell: "/bin/zsh",
  });
  assert.deepEqual(frames, ["terminal.opened"]);
  client.disconnect();
});
