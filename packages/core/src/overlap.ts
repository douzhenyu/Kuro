import { z } from "zod";

/**
 * Cross-Mission file overlap advisory (CONTEXT.md). The Daemon never merges
 * across Missions; it only tells the human (and the Leader Session) that two
 * concurrent Missions of one Project claim the same file, before either
 * acceptance boundary is reached.
 */

/** The files one Mission claims, from ChangeSets and planned write scopes. */
export interface MissionFileClaim {
  missionId: string;
  files: readonly string[];
}

export const missionFileClaimSchema = z.object({
  missionId: z.string().min(1),
  files: z.array(z.string()).default([]),
});

/** A path claimed by two or more concurrent Missions of the same Project. */
export interface ProjectFileOverlap {
  path: string;
  /** Mission ids in stable lexicographic order; always at least two. */
  missionIds: string[];
}

export const projectFileOverlapSchema = z.object({
  path: z.string().min(1),
  missionIds: z.array(z.string().min(1)).min(2),
});

/**
 * Detects file overlaps across Missions. Duplicate claims from the same Mission
 * (a ChangeSet and a Task write scope naming one file) never count as overlap.
 */
export function detectProjectFileOverlaps(
  claims: readonly MissionFileClaim[],
): ProjectFileOverlap[] {
  const byPath = new Map<string, Set<string>>();
  for (const claim of claims) {
    for (const file of claim.files) {
      if (file.length === 0) continue;
      const missions = byPath.get(file) ?? new Set<string>();
      missions.add(claim.missionId);
      byPath.set(file, missions);
    }
  }
  return [...byPath.entries()]
    .filter(([, missionIds]) => missionIds.size > 1)
    .map(([path, missionIds]) => ({
      path,
      missionIds: [...missionIds].sort((left, right) => left.localeCompare(right)),
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
}
