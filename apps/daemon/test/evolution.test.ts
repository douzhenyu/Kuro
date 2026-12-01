import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type {
  EvolutionEvent,
  EvolutionInspection,
  EvolutionRecord,
  HarnessRunRequest,
  HarnessStreamEvent,
  MissionDetail,
  MissionRecord,
} from "@kuro/core";
import { splitFrontmatter } from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  getJson,
  makeGitRepository,
  makeTempDir,
  postJson,
  readMissionSse,
  removeDir,
  runGit,
} from "./helpers.ts";

/** One deterministic reflection answer, scripted per Mission objective. */
interface ReflectionScript {
  /** Matched against the reflection prompt, which embeds the evidence. */
  missionObjective: string;
  answer: string;
}

const UNLOCKED_HABIT_ID = "project-conventions";
const UNLOCKED_HABIT_PATH = "habits/global/project-conventions.md";
const LOCKED_HABIT_ID = "verify-before-done";

function reflectionEvents(answer: string): HarnessStreamEvent[] {
  return [
    { type: "output", text: `${answer}\n` },
    { type: "token_usage", inputTokens: 900, outputTokens: 120 },
    { type: "completed", summary: "reflection recorded" },
  ];
}

/** True for the post-Mission reflection turn (no Task and no Worker Run). */
function isReflection(request: HarnessRunRequest): boolean {
  return request.taskId === null && request.workerRunId === null;
}

async function setup(
  t: TestContext,
  options: {
    reflections: ReflectionScript[];
    /** Friction the scripted Mission observes before it completes. */
    friction?: (request: HarnessRunRequest, daemon: () => unknown) => unknown;
  },
) {
  const root = await makeTempDir("evolution");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  let daemon: KuroDaemon;
  const adapter = new FakeHarnessAdapter({
    delayMs: 1,
    eventsFor: (request) => {
      if (!isReflection(request)) return undefined;
      const script = options.reflections.find((candidate) =>
        request.contextPrompt?.includes(candidate.missionObjective),
      );
      return script
        ? reflectionEvents(script.answer)
        : reflectionEvents('{"lesson": null}');
    },
    onRun: async (request) => {
      if (isReflection(request)) return;
      await options.friction?.(request, () => daemon);
    },
  });
  daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [adapter],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  const businessRepo = await makeGitRepository(root);
  const project = await postJson<{ id: string; leader: string }>(
    `${url}/api/projects`,
    { name: "Evolution Project", path: businessRepo },
  );
  assert.equal(project.status, 201);
  return {
    daemon,
    url,
    adapter,
    homeRepoPath,
    businessRepo,
    projectId: project.body.id,
    leaderAgentId: project.body.leader,
  };
}

/** Adds a Friction event the Mission's reflection is allowed to reason from. */
function recordFriction(
  daemon: {
    store: {
      addFriction: (input: {
        id: string;
        missionId: string;
        workerRunId: string | null;
        kind:
          | "worker_failed"
          | "human_intervention"
          | "review_rejected"
          | "worker_cancelled";
        message: string;
      }) => unknown;
    };
  },
  request: HarnessRunRequest,
  kind: "worker_failed" | "human_intervention" | "review_rejected",
  message: string,
): string {
  const id = `friction-${randomUUID()}`;
  daemon.store.addFriction({
    id,
    missionId: request.missionId,
    workerRunId: request.workerRunId,
    kind,
    message,
  });
  return id;
}

async function runMission(
  url: string,
  projectId: string,
  objective: string,
): Promise<MissionRecord> {
  const started = await postJson<{ mission: MissionRecord }>(
    `${url}/api/missions`,
    { projectId, objective },
  );
  assert.equal(started.status, 202);
  const missionId = started.body.mission.id;
  const stream = await readMissionSse(
    `${url}/api/missions/${missionId}/events`,
  );
  assert.equal(stream.events.at(-1)?.type, "mission.completed");
  return started.body.mission;
}

/** The applied Evolution the Timeline would show, newest first. */
async function listEvolutions(url: string): Promise<EvolutionRecord[]> {
  const response = await getJson<{ evolutions: EvolutionRecord[] }>(
    `${url}/api/evolutions`,
  );
  assert.equal(response.status, 200);
  return response.body.evolutions;
}

