# Isolated Home Repo with read-only external skill discovery

Kuro will manage its own dedicated Git-backed Home Repo (defaulting to `~/kuro-home`) for all RSI writes, Habits, project notes, and custom Skills, while discovering existing external skill directories (such as `~/.agents/skills/`) in read-only mode. Initializing `~/.agents/` directly as the Home Repo would mix third-party installer state and lockfiles (like `.skill-lock.json` and staging folders) into Kuro's Git evolution history and risk clobbering other tools' layouts.

## Considered Options

- **Use `~/.agents/` directly as the Home Repo**: Consolidates everything in one directory, but tangles personal evolution commits with external tool metadata and violates non-destructive config management.
- **Dedicated `~/kuro-home` + read-only external discovery (chosen)**: Keeps Kuro's Git history clean and portable (easy to back up to a private remote) while immediately surfacing the user's existing installed Skills inside Kuro.

## Consequences

- The Context Compiler must merge assets from multiple sources with clear precedence (`~/kuro-home` overrides external read-only Skills on name collision).
- Any Evolution targeting an external read-only Skill either forks a copy into `~/kuro-home/skills/` or adds an override Habit rather than mutating `~/.agents/skills/` in place.
