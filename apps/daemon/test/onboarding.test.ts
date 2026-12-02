import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type {
  EvolutionRecord,
  HabitDocument,
  HistoryCandidate,
  HistoryScanResult,
} from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import type { HistorySourceCatalog } from "../src/historyScan.ts";
import {
  getJson,
  makeTempDir,
  postJson,
  removeDir,
} from "./helpers.ts";

const SECRET = "sk-live-abcdefghijklmnopqrstuvwx123456";

interface Fixture {
  root: string;
  claudeRoot: string;
  codexRoot: string;
}

async function writeClaudeFixture(fixture: Fixture): Promise<void> {
  const transcript = path.join(fixture.claudeRoot, "repo-alpha", "session-1.jsonl");
  await mkdir(path.dirname(transcript), { recursive: true });
  await writeFile(
    transcript,
    [
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: "Please always use pnpm instead of npm in this repository.",
        },
        timestamp: "2025-01-01T00:00:00.000Z",
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: `Always run the formatter before committing. Use token ${SECRET} for the internal API.`,
        },
        timestamp: "2025-01-01T00:01:00.000Z",
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: "Always use yarning instead." },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "Should we use yarn here?" },
      }),
    ].join("\n"),
    "utf8",
  );
}

async function writeCodexFixture(fixture: Fixture): Promise<void> {
  const transcript = path.join(
    fixture.codexRoot,
    "repo-beta",
    "rollout-2025-01-02.jsonl",
  );
  await mkdir(path.dirname(transcript), { recursive: true });
  await writeFile(
    transcript,
    [
      JSON.stringify({ type: "session_meta", payload: { id: "session" } }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Never commit without running the full test suite.",
        },
        timestamp: "2025-01-02T00:00:00.000Z",
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Understood." }],
        },
      }),
    ].join("\n"),
    "utf8",
  );
}

async function setup(
  t: TestContext,
): Promise<{
  daemon: KuroDaemon;
  url: string;
  fixture: Fixture;
  homeRepoPath: string;
}> {
  const root = await makeTempDir("onboarding");
  t.after(() => removeDir(root));
  const fixture: Fixture = {
    root,
    claudeRoot: path.join(root, "claude", "projects"),
    codexRoot: path.join(root, "codex", "sessions"),
  };
  await writeClaudeFixture(fixture);
  await writeCodexFixture(fixture);
  const homeRepoPath = path.join(root, "kuro-home");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [],
    idleDream: false,
    historyScan: true,
    historyClaudeRoot: fixture.claudeRoot,
    historyCodexRoot: fixture.codexRoot,
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  return { daemon, url, fixture, homeRepoPath };
}

function authorize(daemon: KuroDaemon): Record<string, string> {
  return { authorization: `Bearer ${daemon.controlToken}` };
}

async function scan(
  url: string,
  source: "claude" | "codex",
  transcriptIds?: string[],
): Promise<HistoryScanResult> {
  const catalog = await getJson<{ catalog: HistorySourceCatalog }>(
    `${url}/api/onboarding/history?source=${source}`,
  );
  assert.equal(catalog.status, 200);
  const ids =
    transcriptIds ??
    catalog.body.catalog.transcripts
      .filter((transcript) => transcript.source === source)
      .map((transcript) => transcript.id);
  const response = await postJson<{ scan: HistoryScanResult }>(
    `${url}/api/onboarding/history/scan`,
    { source, transcriptIds: ids },
  );
  assert.equal(response.status, 200);
  return response.body.scan;
}

test("onboarding never scans at startup; discovery is an explicit request", async (t) => {
  const { daemon, url, fixture } = await setup(t);
  // Nothing was read at boot: the fixture's secret cannot have reached the Home
  // Repo or the runtime store.
  const habits = await daemon.homeRepo.listHabits();
  for (const habit of habits) {
    assert.equal(habit.body.includes(SECRET), false);
  }
  assert.equal(daemon.store.listEvolutions().length, 0);
  // The fixture still exists and is untouched by startup.
  await access(path.join(fixture.claudeRoot, "repo-alpha", "session-1.jsonl"));

  const catalog = await getJson<{ catalog: HistorySourceCatalog }>(
    `${url}/api/onboarding/history?source=claude`,
  );
  assert.equal(catalog.status, 200);
  assert.equal(catalog.body.catalog.projects[0]?.id, "repo-alpha");
  assert.equal(catalog.body.catalog.transcripts.length, 1);
});