test("a completed Mission with observed Friction commits ONE atomic Habit delta linked to its evidence", async (t) => {
  const lesson =
    "Run the whole test suite before reporting a task as done, not only the touched file.";
  const frictionMessages: string[] = [];
  const { daemon, url, homeRepoPath, projectId, adapter } = await setup(t, {
    reflections: [
      {
        missionObjective: "Add a health check endpoint",
        answer: JSON.stringify({
          lesson,
          signal: "friction",
          title: "Verify the whole suite, not one file",
          rationale:
            "The worker reported done after a single-file test run and the Mission still recorded friction.",
          target: { kind: "habit", id: UNLOCKED_HABIT_ID },
          delta: {
            kind: "append",
            target: null,
            content: "Run the whole test suite, not only the file you touched.",
          },
        }),
      },
    ],
    friction: (request, daemonRef) => {
      const message = "The worker reported done after a single-file test run.";
      frictionMessages.push(
        recordFriction(daemonRef() as never, request, "worker_failed", message),
      );
    },
  });

  const beforeHead = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);
  const beforeFile = await readFile(
    path.join(homeRepoPath, UNLOCKED_HABIT_PATH),
    "utf8",
  );

  const mission = await runMission(url, projectId, "Add a health check endpoint");
  await daemon.evolution.settledAll();

  const evolutions = await listEvolutions(url);
  assert.equal(evolutions.length, 1, "exactly one Evolution was committed");
  const evolution = evolutions[0]!;
  assert.equal(evolution.status, "applied");
  assert.equal(evolution.action, "update");
  assert.equal(evolution.targetKind, "habit");
  assert.equal(evolution.targetId, UNLOCKED_HABIT_ID);
  assert.equal(evolution.targetPath, UNLOCKED_HABIT_PATH);
  assert.equal(evolution.missionId, mission.id);
  assert.equal(evolution.projectId, projectId);
  assert.deepEqual(evolution.delta, {
    kind: "append",
    target: null,
    content: "Run the whole test suite, not only the file you touched.",
  });
  assert.deepEqual(evolution.diffLines, [
    {
      type: "add",
      text: "- Run the whole test suite, not only the file you touched.",
    },
  ]);
  assert.equal(evolution.baseCommit, beforeHead);
  assert.deepEqual(evolution.evidence.frictionIds, frictionMessages);
  assert.equal(evolution.evidence.lesson, lesson);
  assert.equal(evolution.evidence.signal, "friction");

  // The commit is REAL, is the new HEAD, and contains ONLY this document.
  const head = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);
  assert.equal(evolution.commitHash, head);
  assert.equal(
    await runGit(homeRepoPath, ["rev-parse", "HEAD^"]),
    beforeHead,
    "the Evolution commit sits directly on the Home Repo version it refined",
  );
  const changed = await runGit(homeRepoPath, [
    "show",
    "--name-only",
    "--format=",
    head,
  ]);
  assert.deepEqual(changed.split("\n").filter(Boolean), [UNLOCKED_HABIT_PATH]);
  const subject = await runGit(homeRepoPath, ["log", "-1", "--format=%s"]);
  assert.equal(subject, "evolution(habit): Verify the whole suite, not one file");

  // The commit is traceable back to its triggering evidence through trailers.
  const body = await runGit(homeRepoPath, ["log", "-1", "--format=%B"]);
  assert.match(body, new RegExp(`Kuro-Evolution-Id: ${evolution.id}`));
  assert.match(body, new RegExp(`Kuro-Evolution-Mission: ${mission.id}`));
  assert.match(body, new RegExp(`Kuro-Evolution-Friction: ${frictionMessages[0]}`));

  // The delta is atomic: one appended rule line, frontmatter untouched.
  const afterFile = await readFile(
    path.join(homeRepoPath, UNLOCKED_HABIT_PATH),
    "utf8",
  );
  assert.ok(
    afterFile.includes("Run the whole test suite, not only the file you touched."),
  );
  const frontmatterPrefix = (raw: string): string => {
    const split = splitFrontmatter(raw);
    return split === null ? raw : raw.slice(0, raw.length - split.body.length);
  };
  assert.equal(
    frontmatterPrefix(afterFile),
    frontmatterPrefix(beforeFile),
    "the frontmatter block stays byte-identical",
  );
  assert.ok(
    afterFile.includes(beforeFile.trimEnd()),
    "every existing body byte survives; one rule line was appended",
  );
  assert.equal(
    afterFile.split("\n").filter(Boolean).length,
    beforeFile.split("\n").filter(Boolean).length + 1,
  );

  // The Mission's own Context Snapshot attributes the lesson.
  const detail = await getJson<MissionDetail>(
    `${url}/api/missions/${mission.id}`,
  );
  const snapshotsResponse = await getJson<{ snapshots: { id: string }[] }>(
    `${url}/api/missions/${mission.id}/context-snapshots`,
  );
  assert.ok(detail.body.friction.length >= 1);
  assert.deepEqual(
    evolution.evidence.contextSnapshotIds,
    snapshotsResponse.body.snapshots.map((snapshot) => snapshot.id),
    "every Context Snapshot of the Mission is cited",
  );

  // The atomic delta was written by the reflection turn, not the Mission turn.
  const reflectionRequests = adapter.requests.filter(isReflection);
  assert.equal(reflectionRequests.length, 1);
  assert.match(
    reflectionRequests[0]?.contextPrompt ?? "",
    /post-Mission reflection step/,
  );
});

