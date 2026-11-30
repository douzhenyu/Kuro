# Reusable Agents, project Squads, and unified Solo execution

Kuro organizes work around user-configurable `Agent` personas composed into reusable `Squad`s (one `Leader` plus zero or more specialist members). When registering a `Project`, the developer chooses either a `Squad` (enabling Leader-orchestrated delegation across heterogeneous Harnesses) or a single `Solo` Agent (for lightweight tasks without multi-agent overhead), and can switch between them at any time.

Two structural invariants keep this model clean under concurrency:

1. **Logical Leader, isolated Sessions**: A Squad's `Leader` is a persistent logical identity, but every concurrent `Mission` inside a `Project` runs in its own isolated `Leader Session` so parallel objectives never cross-contaminate LLM context.
2. **Solo as a zero-member Squad**: `Solo` mode is not a separate code path; it executes through the exact same `Mission`, `Context Compiler`, and `Evolution` pipeline as a `Squad` with zero subordinate members and without dispatch tools mounted.

## Considered Options

- **Flat multi-tab workspace (T3 Code / Orca style)**: User manually switches Harnesses across parallel threads. Simple control plane, but makes the human the coordination bottleneck at 3+ concurrent tasks.
- **Singleton physical Lead process per Project**: One long-lived LLM conversation coordinates all concurrent Missions in a Project. Causes context bleed, head-of-line blocking, and fragile recovery.
- **Separate architectures for Solo and Squad modes**: Doubles state-machine, UI, and evolution maintenance cost and complicates upgrading a Solo project into a Squad.
- **Reusable Agents & Squads with per-Mission Leader Sessions and unified Solo mode (chosen)**: Delivers Multica-style customizable teams tailored for a local-first solo developer without paying multi-agent Token overhead on simple projects.

## Consequences

- Individual `Agent` personas (role instructions, Harness binding, Skills, permissions) live in the global `Home Repo` so an Agent's learned role expertise carries across every Squad and Project that uses it.
- Cross-Mission coordination within the same Project (such as detecting overlapping file edits across parallel Missions) is handled by the Daemon rather than a shared LLM session.
- Full-code multi-model racing ("debate/race" writing the same code twice across Harnesses) is explicitly excluded from the default workflow to protect user Token budgets.
