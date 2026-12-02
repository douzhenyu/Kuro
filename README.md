<div align="center">

# Kuro

**Your personal AI engineering team that gets better with every task.**

A local-first, self-improving multi-agent engineering workspace (ADE) that orchestrates your installed **Claude Code**, **Codex**, **OpenCode**, and **Pi** CLIs in isolated Git worktrees—backed by a Git-versioned personal brain (`~/kuro-home`) and autonomous evolution.

[![CI](https://github.com/douzhenyu/Kuro/actions/workflows/ci.yml/badge.svg)](https://github.com/douzhenyu/Kuro/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](https://v2.tauri.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](./LICENSE)

</div>

---

## Why Kuro?

Most coding-agent tools leave solo developers with an awkward choice: either manually babysit five flat terminal tabs, or deploy a heavy team ticket board built for multi-user organizations—while your hard-won coding habits remain trapped inside vendor-specific folders.

| Dimension | Flat Multi-Tab ADEs (T3 Code / Orca) | Team Agent Platforms (Multica) | **Kuro** |
| :--- | :--- | :--- | :--- |
| **Target User** | Solo developer acting as manual foreman | Engineering teams with shared ticket boards | **Solo developer leading a personal AI squad** |
| **Interaction Paradigm** | Switch models and monitor parallel tabs manually | Assign Jira-like issues across shared server runtimes | **Talk to one Project Leader** (or bind a lightweight Solo Agent) |
| **Cross-Vendor Orchestration** | Per-thread switching or manual delegation | Server-queued issue assignment | **Local Commander MCP** dispatches Claude / Codex / OpenCode / Pi in isolated Git worktrees |
| **Personal Memory & Evolution** | Ephemeral chats or single-vendor memory silos | Shared team playbooks | **Git-versioned `~/kuro-home` + autonomous post-Mission evolution & idle `Dream` consolidation** |
| **Repo Footprint** | Local checkouts | Server DB + workspace config | **Zero business-repo pollution** (`~/kuro-home` Git brain vs. `~/.kuro/state.db` runtime store) |

---

## Key Capabilities

### 1. Reusable Agents, Project Squads & Unified Solo Mode
- **Agent Library**: Define reusable specialist `Agent` personas—role instructions, Harness binding (`claude`, `codex`, `opencode`, `pi`), model & allowlisted args, attached `Skill`s, and permission mode (`read-only` or `workspace-write`).
- **Squad Studio**: Compose any Agents into reusable `Squad` templates (1 `Leader` + 0..N specialist members). Individual Agent expertise travels with that Agent across every Squad and Project.
- **Zero-Overhead Solo Mode**: Bind a `Project` to either a `Squad` or a single `Solo` Agent (unified internally as a zero-member Squad without dispatch overhead) and switch between them at any time.

### 2. Authoritative Local Control Plane & Commit-Bounded Delivery
- **Reasoning vs. Control Separation**: External Harnesses make planning and review decisions; the local TypeScript Daemon owns the persisted `Mission` state machine (`node:sqlite` + kernel-enforced exclusive lock), isolated per-Mission `Leader Session`s, `Task` vs. `Worker Run` retry tracking, and crash recovery.
- **Git Worktrees + Setup Hooks + `ChangeSet`s**: Writable runs execute in Daemon-managed disposable worktrees initialized by an optional per-Project `setupHook` (e.g., symlinking `.env*` or offline dependency setup). Untouched setup artifacts are fingerprinted and stripped automatically so every delivery is a clean, commit-bounded `ChangeSet`.
- **Reviewer Loop & Safe Final Acceptance**: The Leader proposes concise dispatch plans for complex work, runs read-only `Reviewer` audits with bounded rework loops, integrates `ChangeSet`s into `kuro/<missionId>/integration` with conflict & cross-Mission file-overlap detection, and never clobbers a dirty primary checkout.

### 3. Defense-in-Depth Local Security & Live Interjection
- **Explicit Permission Gating**: Routine in-worktree edits and safe tests run smoothly via native CLI sandboxes without hanging on interactive `y/n` prompts; dangerous or out-of-scope operations pause and request explicit `allow` / `deny` authorization over authenticated loopback HTTP/SSE.
- **Hardened Loopback & Sandboxing**: Strict loopback `Host`/`Origin` DNS-rebinding defense, per-Daemon `0600` control tokens, per-turn constant-time bearer MCP tokens, and OS-level default-deny sandboxing (`sandbox-exec` Seatbelt on macOS, `bwrap` on Linux) for untrusted code verification.
- **Capability-Negotiated Live Interjection**: Send mid-run instructions to any active Worker Run with automatic degradation (`direct`, `queued`, `stop-and-resume`, or `cancel-and-redispatch`) and automatic `HumanIntervention` synchronization back to the `Leader Session`.

### 4. Personal Git Brain (`~/kuro-home`) & Cache-Friendly Context Compiler
- **Dual Storage Split**: Portable, human-readable Markdown/YAML knowledge (`~/kuro-home`) is strictly separated from high-frequency operational state (`~/.kuro/state.db`), while external `~/.agents/skills/` are discovered read-only with `Home Repo` override precedence.
- **Prompt Cache Preservation**: The `Context Compiler` enforces static-prefix-first ordering (Agent role → Global Habits → Project Habits → volatile Task/Pins) so provider Prompt Caches stay hot across turns. Same-Harness follow-ups use native `--resume`; Harness switches fall back to compiled `Handoff Packet`s from Kuro's canonical transcript.
- **Immutable `Context Snapshot`s**: Every run persists an append-only snapshot (`homeCommit`, included/excluded rules, token estimate, hash) protected by SQLite triggers for full auditability and causal evolution attribution.

### 5. Dual-Cadence Autonomous Evolution & `Dream` Consolidation
- **Fast Cadence (Post-Mission Reflection)**: After a Mission finishes, the model evaluates `Friction` events, `Context Snapshot` attribution, and natural outcomes—committing atomic incremental deltas (ACE-style; full-file rewrites forbidden) to `~/kuro-home` only when a durable lesson emerged.
- **Slow Cadence (`Dream` Consolidation)**: Idle-time asynchronous passes merge duplicates, resolve contradictions, and archive obsolete entries—strictly decoupled from single-run runtime Context Budget filtering so valuable low-frequency rules are never deleted prematurely.
- **Fail-Closed Non-Escalation & Instant Reversibility**: Code-enforced authority guards block any autonomous attempt to expand permissions, weaken oversight, or mutate `locked` rules. Every autonomous commit is inspectable in the `Evolution Timeline` with one-click `git revert` and automatic regression rollback.

---

## Architecture

```mermaid
flowchart TB
  subgraph UI["Desktop App (@kuro/desktop — React 19 + Thin Tauri v2 Shell)"]
    WB["Workbench & Worker Drawer"]
    SS["Agents & Squads Studio"]
    ET["Evolution Timeline"]
    HRV["Home Repo Explorer"]
  end

  subgraph Daemon["Local Control Plane (@kuro/daemon — Modular Monolith)"]
    API["Hono HTTP / SSE API + Zod + Loopback Guard"]
    MCP["Mission-Scoped Commander MCP (@modelcontextprotocol/sdk)"]
    SM["Authoritative Mission / Task / WorkerRun State Machine"]
    CC["Prefix-Stable Context Compiler & Snapshotter"]
    WT["Worktree Manager + Setup Hook + ChangeSet Integrator"]
    EV["Fast Reflection & Idle Dream Engine + Fail-Closed Guardrails"]
  end

  subgraph Harnesses["External Coding Harnesses (BYO Subscriptions)"]
    CL["Claude Code"]
    CX["Codex"]
    OC["OpenCode"]
    PI["Pi"]
  end

  subgraph Storage["Strict Dual Storage (Zero Business-Repo Pollution)"]
    HOME["~/kuro-home (Git Brain: Agents, Squads, Habits, Skills)"]
    DB["~/.kuro/state.db (node:sqlite: Missions, Events, Snapshots)"]
    EXT["~/.agents/skills (Read-Only External Skills)"]
  end

  UI <-->|HTTP / SSE + Bearer Control Token| API
  API --> SM
  MCP <--> SM
  SM --> CC
  SM --> WT
  SM --> EV
  SM <-->|Capability-Negotiated HarnessAdapter| Harnesses
  CL -.->|Commander MCP| MCP
  CC --> HOME
  CC --> EXT
  EV -->|Atomic Git Commits / git revert| HOME
  SM <--> DB
```

---

## Comparative Benchmark

Kuro includes a reproducible comparative benchmark harness (`pnpm benchmark`) that boots real Daemons against real temporary Git repositories and **executes the delivered commits** inside a 4-layer sandbox (minimal env, Node `--permission`, runtime network guard, and OS-level Seatbelt / `bwrap`) rather than relying on LLM self-judging.

Each axis isolates a single variable across a two-pass multi-step coding suite:

| Scenario | Configuration | Task Pass Rate | Rework Rate | Human Interventions | Tokens | Wall Clock | Evolution Commits |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Solo, frozen rules** | Solo · no Reviewer · frozen | 33.33% | 0% | 0 | 1,280 | 0.4s | 0 |
| **Squad, frozen rules** | Squad · no Reviewer · frozen | 33.33% | 0% | 0 | 5,120 | 1.5s | 0 |
| **Squad + Reviewer, frozen** | Squad · Reviewer · frozen | **100%** | 66.67% | 0 | 11,520 | 2.5s | 0 |
| **Squad + Reviewer + Evolution** | Squad · Reviewer · **Autonomous Evolution** | **100%** | **33.33% (-50%)** | 0 | **10,240 (-11%)** | **2.0s (-20%)** | 1 |

- **Without vs. with Reviewer**: Task pass rate jumps from **33.33% → 100%** by catching missing requirements before delivery.
- **Frozen rules vs. Autonomous Evolution**: Learning a single Habit after Pass 1 cuts Pass 2 rework from **2 attempts → 0**, maintaining **100% pass rate** while reducing both Token usage (**-1,280**) and wall-clock time (**-488ms**).

Run it locally:

```bash
pnpm benchmark            # Deterministic FakeHarnessAdapter mode (writes benchmark-results/)
pnpm benchmark -- --real  # Opt-in real local CLI mode (requires authenticated claude/codex)
```

---

## Quick Start

### Prerequisites
- **Node.js >= 24** (uses built-in `node:sqlite` and native TypeScript execution)
- **pnpm >= 9**
- **Git**
- At least one installed coding CLI on your `PATH`: `claude`, `codex`, `opencode`, or `pi`
- *(Optional, for native desktop shell)* **Rust toolchain** (`cargo` / `rustc`) for Tauri v2

### 1. Install dependencies

```bash
git clone https://github.com/douzhenyu/Kuro.git
cd Kuro
pnpm install
```

### 2. Run in development (Headless Daemon + Browser Workbench)

```bash
# Terminal 1 — start the local control-plane Daemon (http://127.0.0.1:4317)
pnpm dev:daemon

# Terminal 2 — start the React Workbench (http://localhost:1420)
pnpm dev
```

Or launch the supervised **Tauri v2 native desktop app** directly (automatically spawns and tears down the local Daemon):

```bash
pnpm tauri:dev
```

### 3. Verify everything locally

```bash
pnpm typecheck    # Strict TypeScript check across @kuro/core, @kuro/daemon, @kuro/desktop
pnpm test         # Deterministic unit & integration suite (FakeHarnessAdapter, 0 host CLI calls)
pnpm build        # Production build across all workspace packages
pnpm benchmark    # Reproducible comparative benchmark
pnpm test:cli     # Opt-in real-CLI discovery & end-to-end smoke test (uses local claude/codex)
```

---

## Repository Structure & Design Docs

```text
Kuro/
├── packages/core/          # Shared domain models, Zod contracts, Context Compiler, state machine
├── apps/daemon/            # Authoritative local control plane (HTTP/SSE, MCP, Worktrees, Evolution, Benchmark)
├── apps/desktop/           # Calm light-mode React Workbench + thin Tauri v2 native shell (src-tauri/)
├── docs/adr/               # 14 Architecture Decision Records (ADR-0001 through ADR-0014)
├── CONTEXT.md              # Canonical ubiquitous language glossary (zero implementation details)
└── .github/workflows/      # Deterministic workspace CI + macOS Tauri supervision CI
```

- **Ubiquitous Language**: [CONTEXT.md](./CONTEXT.md)
- **Architecture Decision Records**: [docs/adr/](./docs/adr/) (`ADR-0001` through `ADR-0014`)
- **Daemon Deep Dive & Security Model**: [apps/daemon/README.md](./apps/daemon/README.md)

---

## License

[MIT](./LICENSE) © 2026 Kuro Contributors
