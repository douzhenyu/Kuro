import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { HarnessRunRequest, LaunchProposal, MissionV2Record } from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { makeGitRepository, makeTempDir, postJson, removeDir, runGit, waitFor } from "./helpers.ts";

const execFileAsync = promisify(execFile);
type ControlAnswer = { status: number; body: unknown };

/** Calls the real control plane exactly as a Harness would (env token). */
async function control(request: HarnessRunRequest, route: string, body: unknown): Promise<ControlAnswer> {
  const env = request.controlEnv ?? {};
  const response = await fetch(`${env.KURO_API_URL ?? ""}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.KURO_SESSION_TOKEN ?? ""}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

function member(name: string, role: string, permissionMode: "read-only" | "workspace-write") {
  return { name, role, harness: "claude" as const, skills: [], permissionMode };
}

function proposal(workspace: string, mode: "solo" | "squad"): LaunchProposal {
  return {
    mode,
    workspace,
    brief: { goal: "Add a health endpoint", acceptanceCriteria: ["GET /health answers 200"] },
    teamDraft: mode === "squad"
      ? { leader: member("leader", "Coordinator", "read-only"),
          members: [member("coder-a", "Developer", "workspace-write"), member("coder-b", "Developer", "workspace-write")] }
      : { leader: member("solo", "Engineer", "workspace-write"), members: [] },
  };
}

function outcome(summary: string, artifacts: string[]): string {
  return `\`\`\`json\n${JSON.stringify({ summary, artifacts, decisions: [`${summary} decided`], rejected: [] })}\n\`\`\`\n`;
}

interface Script {
  proposal: LaunchProposal;
  /** Records the fenced replay and the ask_human probe for later assertions. */
  conflicts: number[];
  readAfterAsk: number;
  cliStdout: string;
}

/**
 * Boots a real Daemon and a real business repo with ONE scripted Fake Harness
 * that behaves like a real Agent: it calls the control plane over loopback with
 * the injected session token, writes files inside its checkout, and returns the
 * structured outcome contract.
 */
async function setup(t: TestContext, mode: "solo" | "squad" = "squad") {
  const root = await makeTempDir("brainv2-orchestration");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);
  const script: Script = { proposal: proposal(businessRepo, mode), conflicts: [], readAfterAsk: 0, cliStdout: "" };
  const cli = path.resolve(import.meta.dirname, "..", "src", "bin", "kuro-ctl.ts");
  const adapter = new FakeHarnessAdapter({
    id: "claude",
    eventsFor: (request) => request.agentId.startsWith("coder")
      ? [{ type: "output", text: outcome(`wrote ${request.agentId}.txt`, [`${request.agentId}.txt`]) },
          { type: "completed", summary: `delivered ${request.agentId}` }]
      : undefined,
    onRun: async (request) => {
      if (request.agentId === "main") {
        await control(request, "/control/v2/propose-launch", script.proposal);
        return;
      }
      if (request.agentId === "leader") {
        if (request.objective.startsWith("Sub-tasks finished")) return;
        const tasks = {
          tasks: [
            { agentId: "coder-a", objective: "write coder-a.txt", writeScope: ["coder-a.txt"], runVerify: false },
            { agentId: "coder-beta", objective: "write coder-beta.txt", writeScope: ["coder-beta.txt"], runVerify: false },
          ],
          idempotencyKey: "batch-once",
        };
        const first = await control(request, "/control/v2/delegate", tasks);
        assert.equal(first.status, 200, JSON.stringify(first.body));
        assert.equal((first.body as { status: string }).status, "dispatched");
        const replay = await control(request, "/control/v2/delegate", tasks);
        script.conflicts.push(replay.status);
        return;
      }
      if (request.agentId === "leader-ask") {
        if (request.objective.startsWith("Use GET")) return;
        const asked = await control(request, "/control/v2/ask-human", { question: "Which endpoint shape?" });
        assert.equal(asked.status, 200);
        const blocked = await control(request, "/control/v2/read-context", { target: "rules/x.md" });
        script.readAfterAsk = blocked.status;
        return;
      }
      if (request.agentId === "leader-cli") {
        const env = request.controlEnv ?? {};
        const invoke = (): Promise<{ stdout: string }> =>
          execFileAsync(process.execPath, [cli, "ask", "Which database?"], { env: { ...process.env, ...env } });
        let lastError = "";
        for (let attempt = 0; attempt < 3 && script.cliStdout === ""; attempt += 1) {
          try {
            script.cliStdout = (await invoke()).stdout;
          } catch (error) {
            // Only a spawn-level failure is retried: a control-plane rejection
            // is deterministic and fails the assertion below every time.
            lastError = (error as { stderr?: string }).stderr ?? String(error);
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        if (script.cliStdout === "") script.cliStdout = `FAILED ${lastError}`;
        return;
      }
      await writeFile(path.join(request.projectPath, `${request.agentId}.txt`), "delivered\n", "utf8");
    },
  });
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    adapters: [adapter],
    externalSkillsDirs: [],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  return { daemon, url, businessRepo, script, adapter, controlToken: daemon.controlToken };
}

async function missionUntil(url: string, missionId: string, predicate: (mission: MissionV2Record) => boolean) {
  return waitFor(async () => {
    const response = await fetch(`${url}/api/v2/missions/${missionId}`);
    const body = (await response.json()) as { mission: MissionV2Record };
    return predicate(body.mission) ? body.mission : null;
  }, { label: `Mission ${missionId} to settle`, timeoutMs: 20_000 });
}

/** Runs one intake to a launched Mission with the scripted proposal. */
async function launch(url: string, idea: string): Promise<{ intakeId: string; missionId: string }> {
  const started = await postJson<{ intake: { id: string } }>(`${url}/api/v2/intakes`, { idea });
  assert.equal(started.status, 201);
  const confirmed = await postJson<{ mission: { id: string } }>(`${url}/api/v2/intakes/${started.body.intake.id}/confirm`, {});
  assert.equal(confirmed.status, 200);
  return { intakeId: started.body.intake.id, missionId: confirmed.body.mission.id };
}

test("idea-first loop: intake, hand-edited proposal, fenced delegate, merge acceptance, squad blueprint", async (t) => {
  const { url, businessRepo, script, controlToken } = await setup(t);
  const started = await postJson<{ intake: { id: string; status: string } }>(`${url}/api/v2/intakes`, { idea: "Add a health endpoint" });
  assert.equal(started.status, 201);
  const intakeId = started.body.intake.id;
  const proposed = await fetch(`${url}/api/v2/intakes/${intakeId}`).then((r) => r.json()) as { intake: { status: string } };
  assert.equal(proposed.intake.status, "proposed", "the Main Agent proposed instead of launching");

  // The human renames and reconfigures a member on the editable card.
  const patched = await fetch(`${url}/api/v2/intakes/${intakeId}/proposal`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ teamDraft: { members: [member("coder-a", "Developer", "workspace-write"), member("coder-beta", "Developer", "workspace-write")] } }),
  });
  assert.equal(patched.status, 200);
  const confirmed = await postJson<{ mission: MissionV2Record }>(`${url}/api/v2/intakes/${intakeId}/confirm`, {});
  assert.equal(confirmed.status, 200);
  const missionId = confirmed.body.mission.id;

  const waiting = await missionUntil(url, missionId, (mission) => mission.waitingReason === "acceptance");
  assert.equal(waiting.mode, "squad");
  assert.deepEqual(script.conflicts, [409], "a fenced replay never dispatches twice");

  const detail = await fetch(`${url}/api/v2/missions/${missionId}`).then((r) => r.json()) as {
    tasks: { state: string; outcome: { commit: string | null } | null }[];
    brief: { artifacts: { paths: string[] }[] };
  };
  assert.equal(detail.tasks.length, 2, "the replay created no extra task");
  assert.ok(detail.tasks.every((task) => task.state === "done" && task.outcome?.commit), JSON.stringify(detail.tasks));
  assert.equal(detail.brief.artifacts.length, 2, "both outcomes reached the shared Brief");
  assert.equal(
    await readFile(path.join(waiting.worktreePath ?? "", "coder-a.txt"), "utf8").catch(() => null),
    "delivered\n",
    "the parallel sub-checkout was merged back into the Mission worktree",
  );

  // A dirty primary checkout can never be merged into.
  await writeFile(path.join(businessRepo, "dirty.txt"), "uncommitted\n", "utf8");
  const dirty = await postJson<{ error: { code: string } }>(
    `${url}/api/v2/missions/${missionId}/accept`, { strategy: "merge" },
    { authorization: `Bearer ${controlToken}` },
  );
  assert.equal(dirty.status, 409);
  assert.equal(dirty.body.error.code, "primary_checkout_dirty");
  await rm(path.join(businessRepo, "dirty.txt"), { force: true });

  const accepted = await postJson<{ mission: MissionV2Record }>(
    `${url}/api/v2/missions/${missionId}/accept`, { strategy: "merge" },
    { authorization: `Bearer ${controlToken}` },
  );
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.mission.state, "done");
  assert.equal(await readFile(path.join(businessRepo, "coder-a.txt"), "utf8"), "delivered\n");
  assert.equal(await runGit(businessRepo, ["status", "--porcelain"]), "", "the primary checkout is clean after merge");

  const saved = await postJson<{ squad: { id: string; relativePath: string } }>(`${url}/api/v2/squads/save`, {
    squad: { name: "Delivery Squad", leader: "leader", members: ["coder-a", "coder-b"], description: "Reusable" },
  });
  assert.equal(saved.status, 201);
  assert.match(saved.body.squad.relativePath, /^squads\/delivery-squad\.md$/);
});

