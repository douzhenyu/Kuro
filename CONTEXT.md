# Kuro

A local-first unified Agent control plane and desktop workbench where a developer runs external coding Harnesses (Claude Code, Codex, OpenCode, Pi) over local Git projects and isolated worktrees with live streaming timelines, explicit permission gating, real-time Git diffs, turn checkpoints, and integrated PTY terminals.

See [ADR-0016](docs/adr/0016-unified-agent-control-plane.md) and [control-plane.md](docs/architecture/control-plane.md) for the current architecture.

## Language

### Workspace & Runtime

**Harness**:
An external coding CLI runtime (such as Claude Code, Codex, OpenCode, or Pi) treated as a replaceable execution backend behind a uniform adapter and capability matrix.
_Avoid_: Model, backend, CLI wrapper

**Project**:
A local Git repository registered in Kuro's runtime store (`state.db`), together with optional worktree settings such as `setupHook`, `sharedDirectories`, and default Harness.
_Avoid_: Workspace tab, repo folder

**Worktree**:
A Daemon-managed isolated Git worktree and branch provisioned for a Thread (or a concurrent writable Subtask), keeping the primary checkout clean until explicit human delivery.
_Avoid_: Temp clone, shadow folder

**Thread**:
The first-class conversational engineering session inside a Project, bound to either the local checkout or an isolated Worktree, carrying its Harness/model/permission settings, ordered Turns, and persistent Timeline.
_Avoid_: Mission, intake session, chat room

**Turn**:
One execution cycle inside a Thread triggered by a user message or Subtask wake-up, bounded by optional pre/post Git Checkpoints and token usage accounting.
_Avoid_: Worker run, job

**Timeline Item**:
A single ordered, persisted unit rendered in a Thread's timeline (`user_message`, `assistant_text`, `tool_call`, `permission`, `subtask`, `checkpoint`, `system_note`), synchronized to the Desktop over the unified WebSocket event log.
_Avoid_: Chat bubble, raw log line

**Checkpoint**:
A Git-backed workspace snapshot recorded around a writable Turn so the developer can inspect the exact diff of that Turn or restore the checkout cleanly to an earlier step.
_Avoid_: Undo stack, manual stash

**Terminal Session**:
An interactive PTY shell spawned by the Daemon and bound to a Thread's working directory (or Worktree), multiplexed over the same WebSocket channel as domain events.
_Avoid_: Detached shell, command runner

### Control & Safety

**Permission Gate**:
The Daemon-owned authorization boundary that auto-approves routine in-worktree actions and pauses a running Turn for an explicit inline human allow/deny when an action escapes the worktree, runs dangerous commands, or mutates host state.
_Avoid_: CLI permission prompt, auto-approved sandbox bypass

**Subtask**:
An optional delegated unit of work spawned from inside a Thread via `delegate`, executed by a chosen Harness in either the shared Thread checkout or a temporary sub-worktree merged back serially by the Daemon.
_Avoid_: Squad mission, background agent loop

**Control Surface**:
The Daemon-owned local authenticated API exposing short, non-blocking agent control tools (`read_context`, `search_threads`, `delegate`, `ask_human`) through both MCP (for Claude/ACP) and the `kuro-ctl` CLI (for Codex, OpenCode, Pi).
_Avoid_: Commander protocol, plugin API

**Handoff**:
The Daemon-compiled continuity bundle injected automatically when resuming a Thread after switching Harnesses or when native session resume is unavailable.
_Avoid_: Prompt dump, manual recap

**Delivery Boundary**:
The explicit human confirmation step at which a Worktree Thread's changes are merged into a clean primary branch (`merge`), preserved on its branch (`keep_branch`), or handed off for a pull request (`pr_handoff`).
_Avoid_: Auto-merge, blind completion
