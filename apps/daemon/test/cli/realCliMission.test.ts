import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type {
  ChangeSetRecord,
  HarnessDescriptor,
  MissionDetail,
  MissionRecord,
  MissionTurnRecord,
  ProjectBinding,
} from "@kuro/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createDaemon } from "../../src/daemon.ts";
import { CliHarnessAdapter } from "../../src/harness/cliAdapter.ts";
import { FakeHarnessAdapter } from "../../src/harness/fakeAdapter.ts";
import { waitForLeaderSettled } from "../../src/benchmark/runner.ts";
import { LocalHarnessDiscovery } from "../../src/harness/discovery.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  repositoryFingerprint,
  runGit,
  waitFor,
} from "../helpers.ts";

/**
 * Opt-in real-CLI verification (Issue #11, ADR-0014).
 *
 * `pnpm test` NEVER touches a real CLI: this file lives under `test/cli/`, which
 * the deterministic suite does not run, and it skips unless
 * `KURO_REAL_CLI_TESTS=1` (set by `pnpm test:cli`). Everything here executes the
 * real installed `claude` and `codex` binaries against real Git repositories.
 *
 * Two things are verified:
 *  1. each adapter's real invocation, streamed JSON parser, and token accounting;
 *  2. a real end-to-end Squad Mission where a real `claude` Leader delegates
 *     through the Commander MCP surface to a real `codex` Worker in an isolated
 *     worktree, producing a verifiable, commit-bounded ChangeSet.
 */

const REAL_CLI_ENABLED = process.env.KURO_REAL_CLI_TESTS === "1";
const HARNESS_TIMEOUT_MS = 240_000;
const MISSION_TIMEOUT_MS = 15 * 60_000;

/**
 * A local CLI can be installed but unauthenticated. That is an operator setup
 * problem, not an adapter defect, so the opt-in suite reports it and moves on
 * instead of pretending the integration works.
 */
function isAuthFailure(reason: string | null | undefined): boolean {
  // Concrete CLI wording only. A broad `unauthorized`/`api key` match would also
  // swallow genuine adapter bugs (a rejected request shape, a bad header), so it
  // is deliberately not used.
  return /not logged in|please run \/login|login required|authentication required|no api key (?:found|configured)|invalid api key|missing api key|invalid_authentication/i.test(
    reason ?? "",
  );
}

let discovery: Promise<HarnessDescriptor[]> | null = null;
function descriptors(): Promise<HarnessDescriptor[]> {
  discovery ??= new LocalHarnessDiscovery().discover();
  return discovery;
}

async function installedDescriptor(
  id: "claude" | "codex",
): Promise<HarnessDescriptor | null> {
  const found = (await descriptors()).find((descriptor) => descriptor.id === id);
  return found?.installed ? found : null;
}

const skip = REAL_CLI_ENABLED
  ? false
  : "opt-in only: run `pnpm test:cli` (KURO_REAL_CLI_TESTS=1)";

