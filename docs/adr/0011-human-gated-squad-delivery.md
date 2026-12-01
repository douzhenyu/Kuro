# Human-gated Squad delivery: plan approval, integration branch, acceptance boundary

A Squad Mission needs a human in three places before its code can reach the developer's branch: the dispatch plan, the review/rework loop, and the final merge. This ADR records how the Daemon owns those boundaries without trusting the `Leader` to stop when it should.

Specifically:

- **Blocking plan approval with a durable fallback**: `plan_submit` validates every planned Agent against the bound Squad, persists the plan, moves the Mission to `awaiting_approval`, and keeps the tool call open until the user approves, rejects, or edits it. Approval moves to `executing`; a reject or edit returns to `planning` so no refused work can start. If the decision does not arrive inside the bounded wait, the call resolves as `pending`, the Leader turn ends, and a later approve, reject, or edit resumes the Leader through the persisted plan (`MissionRunner.resumePlanDecision`), queued behind that turn if it is still unwinding so the decision is never lost. The waiting states are durable, not in-flight, so a Daemon restart never silently discards a decision the user has not made.
- **One ChangeSet per Task**: a retry, reroute, or Reviewer rework attempt supersedes the Task's earlier ChangeSet. Integration merges only the latest ChangeSet per Task, so obsolete work can never be reported as a file overlap against its own replacement.
- **Conservative integration into `kuro/<mission-id>/integration`**: file-scope overlaps across current ChangeSets are refused before Git runs; a real Git conflict is aborted with `git merge --abort`, its branch and checkout are deleted, and the structured conflict details are returned. Cross-Mission file overlaps are advisory warnings, never an automatic cross-Mission merge.
- **Daemon-owned rework budget**: a read-only Reviewer's rejection records structured `Friction` and starts the next rework Worker Run only while the Daemon's budget allows it. When the budget is exhausted the Mission integrates anything still missing and moves to human acceptance instead of looping.
- **Safe final acceptance**: the Mission reaches `awaiting_acceptance` only with an integration that is `merged` (or `conflicted`) and current: its merged ChangeSets must be exactly the latest ChangeSet of every Task, so a rework or polish delivery is never silently dropped. The Daemon integrates on the Leader's behalf when it did not, and `mission_complete` or an acceptance strategy refuses a stale integration. Merge requires a clean primary checkout; a dirty checkout is refused with keep-as-branch or PR-handoff alternatives. Merges into one Project's primary checkout are serialized, and a merge is idempotent: an already-landed integration head is recognized on retry even if its branch is gone. Every acceptance strategy removes the managed integration checkout and the per-Worker-Run delivery branches, after the acceptance is recorded, and a merge also deletes the integration branch it landed; only a `keep_branch` or `pr_handoff` retains that branch. A polish request re-enters `executing` inside the same Mission.

## Considered Options

- **Auto-approve plans and let the Leader poll**: avoids a blocking tool call, but turns a human gate into an easily-skipped suggestion and cannot be tested deterministically.
- **Let the Leader merge ChangeSets with Git commands**: flexible, but a Harness can leave a half-merged branch, touch a dirty primary checkout, or loop rework forever.
- **Blocking plan approval with a durable resume and Daemon-owned Git/rework boundaries (chosen)**: one authoritative state machine, bounded human waits, crash-recoverable waiting states, and deterministic tests using `FakeHarnessAdapter` plus real temporary Git repositories.

## Consequences

- A late plan decision can start a Leader turn that the original HTTP request no longer observes; the Mission state and SSE events remain the source of truth.
- Integration refuses same-file deliveries conservatively even when Git could auto-merge them; the Leader must split or rework the overlap.
- A PR handoff is a local handoff (branch plus PR title/body); Kuro never pushes to a remote on the user's behalf.
- `executing`, `planning`, and `created` remain the only in-flight Mission states; `awaiting_approval`, `verifying`, and `awaiting_acceptance` survive a restart.