test("solo mode delivers straight to acceptance without any AI review", async (t) => {
  const { url } = await setup(t, "solo");
  const { missionId } = await launch(url, "Ship a small fix");
  const waiting = await missionUntil(url, missionId, (mission) => mission.waitingReason === "acceptance");
  assert.equal(waiting.mode, "solo");
  const detail = await fetch(`${url}/api/v2/missions/${missionId}`).then((r) => r.json()) as { tasks: unknown[] };
  assert.deepEqual(detail.tasks, [], "a Solo Mission delegates nothing");
});

test("ask_human fences the session, parks the Mission, and a human reply resumes it", async (t) => {
  const { url, script } = await setup(t);
  const intake = await postJson<{ intake: { id: string } }>(`${url}/api/v2/intakes`, { idea: "Ask first" });
  await fetch(`${url}/api/v2/intakes/${intake.body.intake.id}/proposal`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ teamDraft: { leader: member("leader-ask", "Coordinator", "read-only"), members: [] } }),
  });
  const confirmed = await postJson<{ mission: MissionV2Record }>(`${url}/api/v2/intakes/${intake.body.intake.id}/confirm`, {});
  const missionId = confirmed.body.mission.id;
  const parked = await missionUntil(url, missionId, (mission) => mission.waitingReason === "input");
  assert.equal(parked.waitingPrompt, "Which endpoint shape?");
  // The Mission parks the moment `ask_human` lands; the probing turn then makes
  // one more control call, so wait for it instead of racing the event loop.
  await waitFor(async () => (script.readAfterAsk === 0 ? null : true), { label: "the post-ask probe" });
  assert.equal(script.readAfterAsk, 409, "every later control call answers 409 session_fenced");

  const replied = await postJson<{ mission: MissionV2Record }>(`${url}/api/v2/missions/${missionId}/messages`, { message: "Use GET /health" });
  assert.equal(replied.status, 200);
  const resumed = await missionUntil(url, missionId, (mission) => mission.state === "waiting" && mission.waitingReason !== null);
  assert.notEqual(resumed.waitingPrompt, "Which endpoint shape?", "the human answer woke a new turn");
});

