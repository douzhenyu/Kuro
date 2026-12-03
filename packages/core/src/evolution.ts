import { z } from "zod";
import type {
  EvolutionAuthorityImpact,
  EvolutionEventType,
  EvolutionGuardrailViolation,
  EvolutionOrigin,
  EvolutionSignal,
  EvolutionTargetKind,
} from "./domain.ts";

/**
 * The Evolution contract (CONTEXT.md, ADR-0005): the Daemon — never the model —
 * owns every Home Repo write, and a delta is judged by deterministic code
 * before a byte is committed. Pure: no filesystem, no Git, no text heuristics.
 */

/** The longest single rule line an Evolution may write. */
export const MAX_EVOLUTION_RULE_LENGTH = 500;
/** The share of the original non-empty lines an edit must leave in place. */
export const MIN_BODY_RETENTION = 0.5;
/** The whole `rules/` knowledge surface an Evolution may grow to. */
export const MAX_RULE_SURFACE_BYTES = 64_000;

export const EVOLUTION_ORIGINS = ["reflection", "onboarding", "dream"] as const satisfies readonly EvolutionOrigin[];
export const EVOLUTION_ACTIONS = ["update", "archive", "seed"] as const;
export const EVOLUTION_TARGET_KINDS = ["habit", "agent", "rule", "note"] as const satisfies readonly EvolutionTargetKind[];
export const EVOLUTION_DELTA_KINDS = ["append", "replace", "remove"] as const;
export const EVOLUTION_SIGNALS = [
  "clean-acceptance",
  "human-intervention",
  "review-rejection",
  "manual-revert",
  "friction",
  "idle-dream",
  "onboarding-import",
] as const satisfies readonly EvolutionSignal[];
export const EVOLUTION_AUTHORITY_IMPACTS = ["none", "reinforce", "weaken"] as const satisfies readonly EvolutionAuthorityImpact[];
export const EVOLUTION_EVENT_TYPES = [
  "evolution.applied",
  "evolution.reverted",
  "evolution.auto-reverted",
  "evolution.revert-failed",
  "evolution.skipped",
] as const satisfies readonly EvolutionEventType[];

export const evolutionDeltaSchema = z.object({
  kind: z.enum(EVOLUTION_DELTA_KINDS),
  target: z.string().max(8000).nullable().default(null),
  content: z.string().max(8000).nullable().default(null),
  occurrence: z.number().int().min(1).nullable().optional(),
});

/** The model's post-Mission reflection; `lesson: null` means zero edits. */
export const evolutionReflectionSchema = z.object({
  lesson: z.string().trim().min(1).max(600).nullable().default(null),
  signal: z.enum(EVOLUTION_SIGNALS).nullable().default(null),
  title: z.string().trim().min(1).max(160).nullable().default(null),
  rationale: z.string().trim().max(1500).nullable().default(null),
  /** The ONE Home-Repo-relative knowledge document to refine. */
  relativePath: z.string().trim().min(1).max(500).nullable().default(null),
  delta: evolutionDeltaSchema.nullable().default(null),
  authorityImpact: z.enum(EVOLUTION_AUTHORITY_IMPACTS).default("none"),
});
export type EvolutionReflection = z.infer<typeof evolutionReflectionSchema>;

/** An optional human explanation attached to a one-click rollback. */
export const evolutionRevertInputSchema = z.object({
  reason: z.string().trim().min(1).max(600).optional(),
});
export type EvolutionRevertInput = z.infer<typeof evolutionRevertInputSchema>;

export class EvolutionGuardrailError extends Error {
  readonly violations: readonly EvolutionGuardrailViolation[];
  constructor(violations: readonly EvolutionGuardrailViolation[]) {
    super(`Evolution guardrails refused the delta: ${violations.map((v) => `${v.code} (${v.message})`).join("; ")}`);
    this.name = "EvolutionGuardrailError";
    this.violations = violations;
  }
}

export * from "./evolutionWrite.ts";

/** Extracts the ONE JSON object a reflection turn answers with. */
export function parseEvolutionReflection(
  output: string,
): { ok: true; reflection: EvolutionReflection } | { ok: false; reason: string } {
  const text = output.trim();
  if (text.length === 0) return { ok: false, reason: "the reflection turn produced no output" };
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) candidates.push(text.slice(start, end + 1));
  candidates.push(text);
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const result = evolutionReflectionSchema.safeParse(parsed);
    if (result.success) return { ok: true, reflection: result.data };
  }
  return { ok: false, reason: "the reflection turn did not answer with a valid Evolution JSON object" };
}
