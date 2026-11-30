# Authoritative Daemon over LLM decisions with commit-bounded ChangeSets

While external Harnesses (`Leader` and subordinate `Agent`s) hold **reasoning authority** (understanding intent, proposing brief dispatch plans for complex work, choosing members, and reviewing diffs), the local TypeScript `Daemon` holds sole **control authority** over state transitions, Git operations, permissions, and crash recovery.

Specifically:

- **Structured Commander MCP**: The `Leader` never orchestrates workers via raw shell commands; it emits structured intents (`squad_list`, `worker_dispatch`, `worker_status`, `worker_cancel`, `artifact_inspect`, `mission_integrate`) that the Daemon validates against the active `Mission` state machine and permission policies.
- **Task vs. Worker Run separation**: A `Task` captures a logical objective and write scope, whereas each attempt (retry, review rework, or Harness reroute) creates a distinct `Worker Run` so cost, failure evidence, and routing metrics remain exact.
- **Worktrees + Setup Hooks + ChangeSets**: Every multi-agent writable `Worker Run` executes in an isolated Git worktree prepared by an optional per-Project setup hook (e.g., symlinking `.env*` or running offline dependency install so tests actually run). On completion, the Daemon captures a commit-bounded `ChangeSet` and integrates all `ChangeSet`s into a Mission integration branch for final human acceptance—never touching a dirty primary checkout.
- **Explicit permission gating**: Routine edits and safe tests inside an isolated worktree run smoothly via native CLI sandbox modes without hanging on interactive `y/n` prompts; dangerous or out-of-scope operations (escaping the worktree, destructive commands, `git push`) pause for explicit user authorization independently of task-plan approval.

## Considered Options

- **Let the Leader orchestrate via bash scripts and raw worktree directories**: Fast to prototype, but fragile under crashes, prone to dirty-directory merge failures, and impossible to test deterministically.
- **Auto-bypass all CLI permissions (`--dangerously-skip-permissions`)**: Avoids background hangs, but exposes the user's machine to unbounded destructive actions.
- **Authoritative modular-monolith Daemon with commit-bounded ChangeSets (chosen)**: Guarantees crash-recoverable Mission state, deterministic control-plane tests via a `FakeHarnessAdapter`, and clean final delivery even when the user's main working tree is dirty.

## Consequences

- Control-plane logic lives inside a single local modular-monolith Daemon (`apps/daemon`) with no external message broker or microservice overhead.
- Any direct user live interjection into a running worker is recorded by the Daemon as a `HumanIntervention` event and surfaced to the `Leader Session` so team state stays synchronized.
- Final delivery offers pragmatic handoff actions: open the integration worktree in the user's editor/terminal, merge into a clean branch, or keep as a branch/PR when the main branch is dirty.
