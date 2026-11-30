import assert from "node:assert/strict";
import test from "node:test";
import { CommanderSessionAuth } from "../src/commander/auth.ts";

test("a Leader Session token is cryptographically random and authenticates only its Mission", () => {
  const auth = new CommanderSessionAuth();
  const first = auth.mint("mission-a");
  const second = auth.mint("mission-a");
  const other = auth.mint("mission-b");

  assert.match(first.authorization, /^Bearer [0-9a-f]{64}$/);
  assert.notEqual(first.token, second.token);
  assert.notEqual(first.token, other.token);

  assert.deepEqual(auth.authorize("mission-a", first.authorization), {
    ok: true,
    session: first,
  });
  // A token minted for Mission A never authorizes Mission B's endpoint.
  const foreign = auth.authorize("mission-b", first.authorization);
  assert.equal(foreign.ok, false);
  if (!foreign.ok) assert.equal(foreign.status, 401);
});

test("missing, malformed, revoked, and expired tokens are unauthorized", () => {
  let now = 1_000;
  const auth = new CommanderSessionAuth({ now: () => now, ttlMs: 500 });
  const session = auth.mint("mission-a");

  const missing = auth.authorize("mission-a", null);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.status, 401);

  const malformed = auth.authorize("mission-a", `Basic ${session.token}`);
  assert.equal(malformed.ok, false);

  const wrong = auth.authorize("mission-a", `Bearer ${"0".repeat(64)}`);
  assert.equal(wrong.ok, false);

  assert.equal(auth.hasActiveSession("mission-a"), true);
  assert.equal(auth.authorize("mission-a", session.authorization).ok, true);

  now += 501;
  assert.equal(auth.hasActiveSession("mission-a"), false);
  const expired = auth.authorize("mission-a", session.authorization);
  assert.equal(expired.ok, false);
  if (!expired.ok) {
    assert.equal(expired.status, 401);
    assert.match(expired.message, /expired/);
  }
});

test("revoking one Leader Session leaves another active session usable", () => {
  const auth = new CommanderSessionAuth();
  const first = auth.mint("mission-a");
  const second = auth.mint("mission-a");

  auth.revoke(first);
  assert.equal(auth.hasActiveSession("mission-a"), true);
  assert.equal(auth.authorize("mission-a", first.authorization).ok, false);
  assert.equal(auth.authorize("mission-a", second.authorization).ok, true);

  auth.revoke(second);
  assert.equal(auth.hasActiveSession("mission-a"), false);
  // Revocation is idempotent.
  auth.revoke(second);
});

test("each Leader turn gets a distinct session id that dies with that turn", () => {
  const auth = new CommanderSessionAuth();
  const first = auth.mint("mission-a");
  const second = auth.mint("mission-a");
  assert.match(first.sessionId, /^[0-9a-f]{32}$/);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(auth.isSessionActive("mission-a", first.sessionId), true);
  assert.equal(auth.isSessionActive("mission-a", second.sessionId), true);

  // Turn 1 ends while Turn 2 is still authenticated: Turn 1's session id must
  // never work again, even though the Mission has an active session.
  auth.revoke(first);
  assert.equal(auth.hasActiveSession("mission-a"), true);
  assert.equal(auth.isSessionActive("mission-a", first.sessionId), false);
  assert.equal(auth.isSessionActive("mission-a", second.sessionId), true);

  // A session id from another Mission never authorizes this one.
  const foreign = auth.mint("mission-b");
  assert.equal(auth.isSessionActive("mission-a", foreign.sessionId), false);
});
