import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  evaluateAuthorityGate,
  EvolutionGuardrailError,
  extractHistoryCandidates,
  historyCandidateId,
  MAX_IMPORT_CANDIDATES,
  MAX_SCAN_TRANSCRIPTS,
  mergeHistoryCandidates,
  parseHistoryTranscript,
  redactSensitiveText,
  validateImportRule,
  type EvolutionRecord,
  type HabitDocument,
  type HistoryCandidate,
  type HistoryImportCandidate,
  type HistoryImportInput,
  type HistoryImportResult,
  type HistoryProjectRef,
  type HistoryScanInput,
  type HistoryScanResult,
  type HistorySource,
  type HistorySourceCatalog,
  type HistoryTranscriptRef,
} from "@kuro/core";
import type { EvolutionEventBus } from "./eventBus.ts";
import { HabitExistsError, type HomeRepo } from "./homeRepo.ts";
import { isPathInside } from "./paths.ts";
import type { RuntimeStore } from "./store.ts";

/** Re-exported so the Daemon, the Desktop, and the tests share one contract. */
export type {
  HistoryImportResult,
  HistorySourceCatalog,
} from "@kuro/core";

export class HistoryScanDisabledError extends Error {
  constructor() {
    super(
      "Local history-scan onboarding is disabled for this Daemon. It is always opt-in and never runs automatically.",
    );
    this.name = "HistoryScanDisabledError";
  }
}

export class HistoryConsentRequiredError extends Error {
  constructor() {
    super(
      "Explicit consent is required to discover or scan local history. Nothing was read.",
    );
    this.name = "HistoryConsentRequiredError";
  }
}

export class HistoryRootUnavailableError extends Error {
  readonly source: HistorySource;

  constructor(source: HistorySource) {
    super(
      `No usable local ${source} history directory was found. Nothing was scanned and nothing was written.`,
    );
    this.name = "HistoryRootUnavailableError";
    this.source = source;
  }
}

export class HistorySelectionRequiredError extends Error {
  constructor() {
    super(
      "Select at least one project or transcript to scan. Kuro never scans local history automatically.",
    );
    this.name = "HistorySelectionRequiredError";
  }
}

export class HistoryTranscriptNotAllowedError extends Error {
  readonly transcriptId: string;

  constructor(transcriptId: string) {
    const safe = redactSensitiveText(transcriptId).text;
    super(
      `Transcript is not a selectable file inside the allowed local history root: ${safe}`,
    );
    this.name = "HistoryTranscriptNotAllowedError";
    this.transcriptId = safe;
  }
}

export class HistoryImportRejectedError extends Error {
  readonly rule: string;

  constructor(rule: string, reason: string) {
    const safeRule = redactSensitiveText(rule).text;
    super(`Onboarding import refused: ${reason}`);
    this.name = "HistoryImportRejectedError";
    this.rule = safeRule;
  }
}

export interface HistoryScanServiceOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  bus: EvolutionEventBus;
  claudeRoot?: string;
  codexRoot?: string;
  enabled?: boolean;
  now?: () => Date;
  idFactory?: () => string;
  /** Bound on a single transcript read (default 8 MiB). */
  maxTranscriptBytes?: number;
  /** Bound on discovered transcripts per source (default 400). */
  maxTranscripts?: number;
}

const MAX_DIRECTORY_DEPTH = 6;
/** A preview is a short-lived server-side consent record, not a persistent cache. */
const PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_PREVIEWS = 20;

interface VerifiedRoot {
  /** The configured path the user named (validated as a real directory). */
  configuredPath: string;
  /** Its canonical path, used for ancestry checks. */
  canonicalPath: string;
  dev: number;
  ino: number;
}

interface ScanPreview {
  id: string;
  source: HistorySource;
  createdAt: string;
  expiresAt: string;
  candidates: Map<string, HistoryCandidate>;
}

