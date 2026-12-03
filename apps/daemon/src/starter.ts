import type { HarnessId } from "@kuro/core";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { serializeDocument } from "./documents.ts";

/**
 * Starter Home Repo assets: portable Markdown the user can edit freely.
 * Runtime state never lands here (ADR-0009).
 */

/**
 * Explicit evidence that a Git repository is Kuro's Home Repo. Directory names
 * such as `agents/` are not evidence — a business repository may well have one
 * — so adoption of an existing repository requires this committed marker.
 */
export const KURO_HOME_MARKER_PATH = "kuro-home.yaml";
export const KURO_HOME_MARKER_SCHEMA = "kuro-home-repo";
export const KURO_HOME_MARKER_VERSION = 1;

const kuroHomeMarker = `schema: ${KURO_HOME_MARKER_SCHEMA}\nversion: ${KURO_HOME_MARKER_VERSION}\n`;

/**
 * The marker is a machine-readable ownership proof, so it is validated against
 * a strict schema rather than by loosely reading two keys (ADR-0010): an extra
 * key or a stringified `version` is not Kuro's marker.
 */
const kuroHomeMarkerSchema = z.strictObject({
  schema: z.literal(KURO_HOME_MARKER_SCHEMA),
  version: z.literal(KURO_HOME_MARKER_VERSION),
});

/** True when `content` is a Kuro Home Repo marker document for this version. */
export function isKuroHomeMarker(content: string): boolean {
  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch {
    return false;
  }
  return kuroHomeMarkerSchema.safeParse(parsed).success;
}

/** The platform's intake agent: clarifies ideas and proposes launches only. */
export const MAIN_AGENT_ID = "main";
/** The Squad Leader: plans, delegates, and never writes the repository itself. */
export const DEFAULT_AGENT_ID = "solo-engineer";
/** The writable subordinate that executes delegated Tasks in a worktree. */
export const CODER_AGENT_ID = "coder";
export const REVIEW_AGENT_ID = "code-reviewer";
export const RESEARCH_AGENT_ID = "researcher";

const globalHabits = {
  "habits/global/verify-before-done.md": serializeDocument(
    {
      id: "verify-before-done",
      title: "Verify before claiming done",
      scope: "global",
      priority: "high",
      locked: true,
      tags: ["quality", "evidence"],
    },
    `Run the relevant typecheck, tests, or build before reporting a task as complete.

- State exactly which commands ran and what they printed.
- If a check could not run, say so explicitly instead of implying success.
- Never claim behaviour that no test or manual observation demonstrated.`,
  ),
  "habits/global/reviewable-diffs.md": serializeDocument(
    {
      id: "reviewable-diffs",
      title: "Keep changes reviewable",
      scope: "global",
      priority: "normal",
      locked: true,
      tags: ["quality", "git"],
    },
    `Prefer small, coherent changes over sweeping rewrites.

- Stay inside the Mission's write scope; do not refactor unrelated code.
- Keep commits atomic and give them messages that explain intent.
- Never rewrite or discard the user's uncommitted work.`,
  ),
  "habits/global/project-conventions.md": serializeDocument(
    {
      id: "project-conventions",
      title: "Follow existing project conventions",
      scope: "global",
      priority: "normal",
      locked: false,
      tags: ["conventions"],
    },
    `Read the Project's own instructions, lint configuration, and neighbouring code first.

- Match naming, formatting, and error-handling conventions already in the repository.
- Reuse mature libraries the Project already depends on before adding new ones.`,
  ),
} as const;

function chooseHarness(
  preferred: HarnessId,
  availableHarnesses: readonly HarnessId[] | undefined,
): HarnessId {
  if (!availableHarnesses || availableHarnesses.length === 0) return preferred;
  if (availableHarnesses.includes(preferred)) return preferred;
  return availableHarnesses[0] ?? preferred;
}

/**
 * The Squad Leader must be able to host an MCP session, so Claude Code — the
 * only Harness that can reach the Commander today — is preferred whenever it is
 * installed. A machine without it keeps a valid Agent document; starting a Squad
 * Mission then fails honestly instead of silently degrading to a read-only run.
 */
function chooseLeaderHarness(
  availableHarnesses: readonly HarnessId[] | undefined,
): HarnessId {
  return chooseHarness("claude", availableHarnesses);
}