test("kuro-ctl drives the same control plane for a non-MCP Harness", async (t) => {
  const { url, script } = await setup(t);
  const intake = await postJson<{ intake: { id: string } }>(`${url}/api/v2/intakes`, { idea: "Use the CLI" });
  await fetch(`${url}/api/v2/intakes/${intake.body.intake.id}/proposal`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ teamDraft: { leader: member("leader-cli", "Coordinator", "read-only"), members: [] } }),
  });
  const confirmed = await postJson<{ mission: MissionV2Record }>(`${url}/api/v2/intakes/${intake.body.intake.id}/confirm`, {});
  const missionId = confirmed.body.mission.id;
  const parked = await missionUntil(url, missionId, (mission) => mission.waitingReason === "input");
  assert.equal(parked.waitingPrompt, "Which database?");
  // The Mission parks as soon as the CLI's HTTP call lands; wait for the real
  // child process to flush its own stdout before asserting on it.
  await waitFor(async () => (script.cliStdout === "" ? null : true), { label: "kuro-ctl stdout" });
  assert.match(script.cliStdout, /waiting_for_human/, "the real kuro-ctl subprocess reached the Daemon");
});

test("startup recovery marks a residual running Mission and its sub-tasks interrupted", async (t) => {
  const { daemon } = await setup(t);
  const db = daemon.store.rawDb();
  db.prepare(`INSERT INTO missions_v2 (id, project_id, project_path, mode, state, leader_agent_id, team_json, created_at, updated_at)
    VALUES ('crash-1', 'p', '/tmp/p', 'squad', 'running', 'leader', '[]', 'now', 'now')`).run();
  db.prepare(`INSERT INTO delegate_tasks_v2 (id, batch_id, mission_id, agent_id, role, objective, write_scope_json, run_verify, state, created_at)
    VALUES ('task-1', 'batch-1', 'crash-1', 'coder-a', 'Developer', 'work', '[]', 0, 'running', 'now')`).run();
  const recovered = daemon.missions.recoverInterrupted();
  assert.deepEqual(recovered, { missions: 1, tasks: 1 });
  assert.equal(daemon.missions.getMission("crash-1")?.state, "interrupted");
  const detail = daemon.missions.getMissionDetail("crash-1");
  assert.equal(detail?.tasks[0]?.state, "cancelled");
});