/** A small deterministic hash for opaque ids: no filesystem paths in the UI. */
function opaqueId(prefix: string, value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${prefix}-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Opt-in local history onboarding (Issue #10).
 *
 * The service holds only root paths until an explicit consenting request names
 * a source. Discovery returns opaque metadata; a scan reads only the selected
 * files, redacts before extraction, and returns a server-side `scanId`. Import
 * trusts ONLY that preview record, never client-fabricated attribution.
 */
export class HistoryScanService {
  private readonly store: RuntimeStore;
  private readonly homeRepo: HomeRepo;
  private readonly bus: EvolutionEventBus;
  private readonly roots: Record<HistorySource, string>;
  private readonly enabled: boolean;
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  private readonly maxTranscriptBytes: number;
  private readonly maxTranscripts: number;
  private readonly catalogCache = new Map<HistorySource, HistorySourceCatalog>();
  /** Verified root identity after rejecting symlinks and recording (dev, ino). */
  private readonly verifiedRoots = new Map<HistorySource, VerifiedRoot>();
  /** Opaque transcript id → real path. Never leaves the Daemon. */
  private readonly transcriptPaths = new Map<HistorySource, Map<string, string>>();
  private readonly previews = new Map<string, ScanPreview>();

  constructor(options: HistoryScanServiceOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.bus = options.bus;
    this.roots = {
      claude: options.claudeRoot ?? path.join(homedir(), ".claude", "projects"),
      codex: options.codexRoot ?? path.join(homedir(), ".codex", "sessions"),
    };
    this.enabled = options.enabled ?? true;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.maxTranscriptBytes = options.maxTranscriptBytes ?? 8 * 1024 * 1024;
    this.maxTranscripts = options.maxTranscripts ?? 400;
  }

  /** Discovery is metadata-only and requires explicit consent. */
  async catalog(
    source: HistorySource,
    consent: boolean,
  ): Promise<HistorySourceCatalog> {
    if (!this.enabled) throw new HistoryScanDisabledError();
    if (!consent) throw new HistoryConsentRequiredError();
    // Root validation runs on EVERY catalog/scan, even a cached one: a root
    // swapped for a symlink after discovery must not stay trusted.
    const verified = await assertDirectoryRoot(this.roots[source], source);
    const cached = this.catalogCache.get(source);
    if (cached !== undefined) {
      const bound = this.verifiedRoots.get(source);
      // Never silently re-bind a cached catalog to a different directory.
      if (
        bound === undefined ||
        bound.dev !== verified.dev ||
        bound.ino !== verified.ino ||
        bound.canonicalPath !== verified.canonicalPath
      ) {
        throw new HistoryRootUnavailableError(source);
      }
      return cached;
    }
    this.verifiedRoots.set(source, verified);
    const root = verified.canonicalPath;
    const transcripts: HistoryTranscriptRef[] = [];
    const pathById = new Map<string, string>();
    await this.walk(root, root, source, transcripts, pathById, 0);
    transcripts.sort(
      (left, right) =>
        right.modifiedAt.localeCompare(left.modifiedAt) ||
        left.id.localeCompare(right.id),
    );
    const limited = transcripts.slice(0, this.maxTranscripts);
    const projects = projectRefsFrom(limited);
    const catalog: HistorySourceCatalog = {
      source,
      // Never leak a custom host path: the API only exposes a logical label.
      rootLabel:
        this.roots[source] === path.join(homedir(), ".claude", "projects")
          ? "~/.claude"
          : this.roots[source] === path.join(homedir(), ".codex", "sessions")
            ? "~/.codex"
            : `Configured ${source === "claude" ? "Claude" : "Codex"} root`,
      available: true,
      projects,
      transcripts: limited,
    };
    this.catalogCache.set(source, catalog);
    this.transcriptPaths.set(source, pathById);
    return catalog;
  }

  /** Reads and extracts the SELECTED transcripts. */
  async scan(input: HistoryScanInput): Promise<HistoryScanResult> {
    if (!this.enabled) throw new HistoryScanDisabledError();
    if (input.consent !== true) throw new HistoryConsentRequiredError();
    if (
      (input.transcriptIds === undefined || input.transcriptIds.length === 0) &&
      input.projectId === undefined
    ) {
      throw new HistorySelectionRequiredError();
    }
    const catalog = await this.catalog(input.source, true);
    const byId = new Map(
      catalog.transcripts.map((transcript) => [transcript.id, transcript] as const),
    );
    const requested = input.transcriptIds ?? [];
    const selected =
      requested.length > 0
        ? requested.map((id) => {
            const transcript = byId.get(id);
            if (transcript === undefined) {
              throw new HistoryTranscriptNotAllowedError(id);
            }
            return transcript;
          })
        : catalog.transcripts.filter(
            (transcript) => transcript.projectId === input.projectId,
          );
    if (selected.length === 0) throw new HistorySelectionRequiredError();
    const limitedSelection = selected.slice(0, MAX_SCAN_TRANSCRIPTS);

    const candidates: HistoryCandidate[] = [];
    const redactionCounts = new Map<string, number>();
    let scannedBytes = 0;
    for (const transcript of limitedSelection) {
      const content = await this.readTranscript(transcript);
      scannedBytes += Buffer.byteLength(content, "utf8");
      const entries = parseHistoryTranscript(input.source, content);
      candidates.push(
        ...extractHistoryCandidates(entries, {
          source: input.source,
          projectId: transcript.projectId,
          transcriptId: transcript.id,
        }),
      );
    }
    const merged = mergeHistoryCandidates(candidates);
    for (const candidate of merged) {
      for (const kind of candidate.redactions) {
        redactionCounts.set(kind, (redactionCounts.get(kind) ?? 0) + 1);
      }
    }
    const now = this.now();
    const scanId = this.idFactory();
    const expiresAt = new Date(now.getTime() + PREVIEW_TTL_MS).toISOString();
    this.prunePreviews(now.getTime());
    this.previews.set(scanId, {
      id: scanId,
      source: input.source,
      createdAt: now.toISOString(),
      expiresAt,
      candidates: new Map(merged.map((candidate) => [candidate.id, candidate])),
    });
    return {
      scanId,
      expiresAt,
      source: input.source,
      projects: catalog.projects,
      transcripts: catalog.transcripts,
      selectedTranscriptIds: limitedSelection.map((transcript) => transcript.id),
      candidates: merged,
      redactions: [...redactionCounts.entries()]
        .map(([kind, count]) => ({ kind, count }))
        .sort((left, right) => left.kind.localeCompare(right.kind)),
      scannedTranscriptCount: limitedSelection.length,
      scannedBytes,
    };
  }

  /**
   * Seeds ONLY candidates bound to a live server-side preview. Rule/title edits
   * are allowed, but they remain bound to a real previewed candidate and are
   * re-redacted plus authority-checked here.
   */
  async import(input: HistoryImportInput): Promise<HistoryImportResult> {
    if (!this.enabled) throw new HistoryScanDisabledError();
    if (input.consent !== true) throw new HistoryConsentRequiredError();
    if (input.candidates.length > MAX_IMPORT_CANDIDATES) {
      throw new HistoryImportRejectedError(
        "",
        `at most ${MAX_IMPORT_CANDIDATES} candidates may be imported at once`,
      );
    }
    const preview = this.previews.get(input.scanId);
    if (preview === undefined) {
      throw new HistoryImportRejectedError(
        "",
        "this preview expired or was never created; run an explicit scan again",
      );
    }
    if (this.now().toISOString() > preview.expiresAt) {
      this.previews.delete(preview.id);
      throw new HistoryImportRejectedError(
        "",
        "this preview expired; run an explicit scan again",
      );
    }

    const habits: HabitDocument[] = [];
    const evolutions: EvolutionRecord[] = [];
    const rejected: { rule: string; reason: string }[] = [];

    for (const selection of input.candidates) {
      const previewed = preview.candidates.get(selection.id);
      if (previewed === undefined) {
        throw new HistoryImportRejectedError(
          selection.id,
          "this candidate was not part of the previewed scan",
        );
      }
      const rawRule = previewed.rule;
      const rawTitle = previewed.title;
      const validation = validateImportRule(rawRule);
      if (!validation.ok) {
        rejected.push({
          rule: redactSensitiveText(rawRule).text,
          reason: validation.reason ?? "the rule is not importable",
        });
        continue;
      }
      const titleValidation = redactSensitiveText(rawTitle);
      const ruleRedaction = redactSensitiveText(validation.rule);
      const quoteRedaction = redactSensitiveText(previewed.evidenceQuote);
      const redactions = [
        ...new Set([
          ...previewed.redactions,
          ...titleValidation.redactions.map((entry) => entry.kind),
          ...ruleRedaction.redactions.map((entry) => entry.kind),
          ...quoteRedaction.redactions.map((entry) => entry.kind),
        ]),
      ].sort();
      const gate = evaluateAuthorityGate(`${titleValidation.text}\n${validation.rule}`);
      if (gate.permissionEscalation || gate.safetyGuardrail) {
        throw new EvolutionGuardrailError([
          {
            code: gate.permissionEscalation
              ? "permission_escalation"
              : "safety_guardrail",
            message:
              "a local history candidate may never change permissions or weaken human oversight",
          },
        ]);
      }

      const evolutionId = this.idFactory();
      const appliedAt = this.now().toISOString();
      const habitId = historyCandidateId(validation.rule);
      let seeded;
      try {
        seeded = await this.homeRepo.seedHabit({
          evolutionId,
          habitId,
          title: titleValidation.text.slice(0, 120),
          rule: validation.rule,
          scope: "global",
          priority: "normal",
          locked: false,
          tags: ["onboarding", preview.source],
          source: preview.source,
          projectId: previewed.projectId,
          transcriptId: previewed.transcriptId,
          candidateId: previewed.id,
          redactions,
          appliedAt,
        });
      } catch (error) {
        if (error instanceof HabitExistsError) {
          rejected.push({
            rule: validation.rule,
            reason: "a Habit with this exact preference already exists",
          });
          continue;
        }
        if (error instanceof EvolutionGuardrailError) throw error;
        // Never let a raw path from InvalidDocumentError/Git/FS escape HTTP.
        const detail = redactSensitiveText(
          error instanceof Error ? error.message : String(error),
        ).text;
        throw new HistoryImportRejectedError(
          validation.rule,
          `the Home Repo write failed; nothing was imported (${detail})`,
        );
      }

      let record: EvolutionRecord;
      try {
        record = this.store.createEvolution({
          id: evolutionId,
          missionId: "onboarding",
          projectId: "global",
          targetKind: "habit",
          targetId: seeded.habit.id,
          targetTitle: seeded.habit.title,
          targetPath: seeded.relativePath,
          origin: "onboarding",
          action: "seed",
          title: `Seed Habit: ${seeded.habit.title}`,
          signal: "onboarding-import",
          rationale: `The user explicitly selected this finding from local ${preview.source} history during opt-in onboarding.`,
          delta: { kind: "append", target: null, content: validation.rule },
          baseCommit: seeded.baseCommit,
          commitHash: seeded.commitHash,
          evidence: {
            missionObjective: "Onboarding import from local history",
            outcome: `seeded one Habit from ${preview.source} history; redactions: ${redactions.join(", ") || "none"}`,
            signal: "onboarding-import",
            harnessId: null,
            frictionIds: [],
            contextSnapshotIds: [],
            homeCommit: seeded.baseCommit,
            includedRuleIds: [seeded.habit.id],
            lesson: validation.rule,
            quote: quoteRedaction.text,
            redactions,
            historySource: preview.source,
            historyProject: previewed.projectId,
            historyTranscript: previewed.transcriptId,
          },
          diffLines: [{ type: "add", text: validation.rule }],
          tokenDelta: 0,
          appliedAt,
        });
      } catch (error) {
        const detail = redactSensitiveText(
          error instanceof Error ? error.message : String(error),
        ).text;
        const rolledBack = await this.homeRepo
          .revertEvolution({
            commitHash: seeded.commitHash,
            relativePath: seeded.relativePath,
            message: [
              `revert(evolution): withdraw unrecorded onboarding seed ${evolutionId}`,
              "",
              `Kuro-Evolution-Id: ${evolutionId}`,
              `Kuro-Evolution-Revert-Of: ${seeded.commitHash}`,
              `Kuro-Evolution-Reason: ${detail}`,
            ].join("\n"),
          })
          .then(
            () => true,
            () => false,
          );
        throw new Error(
          rolledBack
            ? `the onboarding seed ${seeded.commitHash} could not be recorded (${detail}) and was rolled back`
            : `the onboarding seed ${seeded.commitHash} could NOT be recorded (${detail}) and could NOT be rolled back — inspect the Home Repo`,
        );
      }
      habits.push(seeded.habit);
      evolutions.push(record);
      this.bus.publish({
        type: "evolution.applied",
        missionId: "onboarding",
        evolution: record,
        reason: null,
        createdAt: this.now().toISOString(),
      });
    }

    return { habits, evolutions, rejected };
  }

  /** Reads one catalogued transcript with a non-following fd open (no TOCTOU). */
  private async readTranscript(
    transcript: HistoryTranscriptRef,
  ): Promise<string> {
    const verified = this.verifiedRoots.get(transcript.source);
    if (verified === undefined) {
      throw new HistoryTranscriptNotAllowedError(transcript.id);
    }
    const root = verified.canonicalPath;
    const relativePath = this.transcriptPaths.get(transcript.source)?.get(
      transcript.id,
    );
    if (relativePath === undefined) {
      throw new HistoryTranscriptNotAllowedError(transcript.id);
    }
    // The configured root and its canonical target must STILL be the same
    // real directory recorded during discovery: a mid-scan swap to a symlink or
    // a different inode is refused before any path is opened.
    const configuredInfo = await lstat(this.roots[transcript.source]).catch(
      () => null,
    );
    const canonicalInfo = await lstat(verified.canonicalPath).catch(() => null);
    if (
      configuredInfo === null ||
      canonicalInfo === null ||
      configuredInfo.isSymbolicLink() ||
      canonicalInfo.isSymbolicLink() ||
      !configuredInfo.isDirectory() ||
      !canonicalInfo.isDirectory() ||
      configuredInfo.dev !== verified.dev ||
      configuredInfo.ino !== verified.ino ||
      canonicalInfo.dev !== verified.dev ||
      canonicalInfo.ino !== verified.ino
    ) {
      throw new HistoryTranscriptNotAllowedError(transcript.id);
    }
    const rootReal = verified.canonicalPath;
    const target = path.resolve(rootReal, ...relativePath.split("/"));
    // 1. Pre-open: every ancestor from the root to the file must be a real
    // directory, and a root-level file directly inside the root is allowed.
    await assertNoSymlinkAncestors(rootReal, target, transcript.id);
    let handle;
    try {
      handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      throw new HistoryTranscriptNotAllowedError(transcript.id);
    }
    try {
      // 2. Verify the OPENED descriptor, not a separately resolved path.
      const fdStat = await handle.stat();
      if (!fdStat.isFile() || fdStat.size > this.maxTranscriptBytes) {
        throw new HistoryTranscriptNotAllowedError(transcript.id);
      }
      // 3. Re-validate after opening. A parent swapped between the first check
      // and `open` is caught here, and (dev, ino) proves the descriptor is the
      // exact confined file rather than a look-alike.
      await assertNoSymlinkAncestors(rootReal, target, transcript.id);
      const realTarget = await realpath(target).catch(() => null);
      if (
        realTarget === null ||
        (realTarget !== rootReal && !isPathInside(realTarget, rootReal))
      ) {
        throw new HistoryTranscriptNotAllowedError(transcript.id);
      }
      const finalStat = await lstat(realTarget).catch(() => null);
      const postConfigured = await lstat(this.roots[transcript.source]).catch(
        () => null,
      );
      const postCanonical = await lstat(verified.canonicalPath).catch(
        () => null,
      );
      if (
        finalStat === null ||
        !finalStat.isFile() ||
        finalStat.dev !== fdStat.dev ||
        finalStat.ino !== fdStat.ino ||
        postConfigured === null ||
        postCanonical === null ||
        postConfigured.isSymbolicLink() ||
        postCanonical.isSymbolicLink() ||
        postConfigured.dev !== verified.dev ||
        postConfigured.ino !== verified.ino ||
        postCanonical.dev !== verified.dev ||
        postCanonical.ino !== verified.ino
      ) {
        throw new HistoryTranscriptNotAllowedError(transcript.id);
      }
      return await handle.readFile("utf8");
    } catch (error) {
      if (error instanceof HistoryTranscriptNotAllowedError) throw error;
      throw new HistoryTranscriptNotAllowedError(transcript.id);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private prunePreviews(nowMs: number): void {
    for (const [id, preview] of this.previews) {
      if (new Date(preview.expiresAt).getTime() <= nowMs) {
        this.previews.delete(id);
      }
    }
    while (this.previews.size >= MAX_PREVIEWS) {
      const oldest = this.previews.keys().next().value;
      if (oldest === undefined) break;
      this.previews.delete(oldest);
    }
  }

  private async walk(
    root: string,
    directory: string,
    source: HistorySource,
    found: HistoryTranscriptRef[],
    pathById: Map<string, string>,
    depth: number,
  ): Promise<void> {
    if (depth > MAX_DIRECTORY_DEPTH || found.length >= this.maxTranscripts) {
      return;
    }
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(directory, entry.name);
      // lstat via Dirent semantics: never follow a symlink out of the root.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        await this.walk(root, absolute, source, found, pathById, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      let info;
      try {
        info = await lstat(absolute);
      } catch {
        continue;
      }
      if (!info.isFile() || info.isSymbolicLink()) continue;
      if (info.size > this.maxTranscriptBytes) continue;
      const directorySegments = relative.split("/").slice(0, -1);
      const rawProject = directorySegments.length > 0
        ? directorySegments.join("/")
        : source;
      const id = opaqueId("transcript", `${source}:${relative}`);
      pathById.set(id, relative);
      found.push({
        id,
        source,
        projectId: opaqueId("project", `${source}:${rawProject}`),
        projectLabel: redactSensitiveText(
          rawProject.split("/").at(-1) ?? source,
        ).text,
        label: redactSensitiveText(entry.name.replace(/\.jsonl$/, "")).text,
        sizeBytes: info.size,
        modifiedAt: info.mtime.toISOString(),
      });
      if (found.length >= this.maxTranscripts) return;
    }
  }
}

/**
 * Rejects any symlink component between a canonical root and a target. The
 * final component of the root itself is validated separately before this runs.
 */
async function assertNoSymlinkAncestors(
  rootReal: string,
  target: string,
  transcriptId: string,
): Promise<void> {
  const relative = path.relative(rootReal, target);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new HistoryTranscriptNotAllowedError(transcriptId);
  }
  const segments = relative.split(path.sep);
  let current = rootReal;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch {
      throw new HistoryTranscriptNotAllowedError(transcriptId);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new HistoryTranscriptNotAllowedError(transcriptId);
    }
  }
}

function projectRefsFrom(
  transcripts: readonly HistoryTranscriptRef[],
): HistoryProjectRef[] {
  const byProject = new Map<string, HistoryProjectRef>();
  for (const transcript of transcripts) {
    const existing = byProject.get(transcript.projectId);
    if (existing === undefined) {
      byProject.set(transcript.projectId, {
        id: transcript.projectId,
        label: transcript.projectLabel,
        transcriptCount: 1,
        lastModifiedAt: transcript.modifiedAt,
      });
      continue;
    }
    existing.transcriptCount += 1;
    if (
      existing.lastModifiedAt === null ||
      transcript.modifiedAt > existing.lastModifiedAt
    ) {
      existing.lastModifiedAt = transcript.modifiedAt;
    }
  }
  return [...byProject.values()].sort(
    (left, right) =>
      (right.lastModifiedAt ?? "").localeCompare(left.lastModifiedAt ?? "") ||
      left.id.localeCompare(right.id),
  );
}

/**
 * Refuses a configured root whose FINAL component is a symlink or not a plain
 * directory, then returns its canonical path. Ancestor symlinks (for example
 * macOS `/var` → `/private/var`) are collapsed by `realpath`; every component
 * at or below the canonical root is still lstat-checked during traversal, so a
 * symlink created inside the history tree is never followed.
 */
async function assertDirectoryRoot(
  root: string,
  source: HistorySource,
): Promise<VerifiedRoot> {
  try {
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new HistoryRootUnavailableError(source);
    }
    const canonicalPath = await realpath(root);
    const canonicalInfo = await lstat(canonicalPath);
    if (!canonicalInfo.isDirectory() || canonicalInfo.isSymbolicLink()) {
      throw new HistoryRootUnavailableError(source);
    }
    return {
      configuredPath: root,
      canonicalPath,
      dev: canonicalInfo.dev,
      ino: canonicalInfo.ino,
    };
  } catch (error) {
    if (error instanceof HistoryRootUnavailableError) throw error;
    // Never let a raw Node ENOENT/EACCES host path escape into HTTP.
    throw new HistoryRootUnavailableError(source);
  }
}
