import assert from "node:assert/strict";
import test from "node:test";
import {
  extractHistoryCandidates,
  historyCandidateId,
  mergeHistoryCandidates,
  normalizeHistoryRule,
  parseHistoryTranscript,
  redactSensitiveText,
  validateImportRule,
} from "../src/historyScan.ts";

const SECRET_FIXTURE = [
  "Use token sk-live-abcdefghijklmnopqrstuvwx123456 for the API.",
  "GitHub: ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  "AWS: AKIAIOSFODNN7EXAMPLE",
  "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payloadsignature123",
  "DATABASE_PASSWORD=hunter2hunter2",
  "Clone from https://alice:s3cr3t@github.com/acme/private.git",
  "Email me at alice@example.com from /Users/alice/projects",
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
].join("\n");

test("redaction removes every recognised secret and PII shape", () => {
  const { text, redactions } = redactSensitiveText(SECRET_FIXTURE);
  for (const forbidden of [
    "sk-live-abcdefghijklmnopqrstuvwx123456",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "AKIAIOSFODNN7EXAMPLE",
    "payloadsignature123",
    "hunter2hunter2",
    "s3cr3t",
    "alice@example.com",
    "/Users/alice",
    "MIIEowIBAAKCAQEA",
  ]) {
    assert.equal(text.includes(forbidden), false, `leaked ${forbidden}`);
  }
  const kinds = redactions.map((entry) => entry.kind);
  assert.ok(kinds.includes("private-key"));
  assert.ok(kinds.includes("api-key"));
  assert.ok(kinds.includes("bearer-token"));
  assert.ok(kinds.includes("credentials"));
  assert.ok(kinds.includes("secret-assignment"));
  assert.ok(kinds.includes("email"));
  assert.ok(kinds.includes("home-path"));
});

test("JSON secrets with escaped quotes are fully redacted in one pass", () => {
  const input = '{"password": "my\\"secret\\"pass!", "apiKey": "key\\"with\\"quotes"}';
  const { text, redactions } = redactSensitiveText(input);
  assert.equal(text.includes('my\\"secret'), false);
  assert.equal(text.includes('key\\"with'), false);
  assert.equal(text.includes('secret\\"pass'), false);
  assert.ok(redactions.some((entry) => entry.kind === "quoted-secret"));
  const second = redactSensitiveText(text);
  assert.equal(second.text, text);
});

test("YAML apostrophe escapes, false-prefixed values, and auth schemes are redacted", () => {
  for (const [input, leaked] of [
    ["password: 'my''secret''tail'", "secret''tail"],
    ["password=false-secret123", "secret123"],
    ["Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["Proxy-Authorization: Digest username=abc", "username=abc"],
  ] as const) {
    const { text } = redactSensitiveText(input);
    assert.equal(text.includes(leaked), false, input);
  }
  // Exact placeholder values are exempt, not mere prefixes.
  assert.equal(redactSensitiveText("password=false").text, "password=false");
  assert.equal(redactSensitiveText("password=null").text, "password=null");
  assert.equal(validateImportRule("Always use password: 'my''secret''tail'.").ok, false);
  assert.equal(validateImportRule("Always use Authorization: Basic dXNlcjpwYXNz.").ok, false);
});

test("arbitrary absolute host paths are redacted but URLs and relative paths are not", () => {
  for (const path of ["/opt/app/secret", "/var/log/x", "C:\\temp\\secret"]) {
    assert.equal(redactSensitiveText(path).text.includes("secret"), false, path);
  }
  assert.equal(
    redactSensitiveText("https://opt.example/path").text,
    "https://opt.example/path",
  );
  assert.equal(redactSensitiveText("opt/relative/path").text, "opt/relative/path");
});

test("an unterminated private-key block is redacted rather than leaked", () => {
  const { text } = redactSensitiveText(
    "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU\n",
  );
  assert.equal(text.includes("b3BlbnNzaC1rZXktdjEAAAAABG5vbmU"), false);
  assert.ok(text.includes("[REDACTED:private-key]"));
});

test("redaction is idempotent and never re-redacts its own markers", () => {
  const once = redactSensitiveText(SECRET_FIXTURE);
  const twice = redactSensitiveText(once.text);
  assert.equal(twice.text, once.text);
  assert.equal(twice.redactions.length, 0);
});

test("Claude Code transcripts are parsed from JSONL user and assistant turns", () => {
  const content = [
    JSON.stringify({
      type: "user",
      message: { role: "user", content: "Please always use pnpm in this repo." },
      timestamp: "2025-01-01T00:00:00.000Z",
    }),
    JSON.stringify({ type: "summary", summary: "ignored" }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Understood." }],
      },
    }),
    "{not json",
  ].join("\n");
  const entries = parseHistoryTranscript("claude", content);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.role, "user");
  assert.equal(entries[1]?.role, "assistant");
});

