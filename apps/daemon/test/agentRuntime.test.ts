import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  agentInputSchema,
  type AgentInput,
  type HarnessRunRequest,
  type WorkerRunRecord,
} from "@kuro/core";
import { createDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import { cliInvocationFor } from "../src/harness/specs.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  runGit,
} from "./helpers.ts";

const baseAgent = {
  name: "Runtime Agent",
  role: "Runs a Harness",
  harness: "claude",
  skills: [],
  permissionMode: "read-only" as const,
  locked: false,
  args: [],
  worktreePreference: "auto" as const,
  instructions: "Do the thing.",
};

test("Spec #4/P1: a strict per-Harness allowlist gates Agent args at the schema AND the invocation", () => {
  const allowed: Record<string, string[]> = {
    claude: [
      "--effort",
      "high",
      "--max-turns",
      "4",
      "--max-budget-usd=2.5",
      "--fallback-model",
      "claude-haiku",
    ],
    codex: ["--color", "never"],
    opencode: ["--variant", "fast", "--thinking", "--log-level=DEBUG"],
    pi: ["--thinking", "medium", "--provider", "anthropic"],
  };
  for (const [harness, args] of Object.entries(allowed)) {
    const parsed = agentInputSchema.safeParse({
      ...baseAgent,
      harness,
      args,
    });
    assert.equal(
      parsed.success,
      true,
      `${harness} allowed flags must pass schema validation: ${
        parsed.success ? "" : parsed.error.issues[0]?.message
      }`,
    );
    const invocation = cliInvocationFor(harness as "claude", {
      objective: "Ship it",
      agentRole: "Coder",
      agentInstructions: "Be careful.",
      prompt: "Ship it",
      model: "model-x",
      args,
    });
    const modelIndex = invocation.args.indexOf("--model");
    assert.notEqual(modelIndex, -1, `${harness} must receive --model`);
    assert.equal(invocation.args[modelIndex + 1], "model-x");
    // Every allowed token reaches the real invocation unchanged and before the
    // prompt, after each flag Kuro owns.
    for (const argument of args) {
      const [flag] = argument.split("=");
      assert.ok(
        invocation.args.includes(argument) || invocation.args.includes(flag ?? argument),
        `${harness} must receive ${argument}`,
      );
    }
    assert.equal(invocation.args.at(-1), "Ship it");
  }

  const rejected: [string, string[]][] = [
    ["claude", [""]],
    ["claude", ["   "]],
    ["claude", ["--"]],
    ["claude", ["-e"]],
    ["claude", ["-c"]],
    ["claude", ["-t"]],
    ["claude", ["positional"]],
    ["claude", ["--extension", "x"]],
    ["claude", ["--tools", "read,grep"]],
    ["claude", ["--sandbox=danger-full-access"]],
    ["claude", ["--config", "/tmp/x"]],
    ["claude", ["--agent", "x"]],
    ["claude", ["--mcp-config=/tmp/evil.json"]],
    ["claude", ["--permission-mode", "plan"]],
    ["claude", ["--auto"]],
    ["claude", ["--effort"]],
    ["claude", ["--effort="]],
    ["claude", ["--max-turns", "0"]],
    ["claude", ["--max-turns", "-1"]],
    ["claude", ["--max-turns", "abc"]],
    ["claude", ["--max-budget-usd", "0"]],
    ["claude", ["--color=always"]],
    ["claude", ["line\nbreak"]],
    ["codex", ["--log-level=DEBUG"]],
    ["codex", ["--color", "purple"]],
    ["opencode", ["--thinking", "medium"]],
    ["opencode", ["--log-level", "debug"]],
    ["pi", ["--thinking"]],
    ["pi", ["--thinking", "ludicrous"]],
    ["pi", ["--provider", ""]],
  ];
  for (const [harness, args] of rejected) {
    const parsed = agentInputSchema.safeParse({
      ...baseAgent,
      harness,
      args,
    });
    assert.equal(
      parsed.success,
      false,
      `${harness} ${JSON.stringify(args)} must be refused at the schema boundary`,
    );
    assert.throws(
      () =>
        cliInvocationFor(harness as "claude", {
          objective: "Ship it",
          agentRole: "Coder",
          agentInstructions: "Be careful.",
          prompt: "Ship it",
          args,
        }),
      /not allowed/,
      `${harness} ${JSON.stringify(args)} must be refused at invocation time`,
    );
  }
});