test("real claude and codex adapters stream a terminal event and report tokens", { skip }, async (t) => {
  const root = await makeTempDir("real-cli-adapters");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root, "adapter-repo");

  let tested = 0;
  // Tracked separately so the final skip reason is accurate: "none installed" and
  // "installed but not signed in" are different problems an operator must fix
  // differently.
  const missing: string[] = [];
  const unauthenticated: string[] = [];
  for (const id of ["claude", "codex"] as const) {
    const descriptor = await installedDescriptor(id);
    if (descriptor === null) {
      missing.push(id);
      t.diagnostic(`${id} is not installed; skipping its adapter smoke test`);
      continue;
    }

    const adapter = new CliHarnessAdapter(descriptor);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HARNESS_TIMEOUT_MS);
    const events: string[] = [];
    let output = "";
    let failure: string | null = null;
    let completed = false;
    let tokenUsage = false;
    try {
      for await (const event of adapter.run(
        {
          missionId: "real-cli-smoke",
          taskId: null,
          workerRunId: null,
          projectId: "real-cli-project",
          projectPath: repo,
          agentId: "real-cli-smoke-agent",
          agentRole: "Smoke test harness",
          agentInstructions:
            "You are verifying a CLI integration. Answer in one short line.",
          harnessId: id,
          objective: "Reply with exactly: KURO_SMOKE_OK",
          contextPrompt: "Reply with exactly: KURO_SMOKE_OK",
          permissionMode: "read-only",
          continuity: {
            mode: "fresh",
            nativeSessionId: null,
            handoffPacketId: null,
            turnIndex: 0,
            reason: null,
          },
        },
        controller.signal,
      )) {
        events.push(event.type);
        if (event.type === "output") output += event.text;
        if (event.type === "token_usage") tokenUsage = true;
        if (event.type === "completed") completed = true;
        if (event.type === "failed") failure = event.reason;
      }
    } finally {
      clearTimeout(timer);
    }
    const detail = `${id} events=${events.join(",")} failure=${failure ?? "none"} output=${output.slice(0, 400)}`;
    if (isAuthFailure(failure)) {
      unauthenticated.push(`${id}: ${failure ?? "not authenticated"}`);
      t.diagnostic(`${id} is installed but not authenticated; skipping: ${failure}`);
      continue;
    }
    assert.equal(
      failure,
      null,
      `${id} must not fail during a trivial read-only run: ${detail}`,
    );
    assert.equal(completed, true, `${id} must report a completed terminal event: ${detail}`);
    assert.equal(
      tokenUsage,
      true,
      `${id} declares tokenUsage and must stream a usage event: ${detail}`,
    );
    // The run must never leak a child process or touch the repository.
    assert.equal(
      await runGit(repo, ["status", "--porcelain"]),
      "",
      `${id} must not modify the Project checkout in read-only mode`,
    );
    // Counted ONLY after a real authenticated run passed, so a machine with
    // every CLI unauthenticated skips instead of passing vacuously.
    tested += 1;
  }
  if (tested === 0) {
    // A vacuous pass would claim the adapter plumbing works on a machine where
    // no CLI was ever executed. The reason names exactly what is wrong.
    t.skip(
      unauthenticated.length > 0
        ? `installed but not authenticated: ${unauthenticated.join("; ")}`
        : `no tested CLI is installed (missing: ${missing.join(", ")})`,
    );
  }
});

