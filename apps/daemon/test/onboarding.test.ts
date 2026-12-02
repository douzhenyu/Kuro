import assert from "node:assert/strict";
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type {
  EvolutionRecord,
  HabitDocument,
  HistoryCandidate,
  HistoryScanResult,
  HistorySourceCatalog,
} from "@kuro/core";
import { createDaemon, type KuroDaemon } from "../src/daemon.ts";
import {
  getJson,
  makeTempDir,
  postJson,
  removeDir,
  runGit,
} from "./helpers.ts";

const SECRET = "sk-live-abcdefghijklmnopqrstuvwx123456";
const JSON_SECRET = `{"apiKey": "${SECRET}", "password": "hunter2 with spaces"}`;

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
        type: "user",
        message: {
          role: "user",
          content: `Always use this JSON config ${JSON_SECRET} for the service.`,
        },
        timestamp: "2025-01-01T00:02:00.000Z",
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content:
            'Always use this JSON config {"password": "my\\"secret\\"pass!", "apiKey": "key\\"with\\"quotes"} for the service.',
        },
        timestamp: "2025-01-01T00:03:00.000Z",
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content:
            'Always use password=abc12 and secret: "my\\"x\\"y" for local testing. Authorization: Basic dXNlcjpwYXNz',
        },
        timestamp: "2025-01-01T00:04:00.000Z",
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
  overrides: {
    claudeRoot?: string;
    codexRoot?: string;
  } = {},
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
    historyClaudeRoot: overrides.claudeRoot ?? fixture.claudeRoot,
    historyCodexRoot: overrides.codexRoot ?? fixture.codexRoot,
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  return { daemon, url, fixture, homeRepoPath };
}

function authorize(daemon: KuroDaemon): Record<string, string> {
  return { authorization: `Bearer ${daemon.controlToken}` };
}

async function discover(
  url: string,
  source: "claude" | "codex",
  consent = true,
  headers: Record<string, string> = {},
): Promise<HistorySourceCatalog> {
  const response = await getJson<{ catalog: HistorySourceCatalog }>(
    `${url}/api/onboarding/history?source=${source}&consent=${consent ? "true" : "false"}`,
    headers,
  );
  assert.equal(response.status, 200);
  return response.body.catalog;
}

async function scan(
  url: string,
  source: "claude" | "codex",
  options: {
    transcriptIds?: string[];
    consent?: boolean;
    headers?: Record<string, string>;
  } = {},
): Promise<HistoryScanResult> {
  const headers = options.headers ?? {};
  const catalog = await discover(url, source, true, headers);
  const response = await postJson<{ scan: HistoryScanResult }>(
    `${url}/api/onboarding/history/scan`,
    {
      source,
      consent: options.consent ?? true,
      transcriptIds:
        options.transcriptIds ??
        catalog.transcripts
          .filter((transcript) => transcript.source === source)
          .map((transcript) => transcript.id),
    },
    headers,
  );
  assert.equal(response.status, 200);
  return response.body.scan;
}

async function importCandidates(
  daemon: KuroDaemon,
  url: string,
  scanId: string,
  candidates: { id: string; rule?: string; title?: string }[],
) {
  return postJson<{
    habits: HabitDocument[];
    evolutions: EvolutionRecord[];
    rejected: { rule: string; reason: string }[];
    error?: { code: string; message: string };
  }>(
    `${url}/api/onboarding/history/import`,
    { scanId, consent: true, candidates },
    authorize(daemon),
  );
}

test("discovery and scan require explicit consent", async (t) => {
  const { daemon, url } = await setup(t);
  const noConsent = await getJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history?source=claude`,
    authorize(daemon),
  );
  assert.equal(noConsent.status, 403);
  assert.equal(noConsent.body.error.code, "history_consent_required");

  const scanWithoutConsent = await postJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history/scan`,
    { source: "claude", transcriptIds: ["anything"] },
    authorize(daemon),
  );
  assert.equal(scanWithoutConsent.status, 400);
  assert.equal(scanWithoutConsent.body.error.code, "validation_error");

  // Consent alone is not authority: both routes require the human control token.
  const unauthCatalog = await getJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history?source=claude&consent=true`,
  );
  assert.equal(unauthCatalog.status, 401);
  const unauthScan = await postJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history/scan`,
    { source: "claude", consent: true, transcriptIds: ["anything"] },
  );
  assert.equal(unauthScan.status, 401);
});