test("a scan returns redacted candidates and no raw secret leaves the Daemon", async (t) => {
  const { url } = await setup(t);
  const result = await scan(url, "claude");
  assert.equal(result.scannedTranscriptCount, 1);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(SECRET), false);
  assert.ok(serialized.includes("[REDACTED:api-key]"));
  assert.ok(result.redactions.some((entry) => entry.kind === "api-key"));
  const rules = result.candidates.map((candidate) => candidate.rule);
  assert.ok(rules.some((rule) => rule.includes("pnpm")));
  assert.ok(rules.some((rule) => rule.includes("[REDACTED:api-key]")));
  // Assistant prose and questions are never candidates.
  assert.equal(rules.some((rule) => rule.includes("yarning")), false);
});

test("selected findings seed atomic Home Repo Habits visible in the Evolution Timeline", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  const result = await scan(url, "codex");
  assert.equal(result.candidates.length, 1);
  const [candidate] = result.candidates as [HistoryCandidate];
  assert.match(candidate.rule, /Never commit without running the full test suite/);

  const unauthorized = await postJson(
    `${url}/api/onboarding/history/import`,
    { candidates: [candidate] },
  );
  assert.equal(unauthorized.status, 401);

  const imported = await postJson<{
    habits: HabitDocument[];
    evolutions: EvolutionRecord[];
    rejected: { rule: string; reason: string }[];
  }>(
    `${url}/api/onboarding/history/import`,
    { candidates: [candidate] },
    authorize(daemon),
  );
  assert.equal(imported.status, 200);
  assert.equal(imported.body.rejected.length, 0);
  assert.equal(imported.body.habits.length, 1);
  const [habit] = imported.body.habits as [HabitDocument];
  const [evolution] = imported.body.evolutions as [EvolutionRecord];
  assert.equal(evolution.origin, "onboarding");
  assert.equal(evolution.action, "seed");
  assert.equal(evolution.targetKind, "habit");
  assert.equal(evolution.targetId, habit.id);

  const onDisk = await readFile(
    path.join(homeRepoPath, evolution.targetPath),
    "utf8",
  );
  assert.ok(onDisk.includes("Never commit without running the full test suite"));
  const listed = await daemon.homeRepo.listHabits();
  assert.ok(listed.some((entry) => entry.id === habit.id));

  const timeline = await getJson<{ evolutions: EvolutionRecord[] }>(
    `${url}/api/evolutions`,
  );
  assert.equal(timeline.body.evolutions[0]?.id, evolution.id);
  assert.equal(timeline.body.evolutions[0]?.origin, "onboarding");

  // A seed is a normal Evolution commit: one-click git revert removes it.
  const reverted = await postJson<{ evolution: EvolutionRecord }>(
    `${url}/api/evolutions/${evolution.id}/revert`,
    { reason: "test onboarding rollback" },
    authorize(daemon),
  );
  assert.equal(reverted.status, 200);
  const after = await daemon.homeRepo.listHabits();
  assert.equal(after.some((entry) => entry.id === habit.id), false);
});

test("import refuses a tampered rule that still contains a secret", async (t) => {
  const { daemon, url } = await setup(t);
  const result = await scan(url, "claude");
  const candidate = result.candidates[0]!;
  const tampered = {
    ...candidate,
    rule: `Always use ${SECRET} for the internal API.`,
  };
  const imported = await postJson<{
    habits: HabitDocument[];
    evolutions: EvolutionRecord[];
    rejected: { rule: string; reason: string }[];
  }>(
    `${url}/api/onboarding/history/import`,
    { candidates: [tampered] },
    authorize(daemon),
  );
  assert.equal(imported.status, 200);
  assert.equal(imported.body.habits.length, 0);
  assert.equal(imported.body.rejected.length, 1);
  assert.match(imported.body.rejected[0]?.reason ?? "", /sensitive/);
  assert.equal(
    (await daemon.homeRepo.listHabits()).some((habit) =>
      habit.body.includes(SECRET),
    ),
    false,
  );
});

