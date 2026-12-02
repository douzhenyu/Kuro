# Deterministic idle Dream consolidation and opt-in local history onboarding

Kuro's slow cadence (ADR-0005) and first-run bootstrap need a design that is both autonomous and forensic. Two decisions follow from the existing guardrail model:

## Idle Dream is a deterministic Home Repo policy, not a free-form model rewrite

This ADR **refines** ADR-0005's slow-cadence `Dream` execution mechanism; it does not replace any ADR-0005 guardrail. Dream operates inside Kuro's pure control plane (ADR-0001): it does **not** embed a first-party LLM loop. `@kuro/core` owns the consolidation policy as a deterministic function of Home Repo text plus persisted Context Snapshot outcomes. Every ADR-0005 invariant still holds: incremental single-document edits, locked-rule preservation, non-escalation, evidence attribution, and one-click/automatic reversibility. `analyzeDreamPlan()` reads Habit documents plus persisted `Context Snapshot` provenance and `Friction`, then proposes exactly three action shapes: `merge` (remove one duplicate line or archive the redundant single-rule document), `resolve-conflict` (remove the losing side of a direct polarity contradiction), and `archive` (retire a line with an explicit deprecation marker, or archive a whole single-rule Habit). The Daemon applies each action through an atomic single-file Evolution write boundary — either a targeted line delta or an `archived: true` frontmatter transition — so a full-file rewrite is structurally impossible.

Hard rules:

- `locked` Habit documents are skipped before a rule is read.
- User-protective lines (approval, permissions, safety, destructive-action prohibitions) are never targets.
- Runtime Context Budget exclusion (`excludedRuleIds`) is only reported. It is never a reason to archive a rule; low frequency alone never deletes knowledge.
- A pass is admitted only when no Mission is in flight. A manual trigger may bypass the idle check because it writes only the separate Home Repo, and `HomeRepo` serializes its Git writes.
- Each action is one atomic `Kuro-Evolution-*` commit with `Origin: dream` and `Action: merge|resolve-conflict|archive`, so the Evolution Timeline lists it and one-click `git revert` restores it.
- Dream commits participate in ADR-0005's regression auto-rollback: a later Mission whose compiled Context Snapshot actually carried the consolidated Habit, and whose corrective Friction follows the Dream commit, withdraws it automatically. Onboarding seeds are excluded because they are explicit user preferences, not autonomous lessons.
- A user's manual `git revert` is fed back into the next Dream plan, so the same consolidation is not immediately re-applied.

Dream uses exactly two single-file atomic Home Repo commit primitives: (a) a targeted line delta for multi-rule edits, and (b) a single-file `archived: true` frontmatter transition for whole single-rule Habit archiving. Both are normal `Kuro-Evolution-*` commits and both are reversible with `git revert`; there is never a multi-file rewrite.

`archive` retires a line from active compilation while its full text remains in the reversible commit diff, the commit's `Kuro-Evolution-Rule` trailer, and the Evolution record. Git history is the archive; a second archive document would break the atomic single-document commit shape that makes hydration and rollback reliable.

## Onboarding history scan is explicit, local-only, and two-phase

Nothing under `~/.claude` or `~/.codex` is listed or read at Daemon or Desktop startup. The service holds only root paths until an HTTP request names a source. Discovery returns metadata only; a scan reads only the selected `.jsonl` files, and every message is redacted before candidate extraction. Candidates carry redaction notices and source attribution into an explicit preview; only ticked candidates are imported.

Import re-runs redaction and the authority gate on each rule, so a tampered client cannot smuggle a secret or an escalation into the Home Repo. Each imported preference becomes a new Habit committed atomically with `Origin: onboarding` and `Action: seed`, which is inspectable and reversible in the same Timeline.

## Considered Options

- **Model-driven Dream rewrite** — closer to "the model audits knowledge", but non-deterministic, hard to review, and unnecessary: deduplication, polarity contradiction, and explicit deprecation are mechanically decidable.
- **Archive into a second `habits/archive/` document** — preserves text in a dedicated file, but each action would touch two paths, breaking the one-document atomic commit that hydration and `git revert` rely on.
- **Auto-scan history on first boot** — better demo, but reads private transcripts without consent and violates the opt-in boundary.
- **Import un-redacted transcript text and redact on display** — a raw secret would cross the process/UI boundary; redaction must happen before extraction and before any preview or write.

## Consequences

- Dream cannot be prompted into deleting a useful low-frequency rule; the worst case of an idle pass is a reviewable, revertible duplicate/contradiction/archive commit.
- Dream and onboarding records use `missionId: "dream" | "onboarding"` and `projectId: "global"` sentinels, because they are global knowledge maintenance rather than Mission outcomes.
- Regression auto-rollback covers `reflection` and `dream`; onboarding seeds are excluded because they are user-chosen. Dream regression evidence is global (any Project whose snapshot carried the Habit), while reflection evidence stays Project-scoped.
- The local history roots are Daemon options, so deterministic tests point them at fixtures and the real user roots are never touched.
- Daemon discovery/scan require explicit consent, scanning returns a short-lived server-side `scanId`, and import trusts only that preview record. Opaque transcript/project ids and redaction-before-persistence keep raw paths and secrets out of the UI, Git, SQLite, SSE, and error responses.