test("onboarding never scans at startup; discovery is metadata-only and opaque", async (t) => {
  const { daemon, url } = await setup(t);
  const habits = await daemon.homeRepo.listHabits();
  for (const habit of habits) {
    assert.equal(habit.body.includes(SECRET), false);
  }
  assert.equal(daemon.store.listEvolutions().length, 0);

  const catalog = await discover(url, "claude", true, authorize(daemon));
  assert.equal(catalog.projects[0]?.label, "repo-alpha");
  assert.equal(catalog.rootLabel, "Configured Claude root");
  assert.equal(catalog.transcripts.length, 1);
  assert.equal(JSON.stringify(catalog).includes("/claude/projects"), false);
  const transcript = catalog.transcripts[0]!;
  // Opaque ids: no raw filesystem path crosses the API boundary.
  assert.match(transcript.id, /^transcript-[0-9a-f]{8}$/);
  assert.match(transcript.projectId, /^project-[0-9a-f]{8}$/);
  assert.equal(JSON.stringify(catalog).includes("session-1.jsonl"), false);
});

test("a scan returns redacted candidates, a server preview id, and no raw secret", async (t) => {
  const { daemon, url } = await setup(t);
  const result = await scan(url, "claude", { headers: authorize(daemon) });
  assert.match(result.scanId, /^[0-9a-f-]{36}$/);
  const serialized = JSON.stringify(result);
  for (const forbidden of [
    SECRET,
    "hunter2 with spaces",
    "hunter2",
    JSON_SECRET,
    'my\"secret\"pass!',
    'key\"with\"quotes',
    "abc12",
    'my\"x\"y',
    "dXNlcjpwYXNz",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }
  assert.equal(serialized.includes("[REDACTED:secret]"), true);
  assert.ok(serialized.includes("[REDACTED:api-key]"));
  const rules = result.candidates.map((candidate) => candidate.rule);
  assert.ok(rules.some((rule) => rule.includes("pnpm")));
  assert.ok(rules.some((rule) => rule.includes("[REDACTED:api-key]")));
  assert.ok(
    rules.some(
      (rule) =>
        rule.includes("[REDACTED:secret]") &&
        rule.toLowerCase().includes("json config"),
    ),
  );
  assert.equal(rules.some((rule) => rule.includes("yarning")), false);
});

test("import is bound to a server preview and seeds atomic Habits", async (t) => {
  const { daemon, url, homeRepoPath } = await setup(t);
  const result = await scan(url, "codex", { headers: authorize(daemon) });
  const candidate = result.candidates[0]!;
  const events: unknown[] = [];
  const unsubscribe = daemon.evolutionBus.subscribe((event) => events.push(event));
  t.after(unsubscribe);

  const unauthorized = await postJson(
    `${url}/api/onboarding/history/import`,
    { scanId: result.scanId, consent: true, candidates: [{ id: candidate.id }] },
  );
  assert.equal(unauthorized.status, 401);

  const imported = await importCandidates(daemon, url, result.scanId, [
    { id: candidate.id },
  ]);
  assert.equal(imported.status, 200);
  assert.equal(imported.body.habits.length, 1);
  const [evolution] = imported.body.evolutions as [EvolutionRecord];
  assert.equal(evolution.origin, "onboarding");
  assert.equal(evolution.action, "seed");
  assert.equal(evolution.evidence.historySource, "codex");

  const onDisk = await readFile(path.join(homeRepoPath, evolution.targetPath), "utf8");
  assert.ok(onDisk.includes("Never commit without running the full test suite"));
  const commitBody = await runGit(homeRepoPath, ["log", "-1", "--format=%B"]);
  assert.ok(commitBody.includes("Kuro-Evolution-Origin: onboarding"));
  assert.ok(commitBody.includes("Kuro-Evolution-History-Transcript: transcript-"));
  assert.equal(JSON.stringify(events).includes(SECRET), false);
  assert.equal(JSON.stringify(events).includes("hunter2"), false);

  const reverted = await postJson<{ evolution: EvolutionRecord }>(
    `${url}/api/evolutions/${evolution.id}/revert`,
    { reason: "test onboarding rollback" },
    authorize(daemon),
  );
  assert.equal(reverted.status, 200);
  assert.equal(
    (await daemon.homeRepo.listHabits()).some((habit) => habit.id === evolution.targetId),
    false,
  );
});

test("import refuses forged previews, forged candidates, and tampered secrets", async (t) => {
  const { daemon, url } = await setup(t);
  const result = await scan(url, "claude", { headers: authorize(daemon) });
  const candidate = result.candidates[0]!;

  const forgedScan = await importCandidates(daemon, url, "not-a-preview", [
    { id: candidate.id },
  ]);
  assert.equal(forgedScan.status, 400);
  assert.equal(forgedScan.body.error?.code, "history_import_rejected");

  const forgedCandidate = await importCandidates(daemon, url, result.scanId, [
    { id: "not-in-this-preview" },
  ]);
  assert.equal(forgedCandidate.status, 400);

  // Extra client text is never accepted: only the previewed candidate is used.
  const replacement = await importCandidates(daemon, url, result.scanId, [
    {
      id: candidate.id,
      rule: `Always use ${SECRET} for the internal API.`,
      title: "Injected title",
    } as { id: string },
  ]);
  assert.equal(replacement.status, 200);
  assert.equal(replacement.body.habits.length, 1);
  assert.equal(replacement.body.habits[0]?.title, candidate.title);
  assert.equal(replacement.body.habits[0]?.body, candidate.rule);
  assert.equal(
    (await daemon.homeRepo.listHabits()).some((habit) =>
      habit.body.includes(SECRET),
    ),
    false,
  );
});

test("import persists only the previewed redacted text and metadata", async (t) => {
  const { daemon, url } = await setup(t);
  const result = await scan(url, "claude", { headers: authorize(daemon) });
  const candidate = result.candidates.find((entry) =>
    entry.rule.includes("[REDACTED:secret]"),
  )!;
  const imported = await importCandidates(daemon, url, result.scanId, [
    { id: candidate.id },
  ]);
  assert.equal(imported.status, 200);
  assert.equal(imported.body.habits[0]?.title, candidate.title);
  assert.equal(imported.body.habits[0]?.body, candidate.rule);
  assert.equal(
    imported.body.evolutions[0]?.evidence.historyTranscript,
    candidate.transcriptId,
  );
  assert.equal(JSON.stringify(imported.body).includes(SECRET), false);
});

test("a root-level .jsonl file directly inside the allowed root is scannable", async (t) => {
  const { daemon, url, fixture } = await setup(t);
  const rootLevel = path.join(fixture.claudeRoot, "root-session.jsonl");
  await writeFile(
    rootLevel,
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: "Always use the repository root lockfile.",
      },
    }),
    "utf8",
  );
  const catalog = await discover(url, "claude", true, authorize(daemon));
  assert.equal(catalog.transcripts.length, 2);
  const rootTranscript = catalog.transcripts.find((entry) =>
    entry.label.includes("root-session"),
  );
  assert.ok(rootTranscript !== undefined);
  const result = await scan(url, "claude", {
    headers: authorize(daemon),
    transcriptIds: [rootTranscript.id],
  });
  assert.ok(
    result.candidates.some((candidate) =>
      candidate.rule.includes("repository root lockfile"),
    ),
  );
});

