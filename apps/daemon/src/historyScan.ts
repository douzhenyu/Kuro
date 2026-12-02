import { randomUUID } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  evaluateAuthorityGate,
  EvolutionGuardrailError,
  extractHistoryCandidates,
  historyCandidateId,
  mergeHistoryCandidates,
  parseHistoryTranscript,
  validateImportRule,
  type EvolutionRecord,
  type HabitDocument,
  type HistoryImportCandidate,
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
import { canonicalPath, isPathInside } from "./paths.ts";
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

export class HistoryRootUnavailableError extends Error {
  readonly source: HistorySource;

  constructor(source: HistorySource) {
    super(
      `No local ${source} history directory was found. Nothing was scanned and nothing was written.`,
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
    super(
      `Transcript is not a selectable file inside the allowed local history root: ${transcriptId}`,
    );
    this.name = "HistoryTranscriptNotAllowedError";
    this.transcriptId = transcriptId;
  }
}

export class HistoryImportRejectedError extends Error {
  readonly rule: string;

  constructor(rule: string, reason: string) {
    super(`Onboarding import refused: ${reason}`);
    this.name = "HistoryImportRejectedError";
    this.rule = rule;
  }
}

export interface HistoryScanServiceOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  bus: EvolutionEventBus;
  /** Defaults to `~/.claude/projects`. */
  claudeRoot?: string;
  /** Defaults to `~/.codex/sessions`. */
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

/**
 * Opt-in local history onboarding (Issue #10).
 *
 * The service is constructed with the local roots, but it NEVER reads them at
 * startup: `catalog()`, `scan()`, and `import()` only ever run because an
 * explicit HTTP request named the source and the transcripts. Every candidate is
 * redacted in `@kuro/core` before it can reach a response, and re-redacted at
 * import time before a Home Repo byte is written.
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
  private catalogCache = new Map<HistorySource, HistorySourceCatalog>();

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

  /** Discovery is metadata-only and never reads a transcript's bytes. */
  async catalog(source: HistorySource): Promise<HistorySourceCatalog> {
    if (!this.enabled) throw new HistoryScanDisabledError();
    const cached = this.catalogCache.get(source);
    if (cached !== undefined) return cached;
    const root = this.roots[source];
    const available = await directoryExists(root);
    if (!available) throw new HistoryRootUnavailableError(source);
    const transcripts: HistoryTranscriptRef[] = [];
    await this.walk(root, root, source, transcripts, 0);
    transcripts.sort(
      (left, right) =>
        right.modifiedAt.localeCompare(left.modifiedAt) ||
        left.id.localeCompare(right.id),
    );
    const limited = transcripts.slice(0, this.maxTranscripts);
    const projects = projectRefsFrom(limited);
    const catalog: HistorySourceCatalog = {
      source,
      root,
      available: true,
      projects,
      transcripts: limited,
    };
    this.catalogCache.set(source, catalog);
    return catalog;
  }

  /**
   * Reads and extracts the SELECTED transcripts. The scan is bounded, local, and
   * returns only redacted candidates plus redaction notices.
   */
  async scan(input: HistoryScanInput): Promise<HistoryScanResult> {
    if (!this.enabled) throw new HistoryScanDisabledError();
    const catalog = await this.catalog(input.source);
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
        : input.projectId === undefined
          ? []
          : catalog.transcripts.filter(
              (transcript) => transcript.projectId === input.projectId,
            );
    if (selected.length === 0) throw new HistorySelectionRequiredError();

    const candidates = [];
    const redactionCounts = new Map<string, number>();
    let scannedBytes = 0;
    for (const transcript of selected) {
      const content = await this.readTranscript(transcript);
      scannedBytes += Buffer.byteLength(content, "utf8");
      const entries = parseHistoryTranscript(input.source, content);
      const extracted = extractHistoryCandidates(entries, {
        source: input.source,
        projectId: transcript.projectId,
        transcriptId: transcript.id,
      });
      candidates.push(...extracted);
    }
    const merged = mergeHistoryCandidates(candidates);
    for (const candidate of merged) {
      for (const kind of candidate.redactions) {
        redactionCounts.set(kind, (redactionCounts.get(kind) ?? 0) + 1);
      }
    }
    return {
      source: input.source,
      projects: catalog.projects,
      transcripts: catalog.transcripts,
      selectedTranscriptIds: selected.map((transcript) => transcript.id),
      candidates: merged,
      redactions: [...redactionCounts.entries()]
        .map(([kind, count]) => ({ kind, count }))
        .sort((left, right) => left.kind.localeCompare(right.kind)),
      scannedTranscriptCount: selected.length,
      scannedBytes,
    };
  }

