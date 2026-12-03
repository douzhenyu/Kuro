# Kuro

A personal self-improving multi-agent engineering workspace where a developer configures reusable AI Agents, composes them into project Squads, delegates work through a Project Leader, and compounds personal engineering knowledge across external coding harnesses.

## Language

### Organization

**Harness**:
An external coding CLI runtime (such as Claude Code, Codex, OpenCode, or Pi) treated as a replaceable execution backend.
_Avoid_: Model, backend, CLI wrapper

**Agent**:
A user-configured specialist persona defined by a role, Harness binding, attached Skills, and permission boundary, reusable across projects and Squads.
_Avoid_: Bot, worker process, prompt preset

**Squad**:
A reusable team composition of one Leader and zero or more specialist Agents that can be bound to a Project; a solo Agent is a Squad with zero subordinate members.
_Avoid_: Team workspace, static pipeline

**Leader**:
The logical orchestrating Agent of a Squad responsible for understanding user intent, planning work, dispatching members, and reviewing integrated output.
_Avoid_: Singleton chat, project manager

**Project**:
A local code repository registered in Kuro and bound to either a Squad or a solo Agent, together with its own isolated engineering notes and setup rules.
_Avoid_: Workspace tab, repo folder

### Execution & Delivery

**Mission**:
A self-contained engineering objective inside a Project with its own isolated execution lifecycle, integration branch, and final human acceptance boundary.
_Avoid_: Ticket, chat room, thread

**Leader Session**:
The isolated reasoning session of a Leader scoped to a single Mission, keeping concurrent Missions in the same Project from contaminating each other's context.
_Avoid_: Shared leader thread, global session

**Task**:
A discrete unit of work inside a Mission specifying an objective, acceptance criteria, dependencies, and intended write scope.
_Avoid_: Run, job, subagent

**Worker Run**:
A single concrete execution attempt of a Task by a specific Agent on a specific Harness inside an isolated workspace, yielding structured events and optionally a ChangeSet.
_Avoid_: Task, agent instance

**ChangeSet**:
A verifiable, commit-bounded code delivery produced by a Worker Run and integrated into a Mission's reviewable diff before human acceptance.
_Avoid_: Dirty folder, raw diff

**Dispatch Plan**:
A Leader's concise proposal for complex multi-Agent work naming assigned Agents, write scopes, and estimated cost tiers, which the user must approve, reject, or edit before any Worker Run starts.
_Avoid_: Prompt outline, auto-approved todo list

**Permission Gate**:
The Daemon-owned authorization boundary that auto-approves routine in-worktree actions and pauses a Worker Run for an explicit user allow/deny when an action escapes the worktree or can mutate host state, independently of Dispatch Plan approval.
_Avoid_: CLI permission prompt, auto-approved sandbox bypass

**Human Intervention**:
An interruption of a running Worker Run recorded with its author's `source`: a `user` message injected live over HTTP (written as a user transcript turn and recorded as `Friction`) or a Leader-originated follow-up sent through Commander `worker_message` (recorded as Leader-originated, never as a human override, and never Friction). Both are degraded to the strongest strategy the Harness declares it supports and synchronized into the Mission's Leader Session so sibling Tasks can be reassessed.
_Avoid_: Prompt edit, silent steering

**Integration Branch**:
The isolated Mission branch (`kuro/<mission-id>/integration`) into which every current ChangeSet is merged for Reviewer audit and human acceptance.
_Avoid_: Main branch, shared staging folder

**Reviewer**:
A read-only Agent that audits the integrated delivery (or one ChangeSet) before acceptance, whose rejection starts a Daemon-bounded rework Worker Run for the affected Task.
_Avoid_: Writable editor, second implementer

**Acceptance Boundary**:
The Mission state in which the user opens the integration worktree, merges it into a clean primary branch, keeps it as a branch or PR handoff when the checkout is dirty, or requests another polish turn.
_Avoid_: Auto-merge, blind completion

