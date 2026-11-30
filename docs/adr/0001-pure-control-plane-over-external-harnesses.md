# Pure control plane over external harnesses

Kuro will operate strictly as a control plane orchestrating external CLI coding harnesses (such as Claude Code, Codex, OpenCode, and Pi) rather than embedding its own LLM execution loop. Building and maintaining another first-party tool-calling loop duplicates work already done by specialized harnesses and fails to reuse the user's existing CLI subscriptions; keeping execution external lets Kuro focus on cross-harness context sovereignty, Home Repo compilation, and recursive self-improvement.

## Considered Options

- **Control plane + built-in Pi-style execution loop**: Offers full low-level control over every token and tool call, but duplicates existing installed harnesses (`pi` is already available locally) and splits engineering focus away from Kuro's differentiators.
- **Pure control plane (chosen)**: Delegates turn execution to external harnesses behind a unified adapter boundary while Kuro owns threads, pins, Home Repo compilation, and evolution traces.

## Consequences

- Every supported harness must be integrated through an explicit adapter contract (preferring ACP where available).
- Context injection and handoff must compile Kuro-owned state into formats each external harness understands rather than mutating internal loop prompts directly.
