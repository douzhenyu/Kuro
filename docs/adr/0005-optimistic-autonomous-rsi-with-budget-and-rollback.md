# Dual-cadence autonomous evolution with incremental deltas and hard guardrails

Kuro adopts an **Autonomous-First** self-improvement model instead of a human-gated approval queue or a heavy enterprise trial pipeline. Rather than interrupting the developer with "Pin this?" prompts, toggle walls, or an Evolution approval inbox, the model itself decides when and how to evolve personal knowledge across two natural cadences (inspired by Auto-Dream / MemFS and Agentic Context Engineering):

1. **Fast cadence (post-mission reflection)**: After a Mission finishes, the model evaluates observed `Friction` and natural outcome signals (clean acceptance, live interjections, review rejections, or manual reverts). If nothing worth keeping emerged, it makes zero edits; otherwise it applies an **atomic incremental delta** to the relevant Habit or Agent file in the `Home Repo` and emits a calm, ignorable micro-notice with one-click Undo.
2. **Slow cadence (`Dream` consolidation)**: During idle periods, an asynchronous pass audits `Home Repo` knowledge to merge duplicates, resolve contradictions, and archive genuinely obsolete entries.

To prevent context collapse, prompt bloat, or runaway self-modification without reintroducing human micromanagement, code-enforced guardrails govern every evolution:

- **Incremental deltas only**: Full-file rewrites of the knowledge base are forbidden; edits must be atomic, evidence-linked Git commits in `~/kuro-home`.
- **Runtime Context Budget ≠ Knowledge Deletion**: Filtering low-frequency rules out of a single run's `Context Snapshot` does not delete them from the `Home Repo`; long-term archiving is handled separately during `Dream` passes.
- **Strict non-escalation**: Autonomous evolution may refine Habits, Agent checklists, Skills, and routing notes, but may never expand tool permissions, modify safety guardrails, or alter user-locked rules.
- **Reversibility**: Every evolution links to `Context Snapshot` attribution and can be reversed via one-click `git revert` in the Evolution Timeline or automatically reverted on clear regression.

## Considered Options

- **Approval-First (Human-Gated RSI)**: Every Pin and Evolution waits in an inbox for manual review. Safe, but turns the developer into a project manager for their AI.
- **Heavy multi-stage enterprise trial pipeline (`Candidate → Trial → Statistical Gate → Active`)**: Sound for high-volume SaaS fleets, but a solo developer runs too few Missions per week to ever feel timely improvement.
- **Unbounded full-rewrite auto-memory**: Easy to prototype, but suffers from context collapse (distilling crisp lessons into vague platitudes) and prompt bloat.
- **Model-driven dual-cadence incremental evolution with code guardrails (chosen)**: Keeps evolution immediate and quiet while preventing context collapse, self-escalation, and irreversible drift.

## Consequences

- `Evolution` records represent applied (or reverted / auto-reverted) atomic Git commits linked to concrete `Friction` evidence and `Context Snapshot`s.
- Every `Habit` and Agent rule supports a `locked` flag protecting ironclad user constraints from autonomous edits or `Dream` consolidation.
- The GUI remains calm by default: no pending-approval red badges, collapsed inspection drawers, and an auditable `Evolution Timeline` for one-click revert or lock.

## Addendum (ADR-0013)

ADR-0013 refines the **slow cadence** `Dream` mechanism to deterministic control-plane consolidation under ADR-0001. It adds no new authority and relaxes no guardrail listed above: Dream still performs only atomic, reversible single-document edits, never touches locked or user-protective rules, never treats runtime Context Budget exclusion as obsolescence, and remains fully reversible from the Evolution Timeline.
