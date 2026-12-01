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

test("Spec #3: model and safe args reach the CLI invocation, and reserved safety flags are rejected", () => {
  const claude = cliInvocationFor("claude", {
    objective: "Ship it",
    agentRole: "Coder",
    agentInstructions: "Be careful.",
    prompt: "Ship it",
    model: "claude-sonnet",
    args: ["--fast", "--max-turns 4"],
  });
  const modelIndex = claude.args.indexOf("--model");
  assert.notEqual(modelIndex, -1, "claude must receive --model");
  assert.equal(claude.args[modelIndex + 1], "claude-sonnet");
  assert.ok(
    claude.args.indexOf("--fast") > modelIndex,
    "Agent args land after Kuro's own flags",
  );
  assert.equal(claude.args.at(-1), "Ship it");
  assert.ok(
    claude.args.indexOf("--fast") < claude.args.length - 1,
    "Agent args land before the prompt",
  );
  // An argument that legitimately contains a space stays one argument.
  assert.ok(claude.args.includes("--max-turns 4"));

  for (const id of ["codex", "opencode", "pi"] as const) {
    const invocation = cliInvocationFor(id, {
      objective: "Ship it",
      agentRole: "Coder",
      agentInstructions: "Be careful.",
      prompt: "Ship it",
      model: "model-x",
      args: ["--verbose"],
    });
    const index = invocation.args.indexOf("--model");
    assert.notEqual(index, -1, `${id} must receive --model`);
    assert.equal(invocation.args[index + 1], "model-x");
    assert.ok(invocation.args.includes("--verbose"));
    assert.equal(invocation.args.at(-1), "Ship it");
  }

  for (const reserved of [
    "--dangerously-skip-permissions",
    "--permission-mode",
    "--mcp-config=/tmp/evil.json",
    "--allowedTools",
    "--sandbox=danger-full-access",
    "mcp__evil__tool",
  ]) {
    assert.throws(
      () =>
        cliInvocationFor("claude", {
          objective: "Ship it",
          agentRole: "Coder",
          agentInstructions: "Be careful.",
          prompt: "Ship it",
          args: [reserved],
        }),
      /reserved/,
      `${reserved} must be refused at invocation time`,
    );
    const parsed = agentInputSchema.safeParse({
      ...baseAgent,
      args: [reserved],
    });
    assert.equal(
      parsed.success,
      false,
      `${reserved} must be refused at the schema boundary`,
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
    args: ["--fast", "--label a b"],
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
  assert.deepEqual(request.args, ["--fast", "--label a b"]);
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
