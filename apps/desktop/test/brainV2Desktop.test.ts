import assert from "node:assert/strict";
import test from "node:test";
import { createKuroApiClient, KuroApiError } from "../src/lib/api.ts";
import {
  addMember, canAccept, criteriaFromText, preview, removeMember, replaceMember, textFromCriteria,
} from "../src/lib/missionState.ts";

/** One captured HTTP call, so the client's wire contract is asserted exactly. */
interface Call {
  path: string;
  method: string;
  body: unknown;
  authorization: string | null;
}

function recordingFetch(respond: (call: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const rawBody = init?.body;
    const call: Call = {
      path: url.replace("http://daemon.test", ""),
      method: init?.method ?? "GET",
      body: typeof rawBody === "string" ? JSON.parse(rawBody) : null,
      authorization: new Headers(init?.headers).get("authorization"),
    };
    calls.push(call);
    const result = respond(call);
    return new Response(JSON.stringify(result.body), {
      status: result.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const mission = {
  id: "mission-1", projectId: "p", projectPath: "/tmp/p", mode: "squad", state: "running",
  waitingReason: null, waitingPrompt: null, squadId: null, leaderAgentId: "leader", team: [],
  worktreePath: null, branch: "kuro/mission-1", baseCommit: null, leaderSessionId: null,
  createdAt: "now", updatedAt: "now", completedAt: null, failureReason: null,
} as const;

test("the v2 client speaks the exact control-plane wire contract", async () => {
  const { calls, fetchImpl } = recordingFetch((call) => {
    switch (call.path) {
      case "/health": return { body: { status: "ok", homeRepoPath: "/home", homeHeadCommit: null } };
      case "/api/v2/intakes": return { status: 201, body: { intake: { id: "intake-1", status: "clarifying" } } };
      case "/api/v2/intakes/intake-1/proposal": return { body: { intake: { id: "intake-1", status: "proposed" } } };
      case "/api/v2/intakes/intake-1/confirm": return { body: { intake: { id: "intake-1" }, mission } };
      case "/api/v2/missions/mission-1/accept": return { body: { mission: { ...mission, state: "done" } } };
      case "/api/v2/permissions?missionId=mission-1": return { body: { pending: [{ id: "req-1", state: "pending" }] } };
      case "/api/v2/permissions/req-1/decide": return { body: { request: { id: "req-1", state: "allowed" } } };
      case "/api/v2/squads/save": return { status: 201, body: { squad: { id: "delivery-squad", name: "Delivery Squad" } } };
      case "/api/v2/missions": return { body: { missions: [{ ...mission, goal: "Ship it" }] } };
      default: return { status: 404, body: { error: { code: "not_found", message: "unknown route" } } };
    }
  });
  const api = createKuroApiClient({ baseUrl: "http://daemon.test", fetchImpl });

  assert.equal(api.hasControlToken, false);
  assert.deepEqual(await api.getHealth(), { status: "ok", homeRepoPath: "/home", homeHeadCommit: null });
  assert.equal(calls[0]?.authorization, null, "a read-only call never carries authority");

  const intake = await api.startIntake("Add a health endpoint");
  assert.equal(intake.id, "intake-1");
  assert.deepEqual(calls[1], { path: "/api/v2/intakes", method: "POST", body: { idea: "Add a health endpoint" }, authorization: null });

  await api.patchIntakeProposal("intake-1", { mode: "solo", teamDraft: { leader: { name: "solo" } } });
  assert.equal(calls[2]?.method, "PATCH");
  assert.deepEqual(calls[2]?.body, { mode: "solo", teamDraft: { leader: { name: "solo" } } });

  const launched = await api.confirmIntakeLaunch("intake-1");
  assert.equal(launched.mission.id, "mission-1");
  assert.equal(calls[3]?.method, "POST");

  // Human authority is attached ONLY to the endpoints that require it.
  api.setControlToken("  secret-token  ");
  assert.equal(api.hasControlToken, true);
  const accepted = await api.acceptMission("mission-1", "merge");
  assert.equal(accepted.state, "done");
  assert.equal(calls[4]?.authorization, "Bearer secret-token");
  assert.deepEqual(calls[4]?.body, { strategy: "merge" });

  const pending = await api.listPendingPermissions("mission-1");
  assert.deepEqual(pending, [{ id: "req-1", state: "pending" }]);
  assert.equal(calls[5]?.authorization, null, "reading pending gates needs no human token");
  assert.equal((await api.decidePermission("req-1", "allow", "looks safe")).state, "allowed");
  assert.deepEqual(calls[6]?.body, { decision: "allow", note: "looks safe" });

  const squad = await api.saveSquadBlueprint({ name: "Delivery Squad", leader: "leader", members: ["coder"], body: "# Squad" });
  assert.equal(squad.id, "delivery-squad");
  assert.deepEqual(calls[7]?.body, { squad: { name: "Delivery Squad", leader: "leader", members: ["coder"] }, body: "# Squad" });

  const missions = await api.listMissions();
  assert.equal(missions[0]?.goal, "Ship it");
});

test("a Daemon rejection keeps its machine-readable code", async () => {
  const { fetchImpl } = recordingFetch(() => ({
    status: 409,
    body: { error: { code: "primary_checkout_dirty", message: "commit or stash first" } },
  }));
  const api = createKuroApiClient({ baseUrl: "http://daemon.test", fetchImpl });
  await assert.rejects(api.acceptMission("m", "merge"), (error: unknown) => {
    assert.ok(error instanceof KuroApiError);
    assert.equal(error.status, 409);
    assert.equal(error.code, "primary_checkout_dirty");
    assert.equal(error.message, "commit or stash first");
    return true;
  });
});

test("the delivery boundary and member editing are pure state rules", () => {
  assert.equal(canAccept({ state: "waiting", waitingReason: "acceptance" }), true);
  assert.equal(canAccept({ state: "waiting", waitingReason: "input" }), false);
  assert.equal(canAccept({ state: "running", waitingReason: null }), false);

  const members = addMember([]);
  assert.equal(members.length, 1);
  assert.equal(members[0]?.permissionMode, "read-only", "a new specialist is never writable by default");
  const renamed = replaceMember(members, 0, { name: "coder-a", harness: "codex" });
  assert.equal(renamed[0]?.name, "coder-a");
  assert.equal(members[0]?.name, "member-1", "editing never mutates the input");
  assert.deepEqual(removeMember(renamed, 0), []);

  assert.deepEqual(criteriaFromText("  ships \n\n passes tests \n"), ["ships", "passes tests"]);
  assert.equal(textFromCriteria(["a", "b"]), "a\nb");
  assert.equal(preview("  a  very\n long idea  ", 10), "a very lo…");
});
