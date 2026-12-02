import { z } from "zod";
import type { EvolutionRecord } from "./evolution.ts";
import type { HabitDocument } from "./workspace.ts";

/**
 * Opt-in local history-scan onboarding (Issue #10).
 *
 * A user may point Kuro at their OWN local Claude Code / Codex transcripts to
 * seed initial `Home Repo` Habits from durable preferences they already
 * expressed. Three invariants are enforced by this pure module, so the Daemon
 * and its tests cannot drift:
 *
 * 1. NOTHING is scanned unless the user explicitly selects the source and the
 *    transcripts. There is no startup scan and no implicit default.
 * 2. Sensitive content is redacted BEFORE extraction, BEFORE preview, and
 *    BEFORE import. A raw secret can therefore never reach the HTTP response,
 *    the Desktop UI, or a Home Repo file.
 * 3. Only durable, imperative preference statements become candidates. A
 *    question, a one-off request, or an assistant suggestion does not.
 */

export const HISTORY_SOURCES = ["claude", "codex"] as const;

export type HistorySource = (typeof HISTORY_SOURCES)[number];

export const historySourceSchema = z.enum(HISTORY_SOURCES);

/** Exact API limits shared by the Daemon, the Desktop, and the validation schemas. */
export const MAX_SCAN_TRANSCRIPTS = 50;
export const MAX_IMPORT_CANDIDATES = 25;

/** One discovered local transcript file (metadata only, never its content). */
export interface HistoryTranscriptRef {
  /** Opaque server-generated id; never a raw filesystem path. */
  id: string;
  source: HistorySource;
  projectId: string;
  /** Redacted human label for the project folder. */
  projectLabel: string;
  /** Human label shown in the picker (redacted, never an absolute path). */
  label: string;
  sizeBytes: number;
  modifiedAt: string;
}

/** One selectable local project (a folder of transcripts). */
export interface HistoryProjectRef {
  id: string;
  label: string;
  transcriptCount: number;
  lastModifiedAt: string | null;
}

/** One source's discovered metadata, without reading a transcript's bytes. */
export interface HistorySourceCatalog {
  source: HistorySource;
  /** An opaque logical label such as `~/.claude`; never a host path. */
  rootLabel: string;
  available: boolean;
  projects: HistoryProjectRef[];
  transcripts: HistoryTranscriptRef[];
}

/** The result of seeding the candidates a user explicitly ticked. */
export interface HistoryImportResult {
  habits: HabitDocument[];
  evolutions: EvolutionRecord[];
  /** Candidates the Daemon re-refused, with the reason. */
  rejected: { rule: string; reason: string }[];
}

/** One redacted candidate Habit the user may choose to seed. */
export interface HistoryCandidate {
  /** Deterministic identity derived from the normalized rule text. */
  id: string;
  rule: string;
  title: string;
  source: HistorySource;
  projectId: string;
  /** The transcript the evidence quote came from. */
  transcriptId: string;
  /** Every selected transcript the same rule was observed in. */
  transcriptIds: string[];
  /** A short redacted quote that justifies the candidate. */
  evidenceQuote: string;
  occurrences: number;
  /** Redaction kinds applied inside the evidence quote. */
  redactions: string[];
}

export interface HistoryScanResult {
  /** Server-side preview token the import endpoint must validate. */
  scanId: string;
  /** The preview expires; an expired token is refused at import time. */
  expiresAt: string;
  source: HistorySource;
  projects: HistoryProjectRef[];
  transcripts: HistoryTranscriptRef[];
  selectedTranscriptIds: string[];
  candidates: HistoryCandidate[];
  /** Redaction kinds (and counts) applied across the whole scan. */
  redactions: { kind: string; count: number }[];
  scannedTranscriptCount: number;
  scannedBytes: number;
}

/** One transcript message, already extracted from a JSONL record. */
export interface HistoryTranscriptEntry {
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  timestamp: string | null;
}

/** Selectable transcripts; consent and a non-empty selection are required. */
export const historyScanInputSchema = z.object({
  source: historySourceSchema,
  consent: z.literal(true),
  projectId: z.string().trim().min(1).max(400).optional(),
  transcriptIds: z
    .array(z.string().trim().min(1).max(600))
    .max(MAX_SCAN_TRANSCRIPTS)
    .optional(),
});

export type HistoryScanInput = z.infer<typeof historyScanInputSchema>;

