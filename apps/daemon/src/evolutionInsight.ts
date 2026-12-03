import type {
  EvolutionDelta,
  EvolutionSignal,
  KnowledgeDoc,
  MissionBriefV2,
  MissionV2Record,
} from "@kuro/core";
import type { BriefStoreV2 } from "./brainV2/briefStore.ts";
import type { HomeAgentV2, HomeStoreV2 } from "./home/store.ts";
import type { MissionControllerV2 } from "./orchestration/missionController.ts";

export interface EvolutionEvidenceV2 {
  mission: MissionV2Record;
  brief: MissionBriefV2;
  signals: EvolutionSignal[];
  outcome: string;
  quote: string;
  rules: KnowledgeDoc[];
  notes: KnowledgeDoc[];
  agents: HomeAgentV2[];
}

export interface EvolutionInsightDeps {
  missions: MissionControllerV2;
  briefStore: BriefStoreV2;
  homeStore: HomeStoreV2;
}

export async function gatherEvolutionEvidence(
  deps: EvolutionInsightDeps,
  missionId: string,
): Promise<EvolutionEvidenceV2 | string> {
  const detail = deps.missions.getMissionDetail(missionId);
  if (detail === null) return `Mission ${missionId} does not exist`;
  const { mission, tasks } = detail;
  if (mission.state !== "done" && mission.state !== "failed") {
    return `Mission ${missionId} is ${mission.state}; only a terminal Mission is reflected on`;
  }
  const brief = detail.brief ?? deps.briefStore.getBrief(missionId);
  if (brief === null) return `Mission ${missionId} has no Mission Brief to reflect on`;
  const signals: EvolutionSignal[] = [];
  const failedTasks = tasks.filter((task) => task.state === "failed");
  if (mission.state === "failed") signals.push("friction");
  if (failedTasks.length > 0) signals.push("friction");
  if (brief.rejected.length > 0) signals.push("review-rejection");
  if (brief.constraints.length > 0) signals.push("human-intervention");
  if (brief.decisions.length > 0) signals.push("clean-acceptance");
  if (signals.length === 0) {
    return "this Mission produced no failure, rejection, decision, or constraint to learn from";
  }
  const [rules, notes, agents] = await Promise.all([
    deps.homeStore.listGlobalRules(),
    deps.homeStore.listProjectNotes(mission.projectId),
    deps.homeStore.listAgents(),
  ]);
  return {
    mission,
    brief,
    signals: [...new Set(signals)],
    outcome: mission.state === "failed"
      ? `failed: ${mission.failureReason ?? "unknown reason"}`
      : "accepted by the human",
    quote:
      brief.rejected[0] ?? brief.constraints[0] ?? mission.failureReason ??
      failedTasks[0]?.error ?? brief.goal,
    rules,
    notes,
    agents,
  };
}

export function buildReflectionPrompt(evidence: EvolutionEvidenceV2): string {
  const { brief } = evidence;
  return [
    "You are Kuro's silent post-Mission reflection step (ADR-0005).",
    "Decide, from the evidence below ONLY, whether this Mission taught ONE durable lesson worth keeping.",
    'Nothing durable means zero edits: {"lesson": null} is the normal answer.',
    "",
    "## Mission",
    `- Objective: ${brief.goal}`,
    `- Outcome: ${evidence.outcome}`,
    `- Signals observed: ${evidence.signals.join(", ")}`,
    `- Rejected: ${brief.rejected.join(" | ") || "none"}`,
    `- Constraints: ${brief.constraints.join(" | ") || "none"}`,
    `- Decisions: ${brief.decisions.join(" | ") || "none"}`,
    "",
    "## Existing knowledge (search before write; refine ONE document in place)",
    ...evidence.rules.map((rule) => `- rule:${rule.id} "${rule.title}" locked=${rule.locked}\n    ${truncate(rule.body)}`),
    ...evidence.notes.map((note) => `- note:${note.id} "${note.title}" locked=${note.locked}\n    ${truncate(note.body)}`),
    ...evidence.agents.map((agent) => `- agent:${agent.id} "${agent.name}" locked=${agent.locked}\n    ${truncate(agent.instructions)}`),
    "",
    "## Rules (enforced in code; a violation writes NOTHING)",
    "- Name an EXISTING document by its `relativePath` (rules/, projects/<dir>/rules|notes/, agents/, habits/).",
    "- Exactly one delta: `append` a new rule line, `replace` ONE existing line, or `remove` ONE existing line.",
    "- `content` is a single line of at most 500 characters with no line breaks.",
    "- Never write project.md, frontmatter, credentials, permissions, or runtime configuration keys.",
    '- If nothing durable emerged, answer exactly {"lesson": null}.',
    "",
    "## Answer with ONE JSON object and no other text",
    `{"lesson":"<one durable lesson>","signal":"clean-acceptance|human-intervention|review-rejection|friction","title":"<short title>","rationale":"<why>","authorityImpact":"none|reinforce","relativePath":"rules/<id>.md","delta":{"kind":"append|replace|remove","target":null,"content":"<one rule line>"}}`,
  ].join("\n");
}

export function deltaRuleText(delta: EvolutionDelta): string {
  const text = delta.kind === "remove" ? (delta.target ?? "") : (delta.content ?? "");
  return text.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").replace(/\s+/g, " ").toLowerCase();
}

export function reflectionSignal(proposed: EvolutionSignal | null, observed: readonly EvolutionSignal[]): EvolutionSignal {
  return proposed !== null && observed.includes(proposed) ? proposed : (observed[0] ?? "friction");
}

function truncate(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= 700 ? trimmed : `${trimmed.slice(0, 700)}…`;
}
