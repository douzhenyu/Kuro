# Dual storage separation between Home Repo and local runtime store

Kuro strictly separates human-readable, version-controlled knowledge assets from high-frequency operational runtime state across two dedicated local roots—while keeping target business repositories completely untouched (extending ADR-0003):

- **`~/kuro-home/` (`Home Repo`, Git-tracked)**: Stores portable, human-editable Markdown and YAML assets—global and project `Habit`s, custom `Skill`s, reusable `Agent` definitions (`agents/`), reusable `Squad` compositions (`squads/`), and per-project bindings and notes (`projects/<id>/`). Answers: *"Who is my team, what are my rules, and what have we learned?"*
- **`~/.kuro/` (Local Runtime Store, SQLite + filesystem)**: Stores high-frequency operational state—`state.db` (`Mission`s, `Task`s, `Worker Run`s, `ChangeSet`s, `Context Snapshot`s, `Friction` events), structured event logs, managed Git worktrees (`worktrees/`), session MCP configs, and local caches. Answers: *"What is running right now, what happened, and what is the evidence?"*

## Considered Options

- **Store operational state and worktrees inside `~/kuro-home`**: Keeps everything in one directory, but pollutes personal Git history with noisy transient churn and breaks under concurrent Mission writes.
- **Store Habits and Agents inside SQLite only**: Fast to query, but sacrifices human readability, easy manual editing, Git diff auditability, and simple sharing/backup.
- **Strict Git Brain (`~/kuro-home`) vs. SQLite runtime store (`~/.kuro`) split (chosen)**: Keeps `~/kuro-home` clean enough to sync to a private Git remote while giving the Daemon ACID concurrency and fast telemetry queries.

## Consequences

- Target business repositories never receive Kuro config files, Squad definitions, or personal memory files.
- `Context Snapshot`s in `~/.kuro/state.db` reference `~/kuro-home` by Git commit SHA, linking operational execution evidence to exact knowledge versions without duplicating Git history.
- Crash recovery (`markInflightAsInterrupted`) and friction queries operate cleanly against local SQLite (using Node's built-in `node:sqlite`) without touching Git.