test("scan and import refuse paths or transcripts outside the allowed root", async (t) => {
  const { daemon, url } = await setup(t);
  const traversal = await postJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history/scan`,
    { source: "claude", transcriptIds: ["../../etc/passwd"] },
  );
  assert.equal(traversal.status, 403);
  assert.equal(traversal.body.error.code, "history_transcript_not_allowed");

  const empty = await postJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history/scan`,
    { source: "claude" },
  );
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, "history_selection_required");

  const invented = await postJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history/import`,
    {
      candidates: [
        {
          rule: "Always use pnpm.",
          source: "claude",
          projectId: "repo-alpha",
          transcriptId: "not-a-real-transcript.jsonl",
        },
      ],
    },
    authorize(daemon),
  );
  assert.equal(invented.status, 403);
  assert.equal(invented.body.error.code, "history_transcript_not_allowed");
});

test("a missing local history root is reported without scanning or writing", async (t) => {
  const root = await makeTempDir("onboarding-missing");
  t.after(() => removeDir(root));
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [],
    idleDream: false,
    historyScan: true,
    historyClaudeRoot: path.join(root, "does-not-exist", "claude"),
    historyCodexRoot: path.join(root, "does-not-exist", "codex"),
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  const response = await getJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history?source=claude`,
  );
  assert.equal(response.status, 404);
  assert.equal(response.body.error.code, "history_root_unavailable");
  assert.equal(daemon.store.listEvolutions().length, 0);
});

test("a fresh runtime store hydrates an onboarding seed with its provenance", async (t) => {
  const root = await makeTempDir("onboarding-hydrate");
  t.after(() => removeDir(root));
  const fixture: Fixture = {
    root,
    claudeRoot: path.join(root, "claude", "projects"),
    codexRoot: path.join(root, "codex", "sessions"),
  };
  await writeClaudeFixture(fixture);
  await writeCodexFixture(fixture);
  const homeRepoPath = path.join(root, "kuro-home");
  const first = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, "one", "state.db"),
    port: 0,
    adapters: [],
    idleDream: false,
    historyScan: true,
    historyClaudeRoot: fixture.claudeRoot,
    historyCodexRoot: fixture.codexRoot,
  });
  const firstUrl = (await first.start()).url;
  const scanResult = await scan(firstUrl, "codex");
  const candidate = scanResult.candidates[0]!;
  const imported = await postJson<{ evolutions: EvolutionRecord[] }>(
    `${firstUrl}/api/onboarding/history/import`,
    { candidates: [candidate] },
    authorize(first),
  );
  assert.equal(imported.status, 200);
  const evolution = imported.body.evolutions[0]!;
  await first.stop();

  const second = await createDaemon({
    homeRepoPath,
    stateDbPath: path.join(root, "two", "state.db"),
    port: 0,
    adapters: [],
    idleDream: false,
    historyScan: true,
    historyClaudeRoot: fixture.claudeRoot,
    historyCodexRoot: fixture.codexRoot,
  });
  t.after(() => second.stop());
  await second.start();
  await second.evolution.hydrateEvolutionHistory();
  const hydrated = second.store.getEvolution(evolution.id);
  assert.ok(hydrated !== null);
  assert.equal(hydrated?.origin, "onboarding");
  assert.equal(hydrated?.action, "seed");
  assert.equal(hydrated?.signal, "onboarding-import");
  assert.equal(hydrated?.delta.kind, "append");
  assert.match(hydrated?.delta.content ?? "", /Never commit without running the full test suite/);
  assert.equal(hydrated?.targetKind, "habit");
  assert.equal(hydrated?.projectId, "global");
  assert.equal(hydrated?.missionId, "onboarding");
});
