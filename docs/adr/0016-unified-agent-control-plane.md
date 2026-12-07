# ADR-0016: Unified Agent Control Plane Architecture (Deferring Self-Evolution & Home Repo)

- **Status**: Accepted
- **Date**: 2026-12-06
- **Spec**: [control-plane.md](../architecture/control-plane.md)

## Context

Under [ADR-0015](./0015-brain-v2-unified-control-plane.md), Kuro consolidated its early Brain v1 codebase into Brain v2.1. However, two heavy product subsystems — **Self-Evolution** (`Evolution`, `HistoryScan`, regression rollback) and a separate Git-managed **Home Repo** (`~/kuro-home`, `kuro-home.yaml`, document revision locking, starter seeding, symlink boundary guards) — plus a mandatory pre-chat **Intake → Launch Proposal** ceremony still account for a large share of runtime complexity and user friction.

Meanwhile, the daily-driver bar for a local multi-harness Agent workspace (exemplified by **T3 Code** and **Orca**) is defined by zero-friction workspace execution and tight code visibility:

1. Open a local Git project, choose current checkout or isolated worktree, select Harness + model + permission mode, and immediately start a **Thread**.
2. Stream structured **Timeline Items** (assistant output, collapsible tool calls, inline permission approvals, subtask cards, turn checkpoints) with mid-turn **Interrupt** and queued follow-ups.
3. Inspect live **Git Diff**, roll back to any **Turn Checkpoint**, merge/keep/PR a worktree, and use an integrated **PTY Terminal** bound to the thread's checkout.
4. Delegate subtasks optionally from inside a thread through one unified **Control Surface** (MCP for Claude/ACP + `kuro-ctl` for Codex/OpenCode/Pi).

Trying to maintain Self-Evolution and a dual-Git Home Repo before this core control-plane experience is rock-solid slows iteration and inflates coupling.

## Decision

Kuro narrows its architecture strictly to a **Unified Agent Control Plane** (specified in [control-plane.md](../architecture/control-plane.md)):

1. **Remove Self-Evolution, History Onboarding, and Home Repo**:
   - Delete `Evolution` (post-mission reflection, auto-revert, evolution ledger), `HistoryScan` (local transcript onboarding), and the standalone Git `Home Repo` (`~/kuro-home`, Markdown frontmatter CRUD, starter files, Squad Blueprints, Rules/Notes stores).
   - Store all local projects, threads, turns, timeline items, permissions, and preferences in a single authoritative SQLite database (`state.db`). Optional project instructions continue to come directly from standard repository files (e.g., `AGENTS.md`).
2. **Thread as First-Class Unit (Drop Mandatory Intake Gate)**:
   - Replace `IntakeSession` + `LaunchProposal` + `Mission` with a single first-class **`Thread`** bound to a `Project` and either its primary checkout (`local`) or an isolated `worktree`.
   - Multi-agent work is opt-in inside a Thread via `delegate` (`Subtask`), never a mandatory upfront ceremony.
3. **Five-Module Daemon Architecture with Strict Downward DAG**:
   - Reorganize `apps/daemon/src/` into five cohesive domain modules:
     - `kernel/` — SQLite + process lock, append-only Event Log + Pub/Sub, hermetic Git plumbing, process group & supervision, security & scoped session auth.
     - `harness/` — unified `HarnessAdapter` contract, local CLI discovery, JSONL-to-Timeline normalizer, per-provider modules (`claude`, `codex`, `opencode`, `pi`, `fake`).
     - `workspace/` — `Project` store, `Worktree` lifecycle, `Turn Checkpoint` snapshots & revert, live `Git Diff`, and worktree-bound `PTY Terminal` sessions.
     - `runtime/` — `Thread` & `Timeline` persistence, `TurnRunner` (turn state machine, interrupt, queue, native resume + cross-harness handoff), `PermissionGate`, `Delegator`, and lightweight `ContextBuilder`.
     - `transport/` — thin HTTP REST routes split by domain, one unified **WebSocket** (`/ws`) realtime channel, MCP Server, and `kuro-ctl` CLI.
   - Enforce a strict one-way dependency DAG: `transport → runtime → (workspace | harness) → kernel → @kuro/core`, with `0` circular dependencies across all packages and one shared `DomainError` base class in `@kuro/core`.
4. **Realtime Transport: HTTP REST + One Unified WebSocket (`/ws`)**:
   - Standard stateless commands and queries (projects, threads, diffs, approvals, MCP, `kuro-ctl`) use HTTP REST.
   - All live updates (event-sourced `TimelineItem` deltas, thread state transitions, permission prompts, workspace diff invalidations) **and** bidirectional `PTY Terminal` streams multiplex over one authenticated WebSocket (`/ws`) with monotonic `seq` cursor replay (`afterSeq`) on reconnect.