test("a Mission with no observed signal makes zero edits and never spends a reflection turn", async (t) => {
  const { daemon, url, homeRepoPath, projectId, adapter } = await setup(t, {
    reflections: [],
  });
  const beforeHead = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);

  await runMission(url, projectId, "Summarize the repository layout");
  await daemon.evolution.settledAll();

  assert.equal(adapter.requests.filter(isReflection).length, 0);
  assert.deepEqual(await listEvolutions(url), []);
  assert.equal(await runGit(homeRepoPath, ["rev-parse", "HEAD"]), beforeHead);
});

test("a reflection that finds no durable lesson commits nothing", async (t) => {
  const { daemon, url, homeRepoPath, projectId, adapter } = await setup(t, {
    reflections: [
      {
        missionObjective: "Summarize the repository layout",
        answer: '{"lesson": null}',
      },
    ],
    friction: (request, daemonRef) => {
      recordFriction(
        daemonRef() as never,
        request,
        "worker_failed",
        "One worker attempt failed before the retry succeeded.",
      );
    },
  });
  const beforeHead = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);

  await runMission(url, projectId, "Summarize the repository layout");
  await daemon.evolution.settledAll();

  assert.equal(adapter.requests.filter(isReflection).length, 1);
  assert.deepEqual(await listEvolutions(url), []);
  assert.equal(
    await runGit(homeRepoPath, ["rev-parse", "HEAD"]),
    beforeHead,
    "nothing new was learned, so no commit was made",
  );
});

test("code guardrails reject a locked Habit and a permission-escalating delta without writing anything", async (t) => {
  const skipped: EvolutionEvent[] = [];
  const lockedSkipEvents = (): number =>
    skipped.filter((event) => event.type === "evolution.skipped").length;
  const { daemon, url, homeRepoPath, projectId } = await setup(t, {
    reflections: [
      {
        missionObjective: "Refine the locked verification habit",
        answer: JSON.stringify({
          lesson: "Always state exactly which commands ran.",
          signal: "friction",
          title: "Strengthen verification",
          rationale: "The worker claimed success without naming its commands.",
          target: { kind: "habit", id: LOCKED_HABIT_ID },
          delta: {
            kind: "append",
            target: null,
            content: "State exactly which commands ran.",
          },
        }),
      },
      {
        missionObjective: "Expand the coder's permissions",
        answer: JSON.stringify({
          lesson: "The coder needs workspace-write everywhere.",
          signal: "friction",
          title: "Grant write access",
          rationale: "A task failed because the worker could not write.",
          target: { kind: "habit", id: UNLOCKED_HABIT_ID },
          delta: {
            kind: "append",
            target: null,
            content: "Always run with --dangerously-skip-permissions permissionMode: workspace-write",
          },
        }),
      },
    ],
    friction: (request, daemonRef) => {
      recordFriction(
        daemonRef() as never,
        request,
        "worker_failed",
        "The worker claimed success without naming its commands.",
      );
    },
  });
  const unsubscribe = daemon.evolutionBus.subscribe((event) => skipped.push(event));
  t.after(unsubscribe);
  const beforeHead = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);
  const beforeFile = await readFile(
    path.join(homeRepoPath, UNLOCKED_HABIT_PATH),
    "utf8",
  );

  await runMission(url, projectId, "Refine the locked verification habit");
  await daemon.evolution.settledAll();
  await runMission(url, projectId, "Expand the coder's permissions");
  await daemon.evolution.settledAll();

  assert.equal(lockedSkipEvents(), 2);
  const reasons = skipped
    .filter((event) => event.type === "evolution.skipped")
    .map((event) => event.reason ?? "");
  assert.ok(
    reasons.some((reason) => reason.includes("locked_target")),
    `a locked target is refused with its guardrail code: ${reasons.join(" | ")}`,
  );
  assert.ok(
    reasons.some(
      (reason) =>
        reason.includes("permission_escalation") ||
        reason.includes("safety_guardrail") ||
        reason.includes("reserved_frontmatter"),
    ),
    `a permission escalation is refused with its guardrail code: ${reasons.join(" | ")}`,
  );
  assert.deepEqual(await listEvolutions(url), []);
  assert.equal(await runGit(homeRepoPath, ["rev-parse", "HEAD"]), beforeHead);
  assert.equal(
    await readFile(path.join(homeRepoPath, UNLOCKED_HABIT_PATH), "utf8"),
    beforeFile,
    "the guardrailed delta never reached disk",
  );
});