test("Spec #3: a workspace-write Agent cannot opt out of worktree isolation", () => {
  const rejected = agentInputSchema.safeParse({
    ...baseAgent,
    permissionMode: "workspace-write",
    worktreePreference: "never",
  });
  assert.equal(rejected.success, false);
  assert.ok(
    !rejected.success &&
      rejected.error.issues.some((issue) => issue.path.join(".") === "args" || issue.path.join(".") === "worktreePreference"),
    "the refusal must identify the worktree constraint",
  );
  const allowed = agentInputSchema.safeParse({
    ...baseAgent,
    permissionMode: "workspace-write",
    worktreePreference: "auto",
  });
  assert.equal(allowed.success, true);
});

test("Spec #3: model, args, and a read-only `always` worktree preference reach a real Worker Run", async (t) => {
  const root = await makeTempDir("agent-runtime");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root, "runtime-repo");
  const requests: HarnessRunRequest[] = [];
  const adapter = new FakeHarnessAdapter({
    id: "codex",
    onRun: async (request) => {
      requests.push(request);
      // A read-only Agent does not write the repository; prove the run happened
      // in an isolated checkout instead.
      await writeFile(path.join(request.projectPath, "note.txt"), "ok\n", "utf8");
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

  const project = await postJson<{ id: string }>(`${url}/api/projects`, {
    name: "Runtime Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);

  const agent = await daemon.homeRepo.findAgent("code-reviewer");
  assert.ok(agent);
  const configured: AgentInput = {
    name: agent.name,
    role: agent.role,
    harness: "codex",
    skills: agent.skills,
    permissionMode: "read-only",
    locked: agent.locked,
    model: "gpt-5-codex",
    args: ["--color", "never"],
    worktreePreference: "always",
    instructions: agent.instructions,
  };
  await daemon.homeRepo.updateAgent("code-reviewer", configured);

  const mission = daemon.store.createMission({
    id: "mission-agent-runtime",
    projectId: project.body.id,
    objective: "Review inside an isolated worktree",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  // Worker Runs are only admitted while the Mission is executing.
  daemon.store.updateMissionState(mission.id, "planning");
  daemon.store.updateMissionState(mission.id, "executing");

  await daemon.dispatch.dispatch(mission.id, {
    objective: "Review the change",
    acceptanceCriteria: [],
    writeScope: [],
    dependsOn: [],
    agentId: "code-reviewer",
  });
  await daemon.dispatch.settledAll();

  const runs = daemon.store.listWorkerRuns(mission.id);
  assert.equal(runs.length, 1);
  const run = runs[0] as WorkerRunRecord;
  assert.equal(run.state, "completed");
  assert.ok(run.worktreePath, "a read-only `always` run gets an isolated worktree");
  assert.notEqual(run.worktreePath, project.body.id);
  assert.notEqual(path.resolve(run.worktreePath), path.resolve(businessRepo));
  assert.ok(
    run.worktreePath.startsWith(path.join(root, "worktrees")),
    "the worktree lives under the managed root",
  );
  assert.equal(
    await stat(run.worktreePath).then(
      () => true,
      () => false,
    ),
    false,
    "the disposable checkout is removed after the read-only run",
  );
  assert.equal(
    daemon.store.getChangeSetByWorkerRun(run.id),
    null,
    "a read-only run never creates a ChangeSet",
  );
  assert.equal(
    await runGit(businessRepo, ["branch", "--format=%(refname:short)"]),
    "main",
    "no Worker Run branch survives a read-only run",
  );
  assert.equal(
    await getJson<{ changeSets: unknown[] }>(
      `${url}/api/missions/${mission.id}/changesets`,
    ).then((response) => response.body.changeSets.length),
    0,
  );

  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.equal(request.model, "gpt-5-codex");
  assert.deepEqual(request.args, ["--color", "never"]);
  assert.equal(request.worktreePreference, "always");
  assert.equal(request.permissionMode, "read-only");
  assert.equal(
    path.resolve(request.projectPath),
    path.resolve(run.worktreePath),
    "the Harness runs inside the provisioned worktree",
  );

  // The business repository still holds no trace of Kuro's run.
  assert.equal(await runGit(businessRepo, ["status", "--porcelain"]), "");
  assert.equal(await readFile(path.join(businessRepo, "src.ts"), "utf8"), "export const answer = 42;\n");
});