**Mission Brief**:
A continuously maintained structured snapshot of a Mission's goal, settled decisions, and workspace state, owned independently of any Harness.
_Avoid_: Chat summary, memory dump

**Handoff Packet**:
The compiled continuity bundle injected when switching Harnesses or recovering a broken native session so work resumes without restating prior context.
_Avoid_: Prompt dump, transfer payload

### Personal Memory & Evolution

**Home Repo**:
A standalone personal Git repository serving as the single source of truth for human-readable Agents, Squads, Habits, Skills, project notes, and Evolution history.
_Avoid_: Config folder, runtime database

**Context Compiler**:
The mechanism that resolves scoped Habits, Agent role instructions, Skills, and Mission state under a runtime context budget into an auditable Context Snapshot.
_Avoid_: Prompt template, string builder

**Context Snapshot**:
An immutable record of the exact Home Repo version, included rules, excluded rules, and compiled context delivered to a specific Worker Run or Leader Session.
_Avoid_: Prompt log, trace blob

**Habit**:
An atomic, version-controlled personal or project guardrail stored in the Home Repo and compiled into context by scope; may be locked by the user against autonomous edits.
_Avoid_: Global prompt, rule snippet

**Skill**:
A reusable multi-step workflow specification stored in the Home Repo or discovered read-only from external skill directories.
_Avoid_: Playbook, macro

**Pin**:
A Mission-scoped hard constraint silently extracted from user corrections or manually locked so it survives compaction and cross-harness handoffs.
_Avoid_: Sticky note, reminder

**Friction**:
An observed execution signal indicating misalignment—such as a user correction, live interjection, review rejection, failed run, or manual revert—recorded as structured evidence for Evolution.
_Avoid_: Error log, bug report

**Evolution**:
An evidence-backed, atomic incremental improvement committed to the Home Repo (Habits, Agent checklists, Skills, or routing notes), reversible via one-click or automatic rollback.
_Avoid_: Approval ticket, full memory rewrite

**Dream**:
An asynchronous idle-time consolidation pass that audits accumulated Home Repo knowledge and persisted Context Snapshot outcomes to merge duplicates, resolve conflicts, and archive obsolete rules without deleting useful low-frequency knowledge.
_Avoid_: Cron cleanup, blind pruning

**Local History Scan**:
An explicitly opt-in, fully local read of user-selected external-harness transcripts that redacts sensitive content and previews candidate Habits before any of them are seeded into the Home Repo.
_Avoid_: Auto-import, transcript upload, startup scan

### Brain v2 Control Plane

**Main Agent**:
The preset platform intake agent defined at `agents/main.md` that clarifies intent and proposes a Solo or Squad launch.
_Avoid_: Router, chatbot, default prompt

**Launch Proposal**:
The editable workspace plus Solo/Squad startup card (mode, members, runtimes, skills, permissions) that the human approves before any workspace is created.
_Avoid_: Dispatch Plan, auto-start spec

**Squad Blueprint**:
A saved reusable Squad definition under `squads/` that intake recommends when a future Mission needs a similar team.
_Avoid_: Team template, saved config

**Rule**:
A concise global or project guardrail stored under `rules/` (or `projects/<dir>/rules/`) that is always inlined into the external context, bounded by a deterministic byte and line hard cap.
_Avoid_: Habit, prompt snippet, long-form policy

**Note**:
An on-demand project knowledge document under `projects/<dir>/notes/` that is surfaced only as a one-line catalog entry until a Harness fetches it.
_Avoid_: Project Note, inlined context, wiki page

**Control Surface**:
The Daemon-owned local authenticated HTTP API that exposes the short control-plane calls through both MCP and the `kuro-ctl` CLI.
_Avoid_: Commander protocol, RPC bus, plugin API

**Silent Evolution**:
The zero-queue background loop in which a strictly read-only Harness proposes structured patches and the Daemon validates them deterministically and commits them atomically.
_Avoid_: Dream, approval inbox, manual memory review