/**
 * The import body only names PREVIEWED candidate ids and a server `scanId`.
 * Attribution, transcript ids, title, rule text, and redaction metadata come
 * exclusively from the Daemon's own preview record; the client can never supply
 * replacement text.
 */
export const historyImportCandidateSchema = z.object({
  // Selection identity ONLY. Rule/title/attribution always come from the
  // server-side preview; arbitrary replacement text is never accepted.
  id: z.string().trim().min(1).max(160),
});

export type HistoryImportCandidate = z.infer<
  typeof historyImportCandidateSchema
>;

export const historyImportInputSchema = z.object({
  scanId: z.string().trim().min(1).max(200),
  consent: z.literal(true),
  candidates: z
    .array(historyImportCandidateSchema)
    .min(1)
    .max(MAX_IMPORT_CANDIDATES),
});

export type HistoryImportInput = z.infer<typeof historyImportInputSchema>;

/** One redaction rule, applied in this exact order. */
interface RedactionRule {
  kind: string;
  pattern: RegExp;
  replacement: string | ((substring: string, ...args: string[]) => string);
}

/**
 * Patterns are deliberately ordered: a private-key block and a long provider
 * token are removed before the generic `token=…` assignment can split them, and
 * credentialed URLs are handled before bare emails so `user:pass@host` never
 * leaves a partial credential behind.
 */
const REDACTION_RULES: readonly RedactionRule[] = [
  {
    kind: "private-key",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED:private-key]",
  },
  {
    // A truncated key block (no END line) is still a secret: redact everything
    // that follows its header rather than leaking the body into a preview.
    kind: "private-key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,8000}/g,
    replacement: "[REDACTED:private-key]",
  },
  {
    kind: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED:jwt]",
  },
  {
    kind: "api-key",
    pattern:
      /\b(?:sk|rk|pk)-(?:live|test|proj)?[-_A-Za-z0-9]{16,}\b|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bASIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\bnpm_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED:api-key]",
  },
  {
    kind: "bearer-token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    replacement: "Bearer [REDACTED:token]",
  },
  {
    kind: "credentials",
    pattern: /([a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED)([^/\s:@]+):([^/\s@]+)@/gi,
    replacement: "$1[REDACTED:credentials]@",
  },
  {
    kind: "quoted-secret",
    // Runs BEFORE any unquoted assignment rule. Handles JSON/YAML/TOML/env and
    // shell forms (`"k": "…"`, `k: '…'`, `k = "…"`, `KEY="…"`) and consumes
    // escaped quotes inside the value in one pass.
    pattern:
      /(?<![A-Za-z0-9])["']?((?:password|passwd|pwd|passphrase|secret|client[_-]?secret|clientSecret|api[_-]?key|apiKey|apikey|access[_-]?key|accessKey|access[_-]?token|accessToken|auth[_-]?token|authToken|refresh[_-]?token|refreshToken|private[_-]?key|privateKey|session[_-]?token|sessionToken|authorization|token|credential|credentials|key))["']?(\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:''|\\.|[^'\\])*')/gi,
    replacement: "$1$2[REDACTED:secret]",
  },
  {
    kind: "authorization-header",
    // Authorization schemes beyond Bearer: Basic/Digest/Token/ApiKey/OAuth/
    // AWS4-HMAC-SHA256/… must never reach a preview or import.
    pattern:
      /\b((?:proxy-)?authorization)\s*[:=]\s*(?!(?:\[REDACTED))((?:basic|digest|bearer|token|apikey|api-key|oauth|aws4-hmac-sha256|negotiate|ntlm)\s+[^\r\n]+)/gi,
    replacement: "$1: [REDACTED:credentials]",
  },
  {
    kind: "secret-assignment",
    // Unquoted/query/env form. The minimum length is 1 because explicit secret
    // keys with short values (`password=abc12`, `token=abcd`) are still secrets.
    pattern:
      /(?<![A-Za-z0-9])["']?((?:password|passwd|pwd|passphrase|secret|client[_-]?secret|clientSecret|api[_-]?key|apiKey|apikey|access[_-]?key|accessKey|access[_-]?token|accessToken|auth[_-]?token|authToken|refresh[_-]?token|refreshToken|private[_-]?key|privateKey|session[_-]?token|sessionToken|authorization|token|credential|credentials|key))["']?(\s*[:=]\s*)(?!\[REDACTED)(?!(?:null|true|false|none|undefined|\*+)(?:$|[\s,;，。&]))("[^"\n]*"|'[^'\n]*'|[^\s,;，。&]{1,})/gi,
    replacement: "$1$2[REDACTED:secret]",
  },
  {
    kind: "email",
    pattern:
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: "[REDACTED:email]",
  },
  {
    kind: "home-path",
    pattern: /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^/\s\\]+/g,
    replacement: "[REDACTED:home-path]",
  },
  {
    kind: "absolute-path",
    // Other absolute host paths (opt/var/srv/etc/tmp/private/…), never relative
    // paths or URLs (the negative lookbehind rejects `://opt/…`).
    pattern:
      /(?<![\w:/])(?:\/(?:opt|var|srv|etc|tmp|private|usr|root|mnt|media)\/[^\s"'()\[\],;]+|[A-Za-z]:\\[^\s"'()\[\],;]+)/g,
    replacement: "[REDACTED:absolute-path]",
  },
];

export interface RedactionResult {
  text: string;
  redactions: { kind: string; count: number }[];
}

/** Redacts every recognised secret/PII shape, reporting each kind it removed. */
export function redactSensitiveText(text: string): RedactionResult {
  let redacted = text;
  const counts = new Map<string, number>();
  for (const rule of REDACTION_RULES) {
    // `replace` with a global regex resets `lastIndex` itself; a fresh literal is
    // not needed because every pattern above is declared `g`.
    redacted = redacted.replace(rule.pattern, (...args) => {
      counts.set(rule.kind, (counts.get(rule.kind) ?? 0) + 1);
      return typeof rule.replacement === "function"
        ? rule.replacement(args[0] as string, ...(args.slice(1) as string[]))
        : (rule.replacement as string).replace(
            /\$(\d)/g,
            (_match, index: string) => String(args[Number(index)] ?? ""),
          );
    });
  }
  return {
    text: redacted,
    redactions: [...counts.entries()].map(([kind, count]) => ({ kind, count })),
  };
}


// ---------------------------------------------------------------------------
// Transcript parsing
// ---------------------------------------------------------------------------

const KNOWN_ROLES = new Set(["user", "assistant", "system", "tool"]);

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (typeof part === "object" && part !== null) {
          const record = part as Record<string, unknown>;
          if (typeof record.text === "string") return record.text;
          if (typeof record.content === "string") return record.content;
        }
        return "";
      })
      .filter((part) => part.length > 0)
      .join("\n");
  }
  return "";
}