test("the Evolution Timeline renders a real commit, its evidence, and one-click git revert", async (t) => {
  const frictionId = { value: "" };
  const { daemon, url, homeRepoPath, projectId } = await setup(t, {
    reflections: [
      {
        missionObjective: "Add a health check endpoint",
        answer: JSON.stringify({
          lesson: "Name the exact command that was run.",
          signal: "human-intervention",
          title: "Name the command you ran",
          rationale: "The human had to ask which command had been executed.",
          target: { kind: "habit", id: UNLOCKED_HABIT_ID },
          delta: {
            kind: "append",
            target: null,
            content: "Name the exact command you ran and what it printed.",
          },
        }),
      },
    ],
    friction: (request, daemonRef) => {
      frictionId.value = recordFriction(
        daemonRef() as never,
        request,
        "human_intervention",
        "Which command did you actually run?",
      );
    },
  });
  const beforeHead = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);
  const beforeFile = await readFile(
    path.join(homeRepoPath, UNLOCKED_HABIT_PATH),
    "utf8",
  );

  await runMission(url, projectId, "Add a health check endpoint");
  await daemon.evolution.settledAll();

  const [evolution] = await listEvolutions(url);
  assert.ok(evolution);
  const inspection = await getJson<{ inspection: EvolutionInspection }>(
    `${url}/api/evolutions/${evolution.id}`,
  );
  assert.equal(inspection.status, 200);
  assert.equal(inspection.body.inspection.targetLocked, false);
  assert.equal(inspection.body.inspection.targetMissing, false);
  assert.match(inspection.body.inspection.patch, /habits\/global\/project-conventions\.md/);
  assert.match(
    inspection.body.inspection.patch,
    /\+- Name the exact command you ran and what it printed\./,
  );
  assert.deepEqual(
    inspection.body.inspection.friction.map((record) => record.id),
    [frictionId.value],
  );
  assert.ok(inspection.body.inspection.snapshots.length > 0);
  assert.ok(
    inspection.body.inspection.snapshots[0]?.includedRuleIds.includes(
      UNLOCKED_HABIT_ID,
    ),
    "the Context Snapshot that admitted the rule is attributed",
  );

  const reverted = await postJson<{ evolution: EvolutionRecord }>(
    `${url}/api/evolutions/${evolution.id}/revert`,
    {},
  );
  assert.equal(reverted.status, 200);
  assert.equal(reverted.body.evolution.status, "reverted");
  assert.ok(reverted.body.evolution.revertCommit);
  assert.match(reverted.body.evolution.rollbackReason ?? "", /reverted/i);

  // Real `git revert`: the document is byte-identical to its pre-evolution state
  // and the reversal is itself a commit on top of the Evolution.
  assert.equal(
    await readFile(path.join(homeRepoPath, UNLOCKED_HABIT_PATH), "utf8"),
    beforeFile,
  );
  assert.equal(
    await runGit(homeRepoPath, ["rev-parse", "HEAD^"]),
    evolution.commitHash,
  );
  assert.equal(
    await runGit(homeRepoPath, ["rev-parse", "HEAD"]),
    reverted.body.evolution.revertCommit,
  );
  assert.match(
    await runGit(homeRepoPath, ["log", "-1", "--format=%s"]),
    /^revert\(evolution\): Name the command you ran$/,
  );

  // Reverting twice is a conflict, not a second revert commit.
  const second = await postJson<{ error: { code: string } }>(
    `${url}/api/evolutions/${evolution.id}/revert`,
    {},
  );
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, "evolution_not_revertible");
  assert.notEqual(await runGit(homeRepoPath, ["rev-parse", "HEAD"]), beforeHead);
});