test("Run-level PermissionGateV2 parks a non-routine action until a human decides", async (t) => {
  const root = await makeTempDir("brainv2-permission");
  t.after(() => removeDir(root));
  const businessRepo = await makeGitRepository(root);
  const decisions: string[] = [];
  const adapter = new FakeHarnessAdapter({
    onRun: async (request) => {
      if (request.agentId === "main") {
        await control(request, "/control/v2/propose-launch", proposal(businessRepo, "solo"));
        return;
      }
      const gate = request.permissionGate;
      assert.ok(gate, "every Run is handed the v2 gate");
      const outcome = await gate.authorize({
        kind: "network", action: "https://example.com/docs", reason: "Read the upstream contract",
      });
      decisions.push(outcome.decision);
    },
    events: [
      { type: "output", text: outcome("consulted the docs", []) },
      { type: "completed", summary: "delivered" },
    ],
  });
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    adapters: [adapter],
    externalSkillsDirs: [],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();

  const { missionId } = await launch(url, "Consult the upstream docs");
  const pending = await waitFor(async () => {
    const body = (await fetch(`${url}/api/v2/permissions`).then((r) => r.json())) as {
      pending: { id: string; missionId: string; kind: string; state: string }[];
    };
    const request = body.pending.find((entry) => entry.missionId === missionId);
    return request === undefined ? null : request;
  }, { label: "the Run to park on the permission gate", timeoutMs: 20_000 });
  assert.equal(pending.kind, "network");
  assert.equal(pending.state, "pending");
  assert.deepEqual(decisions, [], "the Harness is parked, not auto-approved");

  const decided = await postJson<{ request: { state: string } }>(
    `${url}/api/v2/permissions/${pending.id}/decide`,
    { decision: "allow", note: "Only the public docs" },
  );
  assert.equal(decided.status, 200);
  assert.equal(decided.body.request.state, "allowed");
  await waitFor(async () => (decisions.some((entry) => entry === "allow") ? true : null), {
    label: "the parked Run to resume", timeoutMs: 20_000,
  });
});