  /**
   * Seeds ONLY the candidates the user ticked. Every rule is re-redacted and
   * re-checked against the authority guardrails here, so a tampered request can
   * neither smuggle a secret nor an escalation into the Home Repo.
   */
  async import(
    candidates: readonly HistoryImportCandidate[],
  ): Promise<HistoryImportResult> {
    if (!this.enabled) throw new HistoryScanDisabledError();
    const catalogs = new Map<HistorySource, HistorySourceCatalog>();
    const habits: HabitDocument[] = [];
    const evolutions: EvolutionRecord[] = [];
    const rejected: { rule: string; reason: string }[] = [];

    for (const candidate of candidates) {
      // Attribution must name a real selectable transcript: an arbitrary path
      // or an invented project is refused instead of being recorded as evidence.
      let catalog = catalogs.get(candidate.source);
      if (catalog === undefined) {
        catalog = await this.catalog(candidate.source);
        catalogs.set(candidate.source, catalog);
      }
      const transcript = catalog.transcripts.find(
        (entry) => entry.id === candidate.transcriptId,
      );
      if (
        transcript === undefined ||
        transcript.projectId !== candidate.projectId
      ) {
        throw new HistoryTranscriptNotAllowedError(candidate.transcriptId);
      }

      const validation = validateImportRule(candidate.rule);
      if (!validation.ok) {
        rejected.push({
          rule: candidate.rule,
          reason: validation.reason ?? "the rule is not importable",
        });
        continue;
      }
      const gate = evaluateAuthorityGate(validation.rule);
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
      const title = (candidate.title ?? validation.rule).slice(0, 120);
      let seeded;
      try {
        seeded = await this.homeRepo.seedHabit({
          evolutionId,
          habitId,
          title,
          rule: validation.rule,
          scope: "global",
          priority: "normal",
          locked: false,
          tags: ["onboarding", candidate.source],
          source: candidate.source,
          projectId: candidate.projectId,
          transcriptId: candidate.transcriptId,
          candidateId: candidate.id ?? habitId,
          redactions: [],
          appliedAt,
        });
      } catch (error) {
        // "This exact preference is already a Habit" is benign for a repeated
        // import: it is reported, not treated as a failure of the whole batch.
        if (error instanceof HabitExistsError) {
          rejected.push({
            rule: validation.rule,
            reason: "a Habit with this exact preference already exists",
          });
          continue;
        }
        throw error;
      }

      let record: EvolutionRecord;
      try {
        record = this.store.createEvolution({
          id: evolutionId,
          // Onboarding is a human-approved import, not a Mission.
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
          rationale: `The user explicitly selected this finding from local ${candidate.source} history during opt-in onboarding.`,
          delta: { kind: "append", target: null, content: validation.rule },
          baseCommit: seeded.baseCommit,
          commitHash: seeded.commitHash,
          evidence: {
            missionObjective: "Onboarding import from local history",
            outcome: `seeded one Habit from ${candidate.source} transcript ${candidate.transcriptId}`,
            signal: "onboarding-import",
            harnessId: null,
            frictionIds: [],
            contextSnapshotIds: [],
            homeCommit: seeded.baseCommit,
            includedRuleIds: [seeded.habit.id],
            lesson: validation.rule,
            quote: candidate.evidenceQuote ?? validation.rule,
          },
          diffLines: appliedDiffFor(validation.rule),
          tokenDelta: 0,
          appliedAt,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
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

  /** Reads one catalogued transcript after proving it still stays in its root. */
  private async readTranscript(
    transcript: HistoryTranscriptRef,
  ): Promise<string> {
    const root = this.roots[transcript.source];
    const target = path.resolve(root, ...transcript.relativePath.split("/"));
    const info = await stat(target);
    if (!info.isFile() || info.size > this.maxTranscriptBytes) {
      throw new HistoryTranscriptNotAllowedError(transcript.id);
    }
    const canonicalRoot = canonicalPath(root);
    const canonicalTarget = canonicalPath(target);
    if (!isPathInside(canonicalTarget, canonicalRoot)) {
      throw new HistoryTranscriptNotAllowedError(transcript.id);
    }
    return readFile(canonicalTarget, "utf8");
  }

  private async walk(
    root: string,
    directory: string,
    source: HistorySource,
    found: HistoryTranscriptRef[],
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
      // A symlink is never followed: the allowed root is the only writable or
      // readable boundary this feature may ever cross.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        await this.walk(root, absolute, source, found, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      let info;
      try {
        info = await stat(absolute);
      } catch {
        continue;
      }
      if (info.size > this.maxTranscriptBytes) continue;
      const segments = relative.split("/");
      const projectId =
        segments.length > 1
          ? segments.slice(0, -1).join("/")
          : source;
      found.push({
        id: relative,
        source,
        projectId,
        label: entry.name.replace(/\.jsonl$/, ""),
        relativePath: relative,
        sizeBytes: info.size,
        modifiedAt: info.mtime.toISOString(),
      });
      if (found.length >= this.maxTranscripts) return;
    }
  }
}

function appliedDiffFor(rule: string): { type: "add"; text: string }[] {
  return [{ type: "add", text: rule }];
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
        label:
          transcript.projectId.split("/").at(-1) ?? transcript.projectId,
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

async function directoryExists(target: string): Promise<boolean> {
  try {
    const info = await stat(target);
    return info.isDirectory();
  } catch {
    return false;
  }
}