5. **Thin Electron Desktop Shell (Replacing Tauri)**:
   - Replace the Rust/Tauri shell (`apps/desktop/src-tauri`) with a thin **Electron** shell (`apps/desktop/electron/{main,preload,supervisor}.ts`) using a 100% TypeScript stack.
   - Electron's Main process stays strictly a thin shell: window management, native OS bridges (directory picker, open-in-editor, menus), and supervised Daemon child-process lifecycle (`ELECTRON_RUN_AS_NODE=1` / `utilityProcess` with `--ready-file` handshake and clean shutdown), eliminating host Node.js binary lookup and WebKit/WKWebView cross-platform quirks while keeping `apps/daemon` independently runnable headless.

## Amendments & Supersessions to Existing ADRs

Per [domain.md](../agents/domain.md), this ADR explicitly records its relationship to all prior ADRs:

- **Supersedes [ADR-0002](./0002-thin-tauri-shell-with-typescript-daemon.md)**: Replaces the Tauri Rust shell with a thin **Electron** TypeScript shell while preserving the strict separation between the thin desktop shell and the independent Headless TypeScript Daemon.
- **Supersedes [ADR-0003](./0003-isolated-home-repo-with-readonly-external-skills.md)**: Removes the standalone Git Home Repo and external skills directory scanning.
- **Supersedes [ADR-0005](./0005-optimistic-autonomous-rsi-with-budget-and-rollback.md)**: Defers and removes autonomous Self-Evolution and regression rollback until the core control plane matures.
- **Supersedes [ADR-0009](./0009-git-brain-vs-local-runtime-store-separation.md)**: Collapses dual storage (Git Home Repo + SQLite) into a single authoritative SQLite runtime store (`state.db`); Git is used exclusively on user project repositories and their worktrees.
- **Supersedes [ADR-0013](./0013-idle-dream-and-opt-in-history-onboarding.md)**: Removes both `Dream` and `Local History Scan` onboarding.
- **Amends [ADR-0006](./0006-reusable-agents-squads-and-solo-unification.md), [ADR-0011](./0011-human-gated-squad-delivery.md), and [ADR-0015](./0015-brain-v2-unified-control-plane.md)**: Retains the Hub-and-Spoke execution model, short non-blocking control calls, dual MCP/`kuro-ctl` Control Surface, and human-gated worktree delivery (`merge` / `keep_branch` / `pr_handoff`); replaces `Intake` / `LaunchProposal` / `Squad` / `Mission` with workspace-first `Thread` + optional in-thread `Subtask` delegation.
- **Amends [ADR-0014](./0014-supervised-tauri-shell-real-cli-smoke-and-benchmark.md)**: Preserves the supervised Daemon handshake (`--ready-file`, `--parent-pid`, `--exit-on-stdin-eof`), process-group teardown, and real CLI smoke verification, moving host supervision from the retired Tauri Rust crate into Electron's Main process (`electron/supervisor.ts`).
- **Preserves**:
  - [ADR-0001](./0001-pure-control-plane-over-external-harnesses.md) (Pure Control Plane over external Harnesses)
  - [ADR-0004](./0004-pnpm-monorepo-workspace-layout.md) (pnpm monorepo layout)
  - [ADR-0007](./0007-authoritative-daemon-over-llm-decisions.md) (Daemon owns all state, Git, worktrees, and security boundaries)
  - [ADR-0008](./0008-harness-capability-negotiation-and-cache-friendly-context.md) (Harness capability negotiation, native resume, and cross-harness handoff)
  - [ADR-0010](./0010-adopt-mature-oss-plumbing-build-core-differentiators.md) (Adopt mature OSS plumbing)
  - [ADR-0012](./0012-explicit-permission-gating-and-live-interjection.md) (Daemon-owned Permission Gate and mid-turn interjection/interrupt)

## Considered Options

- **Keep Home Repo + Evolution while refactoring module boundaries**: Retains historical investment, but preserves ~40% non-core code surface and blocks shipping core workbench ergonomics (Diff inspector, Checkpoints, PTY terminal, zero-friction Threads).
- **HTTP + Global SSE (with separate WS later for PTY)**: Slightly simpler initially for text-only streaming, but forces maintaining two live transport protocols as soon as integrated PTY terminals land.
- **HTTP REST + Unified WebSocket over a 5-module Control Plane (chosen)**: Eliminates non-core subsystems cleanly, makes daily coding ergonomics first-class, and unifies event replay and PTY streaming on a single WebSocket channel.

## Consequences

- Existing `Home Repo`, `Evolution`, `HistoryScan`, and `Intake` modules and tests will be removed in Phase 1 (recoverable from Git history at commit `37e7eb9` if revisited in a future milestone).
- `apps/daemon` adds a lightweight WebSocket server (e.g. `ws`) and PTY bridge (e.g. `node-pty`) in Phase 1/2 under [ADR-0010](./0010-adopt-mature-oss-plumbing-build-core-differentiators.md).
- `apps/desktop` retires `src-tauri/` (Rust) and adopts Electron (`electron/` + Vite React renderer) for a unified TypeScript stack, predictable Chromium rendering (`xterm.js`, CSS, DevTools), and built-in Node runtime execution for the bundled Daemon without external `node` PATH lookup.
