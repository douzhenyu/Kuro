<div align="center">

# Kuro

**A local-first unified Agent control plane and Electron workbench.**

Run **Claude Code**, **Codex**, **OpenCode**, and **Pi** across local Git projects and isolated worktrees — with event-sourced streaming timelines, inline permission approvals, live Git diffs, turn checkpoints, and an integrated `xterm.js` terminal.

[![Node](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](https://www.electronjs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](./LICENSE)

</div>

---

## Core Capabilities

- **Workspace-First Threads**: Register any local Git repository, start a `Thread` on the current checkout or an isolated Daemon-managed `Worktree`, pick your Harness / model / permission mode (`workspace-write` or `read-only`), and chat immediately.
- **Event-Sourced Timeline & Unified WebSocket**: Every turn streams structured `TimelineItem`s (assistant text, collapsible tool calls, inline permission approval cards, delegated subtask cards, turn checkpoints) backed by an append-only SQLite event log (`~/.kuro/state.db`) and a single `/ws` WebSocket with monotonic `seq` cursor replay (`afterSeq`).
- **Cross-Harness Continuity**: Native `--resume` when supported (Claude Code) and automatic Daemon-compiled `Handoff` context when switching Harnesses mid-thread or recovering a broken session.
- **Live Git Diff, Turn Checkpoints & Delivery**: Inspect real-time tracked/untracked file diffs, revert individual files, restore any Turn Checkpoint cleanly, and deliver a worktree branch via `merge`, `keep_branch`, or `pr_handoff` without clobbering a dirty primary checkout.
- **Integrated Terminal (`xterm.js`)**: Open an interactive terminal bound directly to the active Thread's working directory (`Cmd+J`), multiplexed over the same authenticated `/ws` connection.
- **Dual Agent Control Surface (MCP + `kuro-ctl`)**: Short, non-blocking agent tools (`read_context`, `search_threads`, `delegate`, `ask_human`) exposed over Streamable HTTP MCP (Claude Code) and the thin `kuro-ctl` CLI (Codex, OpenCode, Pi), governed by single-run scoped bearer tokens and a fail-closed Daemon `Permission Gate`.

---

## Architecture

See [docs/architecture/control-plane.md](docs/architecture/control-plane.md), [docs/adr/0016-unified-agent-control-plane.md](docs/adr/0016-unified-agent-control-plane.md), and [CONTEXT.md](CONTEXT.md).

```text
Kuro/
├── packages/core/             # Zero-I/O contracts, Zod schemas, DomainError, permission classifier, context builder
├── apps/daemon/               # Headless authoritative control plane (strict 5-module downward DAG)
│   └── src/
│       ├── kernel/            # SQLite + lock, append-only EventLog, hermetic git/*, paths, processGroup, auth
│       ├── harness/           # CliHarnessAdapter, discovery, JSONL normalizer, specs/{claude,codex,opencode,pi}
│       ├── workspace/         # ProjectStore, WorktreeManager, diffService, checkpointService, terminalService
│       ├── runtime/           # ThreadStore, TurnRunner, PermissionGate, Delegator, contextBuilder, runAgent
│       └── transport/         # Hono HTTP routes, unified /ws (+ terminal bridge), MCP server, kuro-ctl CLI
└── apps/desktop/              # Thin Electron shell + React 19 three-pane workbench
    ├── electron/              # main.ts, supervisor.ts, ipc.ts, preload.ts (contextIsolation + sandbox)
    └── src/
        ├── client/            # hostBridge, api, wsClient, deterministic store reducer, bootstrap
        └── features/          # sidebar, thread (timeline + composer), inspector (diff + checkpoints), terminal, settings
```

**Dependency invariants** (verified statically with 0 circular dependencies):
- `transport → runtime → (workspace | harness) → kernel → @kuro/core`
- `workspace/` and `harness/` never import from each other.
- `@kuro/core` has zero `node:*` imports.

---

## Development

**Prerequisites**: Node.js `>= 24` (built-in `node:sqlite` + native TypeScript execution), `pnpm >= 9`, Git, and at least one local CLI (`claude`, `codex`, `opencode`, or `pi`).

```bash
pnpm install

# Run the headless Daemon (http://127.0.0.1:4317 + ws://127.0.0.1:4317/ws)
pnpm dev:daemon

# Run the React workbench in browser dev mode (http://localhost:1420)
pnpm dev

# Or launch the Electron desktop shell (auto-supervises the local Daemon)
pnpm dev:electron
```

### Verification

```bash
pnpm typecheck   # Strict tsc across @kuro/core, @kuro/daemon, @kuro/desktop (renderer + electron)
pnpm build       # Production Vite bundle + Electron main/preload + self-contained staged Daemon bundle
pnpm test        # Full unit + integration test suites across all 3 packages (hermetic, no real CLI calls)
pnpm test:cli    # Opt-in real local CLI discovery & smoke checks
```

---

## License

[MIT](./LICENSE)