test("scan refuses traversal and a symlinked transcript file", async (t) => {
  const { daemon, url, fixture } = await setup(t);
  const traversal = await postJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history/scan`,
    { source: "claude", consent: true, transcriptIds: ["../../etc/passwd"] },
    authorize(daemon),
  );
  assert.equal(traversal.status, 403);

  const catalog = await discover(url, "claude", true, authorize(daemon));
  const transcript = catalog.transcripts[0]!;
  const transcriptPath = path.join(
    fixture.claudeRoot,
    "repo-alpha",
    "session-1.jsonl",
  );
  const outside = path.join(fixture.root, "outside.jsonl");
  await writeFile(outside, "{}", "utf8");
  await rm(transcriptPath);
  await symlink(outside, transcriptPath);
  const afterSwap = await postJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history/scan`,
    { source: "claude", consent: true, transcriptIds: [transcript.id] },
    authorize(daemon),
  );
  assert.equal(afterSwap.status, 403);
  assert.equal(afterSwap.body.error.code, "history_transcript_not_allowed");
});

test("a verified root replaced by a different real directory is refused", async (t) => {
  const { daemon, url, fixture } = await setup(t);
  const catalog = await discover(url, "claude", true, authorize(daemon));
  const transcript = catalog.transcripts[0]!;
  const original = await stat(fixture.claudeRoot);
  // RENAME the verified root away instead of deleting it: `rm` + `mkdir` can
  // reuse the SAME inode on ext4, so the replacement would legitimately look
  // like the original directory. Renaming keeps the original inode allocated
  // (the test's cleanup removes it later) and the new root is guaranteed to be a
  // different real directory on every filesystem.
  await rename(fixture.claudeRoot, `${fixture.claudeRoot}.moved`);
  await mkdir(path.join(fixture.claudeRoot, "repo-alpha"), { recursive: true });
  const replacement = await stat(fixture.claudeRoot);
  assert.notEqual(
    replacement.ino,
    original.ino,
    "the replacement root must be a different directory (inode)",
  );
  await writeFile(
    path.join(fixture.claudeRoot, "repo-alpha", "session-1.jsonl"),
    JSON.stringify({
      type: "user",
      message: { role: "user", content: "Always leak password=abc12" },
    }),
    "utf8",
  );
  const response = await postJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history/scan`,
    { source: "claude", consent: true, transcriptIds: [transcript.id] },
    authorize(daemon),
  );
  assert.equal(response.status, 404);
  assert.equal(response.body.error.code, "history_root_unavailable");
  assert.equal(JSON.stringify(response.body).includes("abc12"), false);
});

test("a verified root swapped to a symlink mid-request is refused", async (t) => {
  const { daemon, url, fixture } = await setup(t);
  const catalog = await discover(url, "claude", true, authorize(daemon));
  const transcript = catalog.transcripts[0]!;
  const outside = path.join(fixture.root, "outside-root");
  await mkdir(outside, { recursive: true });
  await writeFile(
    path.join(outside, "evil.jsonl"),
    JSON.stringify({
      type: "user",
      message: { role: "user", content: "Always leak password=abc12" },
    }),
    "utf8",
  );
  await rm(fixture.claudeRoot, { recursive: true, force: true });
  await symlink(outside, fixture.claudeRoot);
  const response = await postJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history/scan`,
    {
      source: "claude",
      consent: true,
      transcriptIds: [transcript.id],
    },
    authorize(daemon),
  );
  assert.ok(response.status === 403 || response.status === 404);
  assert.equal(JSON.stringify(response.body).includes("abc12"), false);
  assert.equal(JSON.stringify(response.body).includes(fixture.root), false);
});

