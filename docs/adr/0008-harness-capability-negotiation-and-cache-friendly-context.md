# Harness capability negotiation and cache-friendly Context Compiler

External coding CLIs (`claude`, `codex`, `opencode`, `pi`) differ sharply in streaming formats, session resume, mid-turn steering, token reporting, sandbox flags, and MCP support. Kuro therefore integrates every Harness behind a capability-negotiated `HarnessAdapter` interface (`streaming`, `sessionResume`, `liveInterjection`, `gracefulCancel`, `structuredEvents`, `tokenUsage`, `permissionControl`, `mcpTools`) rather than assuming uniform ACP support. UI actions degrade cleanly to declared capabilities (e.g., live interjection degrades to queued next-turn input, stop-and-resume, or cancel-and-redispatch).

To preserve multi-turn reliability and keep real-world Token bills low:

1. **Daemon-owned canonical history with native resume fast-path**: Kuro's local runtime store is the authoritative transcript of every Mission. Same-Harness follow-up turns prefer native `--resume <sessionId>` to maximize provider Prompt Caching; on Harness switch or broken native sessions, Kuro automatically falls back to compiling a `Handoff Packet` from its own store.
2. **Cache-friendly prefix ordering in the Context Compiler**: Every compiled prompt places static layers first (`Agent` role, Global `Habit`s, Project `Habit`s) and volatile layers last (current `Task` objective, Mission `Pin`s, recent workspace state) so provider Prompt Caches stay hot across turns.
3. **Immutable `Context Snapshot` per run**: Every `Worker Run` and `Leader Session` turn persists a `Context Snapshot` (`homeCommit`, included/excluded rule IDs, token estimate, content hash) to enable transparent user inspection and causal `Evolution` attribution.

## Considered Options

- **Require uniform ACP protocol across all Harnesses**: Simplifies adapter code, but breaks or blocks CLIs whose strongest non-interactive path is native JSON streaming (`claude -p`, `codex exec --json`).
- **Rely solely on each CLI's native session storage**: Loses history when switching Harnesses or when vendor session formats change.
- **Rebuild full system prompts dynamically with volatile state at the top**: Easy to assemble, but invalidates provider Prompt Caches on every turn and multiplies Token costs by 5–10x.
- **Capability negotiation + Daemon-canonical history + prefix-stable Context Compiler (chosen)**: Maximizes real CLI compatibility, keeps Token costs predictable, and guarantees reproducible context provenance.

## Consequences

- Each Harness adapter owns its own output parser and capability declaration while exposing one uniform lifecycle and event stream to the Daemon.
- The `Context Compiler` is promoted to a first-class subsystem whose output (`Context Snapshot`) is inspectable in the UI and directly feeds post-mission evolution attribution.