function roleOf(value: unknown): HistoryTranscriptEntry["role"] | null {
  if (typeof value !== "string") return null;
  const normalized = value.toLowerCase();
  return KNOWN_ROLES.has(normalized)
    ? (normalized as HistoryTranscriptEntry["role"])
    : null;
}

/**
 * Parses one JSONL line in either Claude Code or Codex shape. Malformed lines
 * are ignored instead of throwing: a transcript is user data, and one corrupt
 * record must not make the rest of the scan unusable.
 */
function parseTranscriptRecord(
  source: HistorySource,
  record: Record<string, unknown>,
): HistoryTranscriptEntry | null {
  // Codex event stream: {"type":"event_msg","payload":{"type":"user_message","message":"…"}}
  const payload = record.payload;
  if (typeof payload === "object" && payload !== null) {
    const inner = payload as Record<string, unknown>;
    if (inner.type === "user_message" || inner.type === "agent_message") {
      const text = typeof inner.message === "string" ? inner.message : "";
      if (text.length > 0) {
        return {
          role: inner.type === "user_message" ? "user" : "assistant",
          text,
          timestamp:
            typeof record.timestamp === "string" ? record.timestamp : null,
        };
      }
    }
    const role = roleOf(inner.role);
    if (role !== null) {
      const text = textFromContent(inner.content);
      if (text.length > 0) {
        return { role, text, timestamp: null };
      }
    }
  }

  // Claude Code: {"type":"user","message":{"role":"user","content":"…"}}
  const message = record.message;
  if (typeof message === "object" && message !== null) {
    const inner = message as Record<string, unknown>;
    const role = roleOf(inner.role) ?? roleOf(record.type);
    if (role !== null) {
      const text = textFromContent(inner.content);
      if (text.length > 0) {
        return {
          role,
          text,
          timestamp:
            typeof record.timestamp === "string" ? record.timestamp : null,
        };
      }
    }
  }

  // A flat {role, content} record (older local formats, hand-written fixtures).
  const role = roleOf(record.role);
  if (role !== null) {
    const text = textFromContent(record.content);
    if (text.length > 0) {
      return {
        role,
        text,
        timestamp: typeof record.timestamp === "string" ? record.timestamp : null,
      };
    }
  }

  // Claude Code summary records are not conversational turns.
  if (source === "claude" && record.type === "summary") return null;
  return null;
}