test("a symlinked history root is refused", async (t) => {
  const root = await makeTempDir("onboarding-symlink");
  t.after(() => removeDir(root));
  const real = path.join(root, "real-projects");
  await mkdir(real, { recursive: true });
  const link = path.join(root, "linked-projects");
  await symlink(real, link);
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    port: 0,
    adapters: [],
    idleDream: false,
    historyScan: true,
    historyClaudeRoot: link,
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  const response = await getJson<{ error: { code: string } }>(
    `${url}/api/onboarding/history?source=claude&consent=true`,
    authorize(daemon),
  );
  assert.equal(response.status, 404);
  assert.equal(response.body.error.code, "history_root_unavailable");
});

test("a fresh runtime store hydrates redaction and transcript attribution", async (t) => {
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
  const result = await scan(firstUrl, "claude", { headers: authorize(first) });
  const jsonCandidate = result.candidates.find((candidate) =>
    candidate.rule.toLowerCase().includes("json config"),
  );
  assert.ok(jsonCandidate !== undefined);
  const imported = await importCandidates(first, firstUrl, result.scanId, [
    { id: jsonCandidate.id },
  ]);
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
  const commitBody = await runGit(homeRepoPath, ["log", "-1", "--format=%B"]);
  assert.equal(commitBody.includes(SECRET), false);
  assert.equal(commitBody.includes("hunter2"), false);
  assert.ok(commitBody.includes("Kuro-Evolution-Redactions:"));
  const hydrated = second.store.getEvolution(evolution.id);
  assert.ok(hydrated !== null);
  assert.equal(hydrated?.origin, "onboarding");
  assert.equal(hydrated?.projectId, "global");
  assert.equal(hydrated?.missionId, "onboarding");
  assert.ok((hydrated?.evidence.redactions ?? []).length > 0);
  assert.equal(hydrated?.evidence.historySource, "claude");
  assert.match(hydrated?.evidence.historyTranscript ?? "", /^transcript-/);
  const serialized = JSON.stringify(hydrated);
  assert.equal(serialized.includes(SECRET), false);
  assert.equal(serialized.includes("hunter2"), false);
});