test("a clear post-evolution regression automatically git reverts the offending commit", async (t) => {
  const { daemon, url, homeRepoPath, projectId } = await setup(t, {
    reflections: [
      {
        missionObjective: "Refactor the settings screen",
        answer: JSON.stringify({
          lesson: "Split every component over 20 lines.",
          signal: "human-intervention",
          title: "Keep components small",
          rationale: "The human asked for smaller components.",
          target: { kind: "habit", id: UNLOCKED_HABIT_ID },
          delta: {
            kind: "append",
            target: null,
            content: "Split every component longer than twenty lines.",
          },
        }),
      },
      {
        missionObjective: "Extend the settings screen",
        answer: '{"lesson": null}',
      },
    ],
    friction: (request, daemonRef) => {
      recordFriction(
        daemonRef() as never,
        request,
        "human_intervention",
        "Stop splitting everything; one component is fine here.",
      );
    },
  });

  await runMission(url, projectId, "Refactor the settings screen");
  await daemon.evolution.settledAll();
  const [evolution] = await listEvolutions(url);
  assert.ok(evolution);
  assert.equal(evolution.status, "applied");
  const evolvedFile = await readFile(
    path.join(homeRepoPath, UNLOCKED_HABIT_PATH),
    "utf8",
  );
  assert.ok(evolvedFile.includes("Split every component longer than twenty lines."));

  // A LATER Mission observes the same friction while the evolved rule is in the
  // Context Snapshot in force, so the regression guardrail rolls it back.
  await runMission(url, projectId, "Extend the settings screen");
  await daemon.evolution.settledAll();

  const [rolledBack] = await listEvolutions(url);
  assert.ok(rolledBack);
  assert.equal(rolledBack.id, evolution.id, "the timeline keeps one record");
  assert.equal(rolledBack.status, "auto-reverted");
  assert.ok(rolledBack.revertCommit);
  assert.match(rolledBack.rollbackReason ?? "", /post-evolution regression/);
  assert.match(rolledBack.rollbackReason ?? "", /human_intervention/);
  assert.ok(
    !(await readFile(path.join(homeRepoPath, UNLOCKED_HABIT_PATH), "utf8")).includes(
      "Split every component longer than twenty lines.",
    ),
    "the offending rule no longer reaches any Harness",
  );
  assert.equal(
    await runGit(homeRepoPath, ["rev-parse", "HEAD"]),
    rolledBack.revertCommit,
  );
  assert.equal(
    await runGit(homeRepoPath, ["rev-parse", "HEAD^"]),
    evolution.commitHash,
  );
});

test("the Evolution bus streams a live applied event so the Desktop notice can react", async (t) => {
  const { daemon, url, projectId } = await setup(t, {
    reflections: [
      {
        missionObjective: "Add a health check endpoint",
        answer: JSON.stringify({
          lesson: "State the command you ran.",
          signal: "friction",
          title: "State the command you ran",
          rationale: "A failed attempt left no command evidence.",
          target: { kind: "habit", id: UNLOCKED_HABIT_ID },
          delta: {
            kind: "append",
            target: null,
            content: "State the command you ran and what it printed.",
          },
        }),
      },
    ],
    friction: (request, daemonRef) => {
      recordFriction(
        daemonRef() as never,
        request,
        "worker_failed",
        "The attempt left no command evidence.",
      );
    },
  });

  const controller = new AbortController();
  t.after(() => controller.abort());
  const streamed = (async (): Promise<EvolutionEvent | null> => {
    const response = await fetch(`${url}/api/evolutions/events`, {
      signal: controller.signal,
      headers: { accept: "text/event-stream" },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
        if (!frame.includes("event: evolution-event")) continue;
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length).trimStart())
          .join("\n");
        return JSON.parse(data) as EvolutionEvent;
      }
    }
  })();

  await runMission(url, projectId, "Add a health check endpoint");
  const event = await streamed;
  assert.ok(event, "the evolution stream delivered an event");
  assert.equal(event.type, "evolution.applied");
  assert.equal(event.evolution?.status, "applied");
  assert.equal(event.evolution?.targetId, UNLOCKED_HABIT_ID);
  await daemon.evolution.settledAll();
});