test("Codex event transcripts are parsed from payload records", () => {
  const content = [
    JSON.stringify({ type: "session_meta", payload: { id: "session" } }),
    JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "Never commit without running tests." },
      timestamp: "2025-01-01T00:00:00.000Z",
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Prefer small pull requests." }],
      },
    }),
  ].join("\n");
  const entries = parseHistoryTranscript("codex", content);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.role, "user");
  assert.equal(entries[1]?.role, "user");
});

test("candidate extraction keeps durable user preferences and ignores questions", () => {
  const entries = parseHistoryTranscript(
    "claude",
    [
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            "Please always use pnpm instead of npm in this repository.",
            "Should we use npm here?",
            "Fix the typo on line 3.",
          ].join("\n"),
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: "Always use yarn." },
      }),
    ].join("\n"),
  );
  const candidates = extractHistoryCandidates(entries, {
    source: "claude",
    projectId: "repo",
    transcriptId: "repo/session.jsonl",
  });
  assert.equal(candidates.length, 1);
  const [candidate] = candidates;
  assert.match(candidate?.rule ?? "", /pnpm/);
  assert.equal(candidate?.title, "use pnpm instead of npm in this repository");
  assert.equal(candidate?.id, historyCandidateId(candidate?.rule ?? ""));
  assert.deepEqual(candidate?.transcriptIds, ["repo/session.jsonl"]);
});

test("candidate extraction redacts a secret before it can become a rule", () => {
  const entries = parseHistoryTranscript(
    "codex",
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "user_message",
        message:
          "Always use token sk-live-abcdefghijklmnopqrstuvwx123456 for the internal API.",
      },
    }),
  );
  const candidates = extractHistoryCandidates(entries, {
    source: "codex",
    projectId: "repo",
    transcriptId: "repo/session.jsonl",
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.rule.includes("sk-live-"), false);
  assert.ok(candidates[0]?.redactions.includes("api-key"));
});

test("identical rules across transcripts merge with full attribution", () => {
  const a = extractHistoryCandidates(
    parseHistoryTranscript(
      "claude",
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "Always run the formatter." },
      }),
    ),
    { source: "claude", projectId: "repo", transcriptId: "repo/a.jsonl" },
  );
  const b = extractHistoryCandidates(
    parseHistoryTranscript(
      "claude",
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "Always run the formatter." },
      }),
    ),
    { source: "claude", projectId: "repo", transcriptId: "repo/b.jsonl" },
  );
  const merged = mergeHistoryCandidates([...a, ...b]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.occurrences, 2);
  assert.deepEqual(merged[0]?.transcriptIds.sort(), [
    "repo/a.jsonl",
    "repo/b.jsonl",
  ]);
});

test("an import rule is refused when it still contains sensitive content", () => {
  const secret = validateImportRule(
    "Always use sk-live-abcdefghijklmnopqrstuvwx123456 for the API.",
  );
  assert.equal(secret.ok, false);
  assert.match(secret.reason ?? "", /sensitive/);
  const clean = validateImportRule("Always run the relevant tests before reporting done.");
  assert.equal(clean.ok, true);
  for (const rule of [
    "Always use password=abc12 for local testing.",
    'Always use secret: "my\\"x\\"y" for local testing.',
    "Always set API_KEY=\"short\" for local testing.",
  ]) {
    const result = validateImportRule(rule);
    assert.equal(result.ok, false, rule);
    assert.match(result.reason ?? "", /sensitive/);
  }
});

test("normalization strips markdown wrappers without changing the meaning", () => {
  assert.equal(
    normalizeHistoryRule("  `Always run the formatter.`  "),
    "Always run the formatter",
  );
});

test("YAML/TOML/env quoted secrets and short unquoted passwords are redacted", () => {
  const fixtures = [
    'password: "my\\"secret\\"pass"',
    "secret = 'my\\'secret\\'pass'",
    'API_KEY="short"',
    'DB_PASSWORD="p@ss"',
    "password=abc12",
    "passwd: xyz",
    "token=abcd",
  ];
  for (const fixture of fixtures) {
    const { text } = redactSensitiveText(fixture);
    assert.equal(/my\\"secret|my\\'secret|short|p@ss|abc12|\bxyz\b|\babcd\b/.test(text), false, fixture);
  }
  assert.equal(redactSensitiveText("TOKEN=null").text, "TOKEN=null");
  assert.equal(redactSensitiveText("enabled=true").text, "enabled=true");
});
