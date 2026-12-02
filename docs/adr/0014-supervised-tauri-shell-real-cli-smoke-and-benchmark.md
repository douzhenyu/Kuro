# Supervised thin Tauri shell, real-CLI verification, and a comparative Benchmark harness

This ADR records the decisions behind shipping Kuro as a native desktop application (Issue #11). It refines ADR-0002 (thin Tauri shell + TypeScript Daemon) and ADR-0006 (Solo is a Squad with zero members); it does not introduce a second control plane.

## The shell supervises one child process through an explicit, opt-in contract

The Tauri crate (`apps/desktop/src-tauri`) owns a native window and exactly one child: the local TypeScript Daemon. Everything else — Missions, worktrees, permissions, Evolution — stays in TypeScript and is reached over the Daemon's local HTTP/SSE API. The shell never parses a log line and never guesses a port:

- **Ready handshake.** The shell spawns `node apps/daemon/src/main.ts` with `--exit-on-stdin-eof --parent-pid <shell pid> --ready-file <path>`. Once the HTTP listener is bound (and the control token is published), the Daemon writes a `0600` JSON handshake (pid, url, host, port, Home Repo path, runtime store path, and the **path** of the control-token file — never the token) via write-temp-then-rename. The handshake is retracted before the listener closes, so a shell can never read a stale address.
- **Two IPC commands, no more.** `daemon_connection` returns `{ url, controlToken, pid, homeRepoPath, stateDbPath }`; `daemon_status` reports liveness and the startup error. The webview holds the token in memory for the session (ADR-0012) and never persists it. `capabilities/default.json` grants only `core:default`; the bridge validates that the URL is loopback HTTP(S) before it is used as a base URL, so a non-loopback address can never receive human authority.
- **Browser/headless mode is unaffected.** `detectTauriShell()` keys off the runtime-injected `__TAURI_INTERNALS__`, so `pnpm dev` stays a plain browser talking to the Vite pass-through proxy, and the bridge is an inert no-op. `bootstrapKuroApi()` falls back to the default Daemon URL when the shell has no connection, so a failed Daemon start still renders a Workbench that can explain itself.
- **Teardown is defense in depth, and all of it runs the same graceful path.** On window close, Cmd+Q, or `ExitRequested`, the shell closes the stdin pipe, sends SIGTERM, waits up to 10s for exit, then escalates to SIGKILL. SIGTERM runs the Daemon's full `daemon.stop()`, which aborts and reaps every Harness process group. If the shell is killed outright it cannot run teardown at all, so the Daemon protects itself: the supervision probes are opt-in (`--exit-on-stdin-eof`, `--parent-pid`, `--ready-file`) and each one triggers the same graceful `daemon.stop()`. A standalone headless Daemon passes none of them, which is why `pnpm dev:daemon` and `node apps/daemon/src/main.ts` keep working with stdin closed or `/dev/null`.
- **Signal handlers are installed before the handshake is published.** The handshake is the shell's cue that the Daemon is fully managed; a signal arriving the instant it appears must already run graceful teardown instead of the OS default and orphan Harness children. A shutdown that races the publication retracts the file immediately afterwards.

## A `workspace-write` Solo Agent really delivers a ChangeSet

Ticket #2 made a Solo Mission "a single read-only turn", which meant a Solo Agent could reason but never deliver code — so "Solo vs. Squad" could not be compared on delivered work at all. The decision here is narrow and explicit:

- A Solo Agent whose permission boundary is `workspace-write` now runs in the same Daemon-provisioned, isolated Git worktree a delegated Worker Run uses. Its turn is `workspace-write`, it is gated by the same `PermissionGate` when the Daemon has one, and its delivery is captured as a real commit-bounded `ChangeSet` (branch kept, disposable checkout released). The Mission reaches `completed` only **after** the ChangeSet is persisted: the Harness's own `completed` event no longer completes the Mission early, so the terminal transition cannot race — or abort — the Git capture.
- A read-only Solo Agent behaves exactly as before (a disposable detached read-only checkout, no ChangeSet), which keeps every existing Solo test and the "Leader never writes the business repository" rule intact.
- A Mission's acceptance boundary stays Squad-only: a Solo ChangeSet is inspectable but there is no integration branch or acceptance merge to perform.

## The comparative Benchmark verifies delivered work, not prompts

`pnpm benchmark` (`apps/daemon/src/benchmark`) boots real Daemons against real temporary Git repositories and runs the same controlled task suite in every scenario:

- **Task suite.** Three sequential Tasks (a documented `sum` helper, a documented public surface, and a test) form one multi-step Mission. Two of the three Tasks genuinely require the Documented-Exports Habit, so a delivery without it is real, verifiable technical debt.
- **Scenario matrix.** Every axis differs in exactly one variable, with identical tasks and pass counts: `solo-frozen` vs `squad-frozen` (Solo vs. Squad), `squad-frozen` vs `squad-reviewed-frozen` (without vs. with Reviewer), `squad-reviewed-frozen` vs `squad-reviewed-evolution` (frozen rules vs. autonomous Evolution). Each scenario runs two passes so the Evolution axis can show learning in the second pass.
- **Verification reads commits, not agents' claims.** Acceptance is judged by reading each Task's latest `ChangeSet` `headCommit` out of the Project's own Git object database and comparing the delivered bytes with the Task's criteria. A benchmark that trusted a Harness's summary would measure narration, not engineering.
- **Metrics.** Task pass rate (verified delivered Tasks / attempted Tasks), rework rate (rework Worker Runs / delivered ChangeSets), human interventions (every recorded `HumanIntervention`, user or Leader follow-up), Token usage (the Daemon's persisted `harness.token_usage` sum), and wall-clock duration. The JSON report is the machine-readable artifact; the Markdown report is generated from the same object.
- **Deterministic by default, real when asked.** `FakeHarnessAdapter` drives the deterministic mode that CI runs, and its scripted Leader talks to the **real** Commander MCP endpoint through the real MCP client. `--real` swaps only the adapters for real discovery, so the same task suite, verification, and metrics apply.

## Real-CLI verification is a separate, opt-in layer

`pnpm test:cli` (`KURO_REAL_CLI_TESTS=1`, `apps/daemon/test/cli/`) is the only place a real `claude`/`codex` binary is executed. `pnpm test` runs `test/*.test.ts` only and never probes the host PATH. The suite verifies three things against real processes: each adapter's real invocation, JSONL parser, and token accounting; a real `codex` Worker producing a commit-bounded `ChangeSet` through the real Commander surface; and a full real `claude` Leader → `codex` Worker Mission. An installed-but-unauthenticated CLI is reported as a skip with its exact reason, because that is an operator setup problem rather than an adapter defect.

## Considered options

- **Bundle the Daemon as a compiled sidecar binary and spawn it opaquely.** Better packaging ergonomics, but it duplicates the Node runtime in the bundle and hides the `node src/main.ts` path developers actually debug; the shell resolves the resource first and falls back to the source tree instead.
- **Let the shell own the port and pass it in.** Simpler than a handshake, but a fixed port collides and an ephemeral port must still be reported back; the handshake also carries the token-file path and Home Repo paths the UI needs.
- **Rely only on the shell's teardown.** Insufficient: a force-quit or crash runs no teardown at all, which is exactly the orphan case. The opt-in Daemon-side probes are what make it safe.
- **Make every Solo Agent writable.** Fewer branches, but it removes the read-only reasoning mode that makes a Squad Leader safe and would silently change existing Solo behaviour.
- **Benchmark with an LLM judge or by trusting Harness summaries.** Non-reproducible and unverifiable; commit-level byte comparison is deterministic and audit-friendly.

## Consequences

- Adding a supervision flag or a shell IPC command is a cross-cutting change: `supervision.ts`, `daemonMain.ts`, the Rust shell, the TypeScript bridge, and the lifecycle tests must move together. The lifecycle tests spawn the real Daemon entry point, so drift is caught.
- A Solo `workspace-write` Mission now leaves a delivery branch behind (like a delegated Worker Run) and is reclaimed by the boot sweep once its ChangeSet is no longer live; the primary checkout is still never touched.
- The benchmark's absolute numbers depend on the task suite, not on wall-clock noise: durations are reported but are the only non-reproducible field. A scenario subset never reports a comparison it did not run.
- Real-CLI runs cost real tokens and are never part of CI. CI runs deterministic typecheck, tests, build, and the fake-mode benchmark, plus a macOS `cargo test` job for the Tauri crate (the frontend is built first because the Tauri context embeds `dist/`).
- Icons are committed binaries generated by `apps/desktop/src-tauri/icons/generate-icons.mjs` (pure Node, no image dependency), so packaging never depends on running the generator.
