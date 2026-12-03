# Pure control plane over external harnesses

Kuro will operate strictly as a control plane orchestrating external CLI coding harnesses (such as Claude Code, Codex, OpenCode, and Pi) rather than embedding its own LLM execution loop. Building and maintaining another first-party tool-calling loop duplicates work already done by specialized harnesses and fails to reuse the user's existing CLI subscriptions; keeping execution external lets Kuro focus on cross-harness context sovereignty, Home Repo compilation, and recursive self-improvement.

## Considered Options

- **Control plane + built-in Pi-style execution loop**: Offers full low-level control over every token and tool call, but duplicates existing installed harnesses (`pi` is already available locally) and splits engineering focus away from Kuro's differentiators.
- **Pure control plane (chosen)**: Delegates turn execution to external harnesses behind a unified adapter boundary while Kuro owns threads, pins, Home Repo compilation, and evolution traces.

## Consequences

- Every supported harness must be integrated through an explicit adapter contract (preferring ACP where available).
- Context injection and handoff must compile Kuro-owned state into formats each external harness understands rather than mutating internal loop prompts directly.

## Addendum: Control Plane vs. Harness Boundary

> Kuro is a unified, self-improving control plane for coding agents — not an agent harness.
>
> Kuro delegates intelligence and execution to external harnesses while owning external context governance, cross-harness orchestration, persistent state, shared memory, and policy/knowledge evolution.
>
> Kuro must not reimplement native agent loops, model invocation, tool execution, or internal context management when these capabilities are already provided by external harnesses.

### Responsibility Split

| Capability | Kuro Control Plane | External Harness |
| :--- | :---: | :---: |
| User intent, `Mission` lifecycle & acceptance | ✓ | |
| `Harness` selection, startup & session lifecycle | ✓ | cooperates |
| Cross-`Harness` delegation & worktree isolation | ✓ | |
| Global & project external context governance (`Home Repo`) | ✓ | |
| External context supply, progressive catalog & `Fresh Handoff` | ✓ | consumes |
| Cross-`Harness` / cross-`Mission` memory & execution evidence | ✓ | produces evidence |
| Silent autonomous knowledge & role evolution | ✓ | provides reasoning |
| Model API invocation & native agent loop | | ✓ |
| Native tool execution, file reading & code editing | | ✓ |
| Native subagents, internal reasoning & native compaction | | ✓ |
| Model-layer token window & KV-cache management | | ✓ |

### External Context vs. Internal Context

- **External Context (Kuro owns)**: Global and project rules, project notes, `Skill`s, `Agent` roles, shared `Mission Brief` and constraints, historical `Mission` memory, and versioned `Home Repo` provenance.
- **Internal Context (Harness owns)**: Native system prompts, full provider message history, raw tool-call outputs, internal reasoning state, and native compaction.

Kuro governs external context **supply** and cross-session continuity; it never intercepts every model call, rewrites native message histories, or replaces native compaction.

### Four Architectural Boundaries

1. **Composition over Reimplementation**: Reuse native `Harness` capabilities (file I/O, tool loops, native subagents, native compaction) instead of rebuilding them.
2. **Integration over Interception**: Integrate through formal contracts (`HarnessAdapter`, MCP, ACP, SDK, native CLI flags) rather than intrusive request proxying.
3. **Control over Execution**: Kuro owns `Mission` state, `Worktree`s, `Permission Gate`, verification gates, and delivery; external `Harness`es own intelligent execution loops.
4. **Ownership over Intelligence**: Users own durable, vendor-neutral engineering knowledge in `Home Repo` and execution history in local SQLite, independent of any model or `Harness`.

### Design Litmus Test

Before adding any new capability to Kuro, ask:

> **Does this strengthen unified governance across external `Harness`es, or is it rebuilding a `Harness`?**

If it is the latter, defer to the native `Harness` instead. As Claude Code, Codex, OpenCode, and Pi grow stronger, Kuro should gain capability automatically without competing with their execution loops.