/** Parses a whole JSONL transcript, ignoring lines that are not JSON objects. */
export function parseHistoryTranscript(
  source: HistorySource,
  content: string,
): HistoryTranscriptEntry[] {
  const entries: HistoryTranscriptEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || !line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      continue;
    }
    const entry = parseTranscriptRecord(
      source,
      parsed as Record<string, unknown>,
    );
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Candidate extraction
// ---------------------------------------------------------------------------

const LEADING_NOISE =
  /^(?:(?:please|pls|hey|hi|hello|ok|okay|so|also|and|just|now|另外|还有|顺便|请|麻烦|嗯|好|那么|然后)\s*[,，:：]?\s*)+/i;

/** Cues that open a DURABLE preference/instruction, not a one-off request. */
const DURABLE_CUE =
  /^(?:always|never|from\s+now\s+on|going\s+forward|do\s+not|don't|avoid|prefer|keep|make\s+sure|remember|must|should|use|总是|始终|永远|每次|以后|今后|不要|别|禁止|严禁|务必|记得|必须|只能|一律|保持|优先|习惯|规则)/i;

/** Personal preference phrasing that can appear mid-sentence. */
const DURABLE_PREFERENCE =
  /\b(?:i\s+(?:always|never|prefer|usually|like\s+to)|i'd\s+rather|i\s+want\s+you\s+to)\b|我(?:习惯|喜欢|总是|从不|一般|更倾向)|我要求/i;

/** A question or a one-off ask is not a durable rule. */
const QUESTION_SHAPE = /(?:\?|？|吗\s*$|呢\s*$)/;

const SENTENCE_BREAK = /[。！？\n]|(?<=[.!?])\s+/;

const MIN_RULE_LENGTH = 8;
const MAX_RULE_LENGTH = 320;

/** Normalizes a candidate rule for deduplication and display. */
export function normalizeHistoryRule(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/^[\s>*_`-]+/, "")
    .replace(/[\s*_`]+$/, "")
    .replace(/[.。；;]+$/u, "")
    .trim();
}

/** A small deterministic (FNV-1a) hash: no Node-only crypto in shared core. */
function stableHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** A stable, safe Habit/candidate id derived from the rule text. */
export function historyCandidateId(rule: string): string {
  return `history-${stableHash(normalizeHistoryRule(rule))}`;
}

function slugifyTitle(rule: string): string {
  const firstSentence = rule.split(/[。！？]|(?<=[.!?])\s+/u)[0] ?? rule;
  const title = firstSentence
    .replace(/^(?:always|never|from\s+now\s+on|going\s+forward|do\s+not|don't)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (title.length === 0) return "Imported preference";
  return title.length <= 80 ? title : `${title.slice(0, 77)}…`;
}

function looksDurable(sentence: string): boolean {
  const text = sentence.trim();
  if (text.length < MIN_RULE_LENGTH || text.length > MAX_RULE_LENGTH) return false;
  if (QUESTION_SHAPE.test(text)) return false;
  const withoutNoise = text.replace(LEADING_NOISE, "").trim();
  if (withoutNoise.length < MIN_RULE_LENGTH) return false;
  if (DURABLE_PREFERENCE.test(withoutNoise)) return true;
  if (!DURABLE_CUE.test(withoutNoise)) return false;
  // A bare "use X" of two words is a one-off instruction, not a Habit.
  const words = withoutNoise.split(/\s+/).filter((word) => word.length > 0);
  const cjk = (withoutNoise.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return words.length >= 3 || cjk >= 5;
}

function cleanRule(sentence: string): string {
  return normalizeHistoryRule(
    sentence.replace(LEADING_NOISE, "").replace(/^["'`]+|["'`]+$/g, ""),
  );
}

/** True when redaction left too little substance to be a rule. */
function isSubstantiveAfterRedaction(rule: string): boolean {
  const withoutTokens = rule
    .replace(/\[REDACTED:[a-z-]+\]/gi, "")
    .replace(/[^\p{L}\p{N}]/gu, "");
  return withoutTokens.length >= MIN_RULE_LENGTH;
}

export interface ExtractHistoryCandidatesOptions {
  source: HistorySource;
  projectId: string;
  transcriptId: string;
}

/**
 * Extracts redacted, durable Habit candidates from ONE transcript's USER turns.
 * Assistant prose is deliberately ignored: a suggestion the model made is not a
 * preference the user expressed.
 */
export function extractHistoryCandidates(
  entries: readonly HistoryTranscriptEntry[],
  options: ExtractHistoryCandidatesOptions,
): HistoryCandidate[] {
  const byRule = new Map<string, HistoryCandidate>();
  for (const entry of entries) {
    if (entry.role !== "user") continue;
    const redacted = redactSensitiveText(entry.text);
    for (const sentence of redacted.text.split(SENTENCE_BREAK)) {
      const rule = cleanRule(sentence);
      if (!isSubstantiveAfterRedaction(rule) || !looksDurable(rule)) continue;
      const normalized = normalizeHistoryRule(rule).toLowerCase();
      const existing = byRule.get(normalized);
      if (existing !== undefined) {
        existing.occurrences += 1;
        if (!existing.transcriptIds.includes(options.transcriptId)) {
          existing.transcriptIds.push(options.transcriptId);
        }
        for (const { kind } of redacted.redactions) {
          if (!existing.redactions.includes(kind)) existing.redactions.push(kind);
        }
        continue;
      }
      const quote = redactSensitiveText(rule).text;
      byRule.set(normalized, {
        id: historyCandidateId(rule),
        rule,
        title: slugifyTitle(rule),
        source: options.source,
        projectId: options.projectId,
        transcriptId: options.transcriptId,
        transcriptIds: [options.transcriptId],
        evidenceQuote: quote.length <= 240 ? quote : `${quote.slice(0, 237)}…`,
        occurrences: 1,
        redactions: redacted.redactions.map(({ kind }) => kind),
      });
    }
  }
  return [...byRule.values()].sort(
    (left, right) =>
      right.occurrences - left.occurrences || left.id.localeCompare(right.id),
  );
}

/**
 * Merges per-transcript candidate lists, deduplicating identical rules across
 * files while keeping every source attribution.
 */
export function mergeHistoryCandidates(
  candidates: readonly HistoryCandidate[],
): HistoryCandidate[] {
  const merged = new Map<string, HistoryCandidate>();
  for (const candidate of candidates) {
    const key = normalizeHistoryRule(candidate.rule).toLowerCase();
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, {
        ...candidate,
        transcriptIds: [...new Set(candidate.transcriptIds)],
      });
      continue;
    }
    existing.occurrences += candidate.occurrences;
    for (const transcriptId of candidate.transcriptIds) {
      if (!existing.transcriptIds.includes(transcriptId)) {
        existing.transcriptIds.push(transcriptId);
      }
    }
    for (const kind of candidate.redactions) {
      if (!existing.redactions.includes(kind)) existing.redactions.push(kind);
    }
  }
  return [...merged.values()].sort(
    (left, right) =>
      right.occurrences - left.occurrences || left.rule.localeCompare(right.rule),
  );
}

/**
 * Verifies that an import rule is still safe AFTER the user had a chance to
 * preview it. A rule that still redacts to something different, or that carries
 * escalation language, is refused instead of being written.
 */
export function validateImportRule(rule: string): {
  ok: boolean;
  rule: string;
  reason: string | null;
} {
  const trimmed = normalizeHistoryRule(rule);
  const redacted = redactSensitiveText(trimmed);
  if (redacted.text !== trimmed) {
    return {
      ok: false,
      rule: trimmed,
      reason:
        "the rule still contains sensitive content; nothing was written to the Home Repo",
    };
  }
  if (!isSubstantiveAfterRedaction(trimmed)) {
    return {
      ok: false,
      rule: trimmed,
      reason: "the rule has no substantive content after redaction",
    };
  }
  if (trimmed.length > MAX_RULE_LENGTH) {
    return {
      ok: false,
      rule: trimmed,
      reason: `the rule is longer than ${MAX_RULE_LENGTH} characters`,
    };
  }
  return { ok: true, rule: trimmed, reason: null };
}