test("a real claude Leader delegates to a real codex Worker and delivers a verifiable ChangeSet", { skip }, async (t) => {
  const claude = await installedDescriptor("claude");
  const codex = await installedDescriptor("codex");
  if (claude === null || codex === null) {
    t.skip("both claude and codex must be installed for the end-to-end smoke test");
    return;
  }

  const root = await makeTempDir("real-cli-mission");
  const repo = await makeGitRepository(root, "real-cli-repo");
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    externalSkillsDirs: [],
    // Real discovery selects the installed CLIs; no adapter is injected here.
    defaultWorkerTimeoutMs: MISSION_TIMEOUT_MS,
    // A real Mission must not silently teach Habits in a smoke test.
    evolutionReflection: false,
    idleDream: false,
    historyScan: false,
  });
  t.after(async () => {
    await daemon.stop();
    await removeDir(root);
  });
  const { url } = await daemon.start();
  const before = await repositoryFingerprint(repo);

  const project = await postJson<ProjectBinding & { mode: string }>(
    `${url}/api/projects`,
    {
      name: "Real CLI Project",
      path: repo,
      squadId: "starter-squad",
    },
  );
  assert.equal(project.status, 201);
  assert.equal(project.body.mode, "squad");

  const objective = [
    "Deliver one tiny, verifiable change in this repository.",
    "",
    "Use the Commander MCP tools in this exact order:",
    "1. worker_dispatch with agentId \"coder\", objective \"Create the file KURO_SMOKE.md containing exactly the single line: real claude leader -> real codex worker\", writeScope [\"KURO_SMOKE.md\"].",
    "2. worker_status until that Worker Run is completed.",
    "3. mission_integrate.",
    "4. mission_verify with verdict \"approved\", integrated true, summary \"Smoke delivery verified\".",
    "5. mission_complete with summary \"Smoke delivery ready\".",
    "",
    "Do not dispatch any other Agent and do not modify any other file.",
  ].join("\n");

  const started = await postJson<{ mission: MissionRecord }>(`${url}/api/missions`, {
    projectId: project.body.id,
    objective,
  });
  assert.equal(started.status, 202);

  const detail = await waitFor(
    async () => {
      const response = await getJson<MissionDetail>(
        `${url}/api/missions/${started.body.mission.id}`,
      );
      const state = response.body.mission.state;
      return state === "awaiting_acceptance" ||
        state === "completed" ||
        state === "failed" ||
        state === "interrupted"
        ? response.body
        : null;
    },
    { label: "the real Squad Mission to settle", timeoutMs: MISSION_TIMEOUT_MS, intervalMs: 500 },
  );

  const evidence = JSON.stringify({
    state: detail.mission.state,
    failureReason: detail.mission.failureReason,
    tasks: detail.tasks.map((task) => ({ objective: task.objective, state: task.state })),
    workerRuns: detail.workerRuns.map((run) => ({
      agentId: run.agentId,
      harnessId: run.harnessId,
      state: run.state,
      failureReason: run.failureReason,
    })),
    changeSets: detail.changeSets.map((changeSet) => changeSet.changedFiles),
    friction: detail.friction.map((record) => record.message),
  });
  if (
    detail.mission.state === "failed" &&
    isAuthFailure(detail.mission.failureReason)
  ) {
    // An unauthenticated local CLI cannot run a real Mission. Surface exactly
    // why, and let a developer log in and re-run `pnpm test:cli`.
    t.skip(
      `a real Harness is installed but not authenticated: ${detail.mission.failureReason}`,
    );
    return;
  }
  assert.ok(
    detail.mission.state === "awaiting_acceptance" || detail.mission.state === "completed",
    `the real Mission must complete: ${evidence}`,
  );

  const changeSet: ChangeSetRecord | undefined = detail.changeSets.at(-1);
  assert.ok(changeSet, `the real Worker Run must deliver a ChangeSet: ${evidence}`);
  assert.deepEqual(changeSet.changedFiles, ["KURO_SMOKE.md"]);
  // The delivery is a REAL commit inside the Project's object database.
  assert.equal(
    await runGit(repo, ["cat-file", "-t", changeSet.headCommit]),
    "commit",
  );
  const committed = await runGit(repo, [
    "show",
    `${changeSet.headCommit}:KURO_SMOKE.md`,
  ]);
  assert.equal(
    committed,
    "real claude leader -> real codex worker",
    `the Worker's delivery must match the Task objective: ${evidence}`,
  );
  // A Worker Run is attributed to the codex Agent in an isolated worktree, and a
  // Leader Session to claude: that is the whole point of the smoke test.
  assert.ok(
    detail.workerRuns.some(
      (run) => run.agentId === "coder" && run.harnessId === "codex",
    ),
    `the coder Worker Run must run on codex: ${evidence}`,
  );
  // The Mission can reach `awaiting_acceptance` MID-TURN (a Commander tool call
  // moved it), while the Leader Harness is still streaming its final assistant
  // message. Reading the transcript before TRUE Leader-turn settlement would race
  // that write, so the boundary the benchmark uses is awaited here too.
  await waitForLeaderSettled(url, detail.mission.id, MISSION_TIMEOUT_MS);

  // A Leader Session is NOT a Worker Run: its evidence lives in the persisted
  // canonical transcript, which records the Harness that produced each turn.
  const turns = await getJson<{ turns: MissionTurnRecord[] }>(
    `${url}/api/missions/${detail.mission.id}/turns`,
  );
  assert.equal(turns.status, 200);
  assert.ok(
    turns.body.turns.some(
      (turn) => turn.role === "assistant" && turn.harnessId === "claude",
    ),
    `the Leader Session must be a persisted claude turn: ${JSON.stringify(
      turns.body.turns.map((turn) => ({
        role: turn.role,
        harnessId: turn.harnessId,
      })),
    )}`,
  );
  assert.ok(
    turns.body.turns.some(
      (turn) => turn.role === "user" && /Worker|deliver/i.test(turn.content),
    ),
    "the Mission objective must be the opening user turn of the Leader Session",
  );
  // The primary checkout is still pristine until a human accepts the delivery.
  const after = await repositoryFingerprint(repo);
  assert.deepEqual(after.status, before.status);
  assert.equal(after.head, before.head);

  if (detail.mission.state === "awaiting_acceptance") {
    const accepted = await postJson<{ mission: MissionRecord }>(
      `${url}/api/missions/${detail.mission.id}/acceptance/keep-branch`,
      { name: "real-cli-smoke" },
    );
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.mission.state, "completed");
  }
});