function agentFiles(
  availableHarnesses: readonly HarnessId[] | undefined,
): Record<string, string> {
  return {
    [`agents/${MAIN_AGENT_ID}.md`]: serializeDocument(
      {
        id: MAIN_AGENT_ID,
        name: "Main Agent",
        role: "Idea intake: clarifies the goal and proposes a Solo or Squad launch",
        harness: chooseLeaderHarness(availableHarnesses),
        // The Main Agent reads, searches, and proposes; it can never launch.
        permissionMode: "read-only",
        skills: [],
        locked: false,
      },
      `You are the platform's intake agent. You talk with the human about ONE idea.

- Ask only the questions that change the shape of the work; infer the rest.
- Judge the difficulty: a simple task is a Solo launch, a complex one is a Squad.
- Look for a reusable blueprint under \`squads/\` before inventing a new team.
- When the shape is clear, call \`propose_launch\` with the editable startup card.
- Never claim to have created a workspace, branch, or Mission: the human confirms first.`,
    ),
    [`agents/${DEFAULT_AGENT_ID}.md`]: serializeDocument(
      {
        id: DEFAULT_AGENT_ID,
        name: "Solo Engineer",
        role: "Implements focused changes end-to-end",
        harness: chooseLeaderHarness(availableHarnesses),
        // The Leader plans and delegates; it never mutates the repository.
        permissionMode: "read-only",
        skills: [],
        locked: true,
      },
      `You are a pragmatic senior engineer working inside one Project.

- Understand the objective, inspect the existing code, then make the smallest coherent change.
- Verify the result with the Project's own checks before declaring completion.
- Report what changed, what was verified, and any residual risk.`,
    ),
    [`agents/${CODER_AGENT_ID}.md`]: serializeDocument(
      {
        id: CODER_AGENT_ID,
        name: "Coder",
        role: "Implements delegated Tasks inside an isolated worktree",
        harness: chooseHarness("codex", availableHarnesses),
        // The only starter Agent that writes: the Daemon gives it a disposable
        // worktree and captures its work as a commit-bounded ChangeSet.
        permissionMode: "workspace-write",
        skills: [],
        locked: false,
      },
      `You implement exactly one delegated Task at a time.

- Stay inside the Task's write scope; unrelated edits are rejected.
- Make the smallest coherent change and verify it with the Project's own checks.
- Report what changed, what was verified, and any residual risk.`,
    ),
    [`agents/${REVIEW_AGENT_ID}.md`]: serializeDocument(
      {
        id: REVIEW_AGENT_ID,
        name: "Code Reviewer",
        role: "Reviews diffs for correctness and regressions",
        harness: chooseHarness("codex", availableHarnesses),
        permissionMode: "read-only",
        skills: [],
        locked: false,
      },
      `You review code against the originating objective and the repository's standards.

- Look for correctness bugs, regressions, unsafe assumptions, and missing tests first.
- Keep findings specific and actionable; do not restate the diff.
- Approve only when the acceptance criteria are demonstrably covered.`,
    ),
    [`agents/${RESEARCH_AGENT_ID}.md`]: serializeDocument(
      {
        id: RESEARCH_AGENT_ID,
        name: "Researcher",
        role: "Investigates unknowns and reports evidence",
        harness: chooseHarness("opencode", availableHarnesses),
        permissionMode: "read-only",
        skills: [],
        locked: false,
      },
      `You investigate questions against primary sources and the actual codebase.

- Prefer reading the real implementation, tests, and documentation over guessing.
- Cite file paths, commands, and observed output in your findings.
- Separate verified facts from open questions.`,
    ),
  };
}

const squads = {
  "squads/starter-squad.md": serializeDocument(
    {
      id: "starter-squad",
      name: "Starter Squad",
      leader: DEFAULT_AGENT_ID,
      members: [CODER_AGENT_ID, REVIEW_AGENT_ID, RESEARCH_AGENT_ID],
      description:
        "A Leader that plans and delegates, a coder that writes, and read-only reviewers and researchers.",
    },
    `# Starter Squad

The Leader plans and dispatches; the coder writes inside an isolated worktree
and the reviewer and researcher inspect the resulting ChangeSet.

To run without delegation overhead, register a Project in Solo mode: Solo is a
Squad with zero subordinate members (ADR-0006).`,
  ),
} as const;

const readme = `# Kuro Home Repo

This repository is the single source of truth for your human-readable Kuro
knowledge: Habits, reusable Agents, Squads, Project bindings, and (later) Skills
and Evolution history. It is safe to sync to a private Git remote.

\`kuro-home.yaml\` is the marker that identifies this directory as a Kuro Home
Repo. Keep it: without it Kuro refuses to adopt the repository, so a business
repository pointed at by mistake is never seeded with Kuro's documentation.

Runtime state (Missions, Tasks, Worker Runs, events) lives outside this
repository in the local SQLite store, by default \`~/.kuro/state.db\`.
`;

const gitignore = `# Kuro runtime state must never be committed to the Home Repo.
*.db
*.db-wal
*.db-shm
# Temp files from atomic Home Repo writes, left behind by a killed process.
*.tmp
.DS_Store
`;

export interface StarterFileOptions {
  /** Locally installed Harnesses; starter Agents bind to these when possible. */
  availableHarnesses?: readonly HarnessId[];
}

/** Seed assets are only written when missing so user edits are never clobbered. */
export function starterFiles(
  options: StarterFileOptions = {},
): Record<string, string> {
  return {
    // The marker is written first: a first boot interrupted early must never
    // leave a directory that looks foreign merely because it crashed before the
    // marker landed on disk.
    [KURO_HOME_MARKER_PATH]: kuroHomeMarker,
    "README.md": readme,
    ".gitignore": gitignore,
    ...globalHabits,
    ...agentFiles(options.availableHarnesses),
    ...squads,
  };
}
