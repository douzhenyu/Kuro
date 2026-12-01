# Explicit permission gating and live Worker Run interjection

Routine background work must be fluid, while dangerous work must stay gated and the user must be able to steer a running Worker without waiting for it to end. The Daemon therefore owns both boundaries, independently of dispatch-plan approval:

- **Native non-interactive sandboxes**: every writable Worker Run executes inside its disposable Git worktree with the Harness's own sandbox (`codex exec --sandbox workspace-write`, Claude `acceptEdits` with a routine shell allowlist, OpenCode `build` with an allow/deny Bash map). Test, lint, typecheck, and build entry points run without a terminal `y/n` prompt; the allowlist is shared with the Daemon classifier so native sandbox policy and control-plane policy cannot drift. `--dangerously-skip-permissions` and any equivalent bypass stay forbidden, and `SAFE_HARNESS_ARG_SPECS` remains the only way an Agent can contribute CLI flags.
- **Daemon-owned Permission Gate**: an adapter asks the gate before a non-routine action. Routine actions are approved silently. Anything else is persisted as a pending `PermissionRequest`, emitted over SSE as `permission.requested`, and left pending until the user answers `allow` or `deny` over HTTP. The decision is durable, independent of `plan_submit`, settles as `expired` when the run is cancelled or the Daemon restarts, and a denial fails the attempt with structured Friction. A real CLI whose native sandbox refuses an action fails honestly instead of hanging; an adapter that can expose a pre-execution tool seam (the `FakeHarnessAdapter` test seam and future ACP adapters) uses the same gate.
- **Capability-degraded live interjection**: `worker_message` over the Commander MCP surface and `POST /api/missions/:id/worker-runs/:runId/message` record every user message as a `HumanIntervention` plus a `Friction` signal. Delivery follows the target `HarnessCapabilities`: direct mid-turn steering when `liveInterjection`; next-turn queueing when only `sessionResume` is declared; stop-and-resume when only `gracefulCancel` is declared; otherwise cancel-and-redispatch. A follow-up attempt rebuilds its objective from the Task plus every recorded intervention, so a queued message is never lost.
- **Leader synchronization**: each intervention writes a durable synchronization notice into the Mission Brief and canonical transcript, emits `leader.synchronized`, and — when a live Leader Session declares `liveInterjection` — pushes the notice into that Leader turn so it can reassess sibling Tasks immediately. Otherwise the notice is replayed by the next Context Compiler turn or Handoff Packet.

## Considered Options

- **Auto-approve every CLI action**: avoids hangs, but lets a background Harness run unbounded destructive commands.
- **Rely only on native CLI prompts**: keeps the adapter simple, but a background run hangs on stdin or silently dies, and the user has no durable authorization record.
- **Daemon-owned gate plus capability-degraded interjection (chosen)**: routine work stays fast, dangerous work pauses with an auditable decision, every user interjection becomes Evolution evidence, and the Leader stays synchronized without assuming uniform mid-turn steering across Harnesses.

## Consequences

- A pending permission request is live state: it is persisted, visible over SSE/HTTP, and expires rather than blocking a future boot.
- Interjection strategy names what actually happened; a direct-steering message that cannot reach a live pipe degrades to the queued strategy instead of pretending it was delivered.
- NATIVE sandbox policy and the Daemon classifier share one routine-command allowlist, so adding a safe command automatically updates both.