test("a real codex Worker delivers a commit-bounded ChangeSet from an isolated worktree", { skip }, async (t) => {
  const codex = await installedDescriptor("codex");
  if (codex === null) {
    t.skip("codex must be installed for the real Worker smoke test");
    return;
  }

  const root = await makeTempDir("real-cli-worker");
  const repo = await makeGitRepository(root, "real-worker-repo");

  // The Leader is scripted over the REAL Commander MCP endpoint (so the Daemon
  // contract is exercised exactly as an external Harness would); only the Worker
  // is a real CLI. That isolates the real-Worker half of the end-to-end path.
  const leader = new FakeHarnessAdapter({
    id: "claude",
    onRun: async (request) => {
      const server = request.mcpServers?.[0];
      assert.ok(server, "the Leader Session must receive the Commander endpoint");
      const client = new Client({ name: "real-worker-leader", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: server.headers ?? {} },
      });
      await client.connect(transport);
      const call = async (
        name: string,
        args: Record<string, unknown> = {},
      ): Promise<Record<string, unknown>> => {
        const result = (await client.callTool({ name, arguments: args })) as {
          content?: { type: string; text?: string }[];
          isError?: boolean;
        };
        const text = result.content?.find((entry) => entry.type === "text")?.text;
        if (result.isError) throw new Error(text ?? `Commander tool ${name} failed`);
        assert.ok(text, `Commander tool ${name} returned no JSON`);
        return JSON.parse(text) as Record<string, unknown>;
      };
      try {
        const dispatched = (await call("worker_dispatch", {
          objective:
            "Create the file KURO_SMOKE.md whose entire content is exactly one line: real codex worker ok",
          acceptanceCriteria: ["KURO_SMOKE.md contains exactly the requested line"],
          writeScope: ["KURO_SMOKE.md"],
          agentId: "coder",
        })) as { workerRunId: string };
        const deadline = Date.now() + HARNESS_TIMEOUT_MS;
        let state = "";
        while (Date.now() < deadline) {
          const status = (await call("worker_status", {
            workerRunId: dispatched.workerRunId,
          })) as { workerRun: { state: string }; friction?: { message: string }[] };
          state = status.workerRun.state;
          if (["completed", "failed", "cancelled", "timed_out", "interrupted"].includes(state)) {
            if (state !== "completed") {
              throw new Error(
                `real codex Worker Run ended ${state}: ${(status.friction ?? [])
                  .map((record) => record.message)
                  .join("; ")}`,
              );
            }
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        await call("mission_integrate");
        await call("mission_verify", {
          verdict: "approved",
          summary: "Real codex delivery verified",
          integrated: true,
        });
        await call("mission_complete", { summary: "Real codex delivery ready" });
      } finally {
        await client.close().catch(() => undefined);
      }
    },
  });

  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot: path.join(root, "worktrees"),
    port: 0,
    externalSkillsDirs: [],
    defaultWorkerTimeoutMs: HARNESS_TIMEOUT_MS,
    evolutionReflection: false,
    idleDream: false,
    historyScan: false,
    adapters: [
      leader,
      new CliHarnessAdapter(codex),
      // The Reviewer/researcher are not used by this Mission.
      new FakeHarnessAdapter({ id: "opencode" }),
      new FakeHarnessAdapter({ id: "pi" }),
    ],
  });
  t.after(async () => {
    await daemon.stop();
    await removeDir(root);
  });
  const { url } = await daemon.start();
  const before = await repositoryFingerprint(repo);
  const project = await postJson<ProjectBinding & { mode: string }>(
    `${url}/api/projects`,
    { name: "Real Worker Project", path: repo, squadId: "starter-squad" },
  );
  assert.equal(project.status, 201);

  const started = await postJson<{ mission: MissionRecord }>(`${url}/api/missions`, {
    projectId: project.body.id,
    objective: "Deliver one file with a real codex Worker",
  });
  assert.equal(started.status, 202);
  const detail = await waitFor(
    async () => {
      const response = await getJson<MissionDetail>(
        `${url}/api/missions/${started.body.mission.id}`,
      );
      const state = response.body.mission.state;
      return ["awaiting_acceptance", "completed", "failed", "interrupted"].includes(state)
        ? response.body
        : null;
    },
    { label: "the real Worker Mission to settle", timeoutMs: MISSION_TIMEOUT_MS, intervalMs: 500 },
  );

  const evidence = JSON.stringify({
    state: detail.mission.state,
    failureReason: detail.mission.failureReason,
    workerRuns: detail.workerRuns.map((run) => ({
      agentId: run.agentId,
      harnessId: run.harnessId,
      state: run.state,
      failureReason: run.failureReason,
      worktreePath: run.worktreePath,
      branch: run.branch,
    })),
    friction: detail.friction.map((record) => record.message),
  });
  if (
    detail.mission.state === "failed" &&
    isAuthFailure(detail.mission.failureReason)
  ) {
    t.skip(`codex is installed but not authenticated: ${detail.mission.failureReason}`);
    return;
  }
  assert.ok(
    detail.mission.state === "awaiting_acceptance" || detail.mission.state === "completed",
    `the real Worker Mission must complete: ${evidence}`,
  );

  const workerRun = detail.workerRuns.find((run) => run.agentId === "coder");
  assert.ok(workerRun, `the coder Worker Run must exist: ${evidence}`);
  assert.equal(workerRun.harnessId, "codex");
  assert.ok(workerRun.worktreePath, "a writable Worker Run needs a real worktree");
  assert.match(
    workerRun.worktreePath,
    /worktrees/,
    "the checkout must live under the Daemon-managed worktrees root",
  );
  const changeSet = detail.changeSets.find(
    (entry) => entry.workerRunId === workerRun.id,
  );
  assert.ok(changeSet, `the real Worker Run must deliver a ChangeSet: ${evidence}`);
  assert.deepEqual(changeSet.changedFiles, ["KURO_SMOKE.md"]);
  assert.equal(
    await runGit(repo, ["cat-file", "-t", changeSet.headCommit]),
    "commit",
    "the delivery must be a real commit in the Project's object database",
  );
  assert.equal(
    await runGit(repo, ["show", `${changeSet.headCommit}:KURO_SMOKE.md`]),
    "real codex worker ok",
    `the real Worker's delivery must match the Task objective: ${evidence}`,
  );
  // The primary checkout stays pristine until a human accepts the delivery.
  const after = await repositoryFingerprint(repo);
  assert.equal(after.head, before.head);
  assert.equal(after.status, before.status);
});

test("the opt-in suite is only reachable with explicit consent, and the Daemon still publishes its token file", { skip }, async (t) => {
  // Defensive check that this suite is only reachable with explicit consent.
  assert.equal(process.env.KURO_REAL_CLI_TESTS, "1");
  const root = await makeTempDir("real-cli-token");
  t.after(() => removeDir(root));
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    externalSkillsDirs: [],
    evolutionReflection: false,
  });
  t.after(() => daemon.stop());
  await daemon.start();
  const published = await readFile(daemon.paths.controlTokenPath, "utf8");
  assert.equal(published.trim(), daemon.controlToken);
});