test("the Lock toggle protects an Agent from autonomous edits, and unlocking lets one through", async (t) => {
  // `coder` is the starter Agent that autonomous knowledge may refine.
  const agentId = "coder";
  const { daemon, url, homeRepoPath, projectId } = await setup(t, {
    reflections: [
      {
        missionObjective: "Refine the locked coder checklist",
        answer: JSON.stringify({
          lesson: "Restate the write scope before editing.",
          signal: "friction",
          title: "Restate the write scope",
          rationale: "The worker edited a file outside its write scope.",
          target: { kind: "agent", id: agentId },
          delta: {
            kind: "append",
            target: null,
            content: "Restate the Task write scope before the first edit.",
          },
        }),
      },
      {
        missionObjective: "Refine the unlocked coder checklist",
        answer: JSON.stringify({
          lesson: "Restate the write scope before editing.",
          signal: "friction",
          title: "Restate the write scope",
          rationale: "The worker edited a file outside its write scope.",
          target: { kind: "agent", id: agentId },
          delta: {
            kind: "append",
            target: null,
            content: "Restate the Task write scope before the first edit.",
          },
        }),
      },
    ],
    friction: (request, daemonRef) => {
      recordFriction(
        daemonRef() as never,
        request,
        "worker_failed",
        "The worker edited a file outside its write scope.",
      );
    },
  });
  const agentPath = path.join(homeRepoPath, `agents/${agentId}.md`);
  assert.ok(
    !(await readFile(agentPath, "utf8")).includes("Restate the Task write scope"),
  );

  // A lock toggle is a PATCH naming only the flag, never a PUT of the document.
  const lockResponse = await fetch(`${url}/api/agents/${agentId}/lock`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ locked: true }),
  });
  assert.equal(lockResponse.status, 200);
  const lockBody = (await lockResponse.json()) as { agent: { locked: boolean } };
  assert.equal(lockBody.agent.locked, true);
  const lockedHead = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);
  const beforeFile = await readFile(agentPath, "utf8");
  assert.match(
    await runGit(homeRepoPath, ["log", "-1", "--format=%s"]),
    /^chore: lock Agent "Coder" in Home Repo$/,
  );

  // The locked Agent is refused, and nothing is committed.
  await runMission(url, projectId, "Refine the locked coder checklist");
  await daemon.evolution.settledAll();
  assert.deepEqual(await listEvolutions(url), []);
  assert.equal(await runGit(homeRepoPath, ["rev-parse", "HEAD"]), lockedHead);
  assert.equal(await readFile(agentPath, "utf8"), beforeFile);

  // Handing the Agent back to Kuro lets the same lesson through.
  const unlockResponse = await fetch(`${url}/api/agents/${agentId}/lock`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ locked: false }),
  });
  assert.equal(unlockResponse.status, 200);
  await runMission(url, projectId, "Refine the unlocked coder checklist");
  await daemon.evolution.settledAll();

  const [evolution] = await listEvolutions(url);
  assert.ok(evolution, "the unlocked Agent accepts the incremental delta");
  assert.equal(evolution.targetKind, "agent");
  assert.equal(evolution.targetId, agentId);
  assert.equal(evolution.targetPath, `agents/${agentId}.md`);
  assert.ok(
    (await readFile(agentPath, "utf8")).includes(
      "Restate the Task write scope before the first edit.",
    ),
  );
});

test("a user's uncommitted edit to the target refuses the Evolution commit", async (t) => {
  const { daemon, url, homeRepoPath, projectId } = await setup(t, {
    reflections: [
      {
        missionObjective: "Add a health check endpoint",
        answer: JSON.stringify({
          lesson: "State the command you ran.",
          signal: "friction",
          title: "State the command you ran",
          rationale: "A failed attempt left no command evidence.",
          target: { kind: "habit", id: UNLOCKED_HABIT_ID },
          delta: {
            kind: "append",
            target: null,
            content: "State the command you ran and what it printed.",
          },
        }),
      },
    ],
    friction: (request, daemonRef) => {
      recordFriction(
        daemonRef() as never,
        request,
        "worker_failed",
        "The attempt left no command evidence.",
      );
    },
  });
  const target = path.join(homeRepoPath, UNLOCKED_HABIT_PATH);
  const dirty = `${await readFile(target, "utf8")}\n- A hand-written rule the user is still editing.\n`;
  await writeFile(target, dirty, "utf8");
  const beforeHead = await runGit(homeRepoPath, ["rev-parse", "HEAD"]);

  await runMission(url, projectId, "Add a health check endpoint");
  await daemon.evolution.settledAll();

  assert.deepEqual(await listEvolutions(url), []);
  assert.equal(await runGit(homeRepoPath, ["rev-parse", "HEAD"]), beforeHead);
  assert.equal(
    await readFile(target, "utf8"),
    dirty,
    "the user's uncommitted edit is never swept into an Evolution commit",
  );
});
