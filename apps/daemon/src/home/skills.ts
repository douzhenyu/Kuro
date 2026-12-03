import { lstat, readFile, readdir, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { parseFrontmatter, slugifyDocumentId } from "@kuro/core";
import { canonicalPath, isPathInside } from "../paths.ts";
import { ExternalSkillsPathConflictError } from "./errors.ts";

/** One discovered Skill, either writable Home Repo knowledge or a read-only mount. */
export interface DiscoveredSkillV2 {
  id: string;
  name: string;
  /** Path relative to the root it was discovered in. */
  relativePath: string;
  filePath: string;
  origin: "home-repo" | "external-readonly";
  title: string;
  summary: string;
  body: string;
}

/** A Skill document beyond this size is not knowledge Kuro inlines. */
const MAX_SKILL_BYTES = 512 * 1024;

/**
 * Discovers Skills under `<homeRepo>/skills/` (`<name>.md` and `<dir>/SKILL.md`)
 * plus every read-only external root. A Home Repo Skill shadows an external
 * Skill with the same name, so the Home Repo is always authoritative.
 */
export async function discoverSkillsV2(
  homeRepoPath: string,
  externalSkillsDirs: readonly string[] = [],
): Promise<DiscoveredSkillV2[]> {
  const external: DiscoveredSkillV2[] = [];
  for (const directory of externalSkillsDirs) {
    external.push(...(await scanRoot(directory, "external-readonly")));
  }
  const home = await scanRoot(
    path.join(homeRepoPath, "skills"),
    "home-repo",
  );

  const homeNames = new Set(home.map((skill) => skill.name));
  const usedIds = new Set(home.map((skill) => skill.id));
  const merged = [...home];
  for (const skill of external) {
    if (homeNames.has(skill.name)) continue;
    merged.push({ ...skill, id: uniqueId(skill.id, usedIds) });
  }
  return merged.sort((a, b) => a.id.localeCompare(b.id));
}

async function scanRoot(
  root: string,
  origin: DiscoveredSkillV2["origin"],
): Promise<DiscoveredSkillV2[]> {
  const followSymlinks = origin === "external-readonly";
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    // A missing or unreadable Skill root simply contributes nothing.
    return [];
  }

  const skills: DiscoveredSkillV2[] = [];
  const usedIds = new Set<string>();
  for (const entry of entries) {
    if (!followSymlinks && entry.isSymbolicLink()) continue;
    const candidate = path.join(root, entry.name);
    let filePath: string;
    let fallbackName: string;
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      const nested = path.join(candidate, "SKILL.md");
      const info = await safeStat(nested, followSymlinks);
      if (info === null || !info.isFile()) continue;
      filePath = nested;
      fallbackName = entry.name;
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      filePath = candidate;
      fallbackName = entry.name.slice(0, -3);
    } else {
      continue;
    }

    const info = await safeStat(filePath, followSymlinks);
    if (info === null || !info.isFile() || info.size > MAX_SKILL_BYTES) continue;
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      continue;
    }
    const parsed = parseFrontmatter(raw);
    const data =
      parsed.status === "frontmatter" ? parsed.block.data : {};
    const body = parsed.status === "frontmatter" ? parsed.block.body.trim() : raw.trim();
    const name =
      nonEmptyString(data.name) ?? nonEmptyString(data.title) ?? fallbackName;
    const title =
      nonEmptyString(data.title) ?? nonEmptyString(data.name) ?? fallbackName;
    skills.push({
      id: uniqueId(slugifyDocumentId(name), usedIds),
      name,
      relativePath: path.relative(root, filePath).split(path.sep).join("/"),
      filePath,
      origin,
      title,
      summary:
        nonEmptyString(data.description) ??
        truncate(firstParagraph(body), 140),
      body,
    });
  }
  return skills;
}

async function safeStat(
  target: string,
  followSymlinks: boolean,
): Promise<Stats | null> {
  try {
    return await (followSymlinks ? stat(target) : lstat(target));
  } catch {
    return null;
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

/** The first body line that is neither blank nor a Markdown heading. */
function firstParagraph(body: string): string {
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    return trimmed;
  }
  return "";
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function uniqueId(base: string, used: Set<string>): string {
  let candidate = base;
  let index = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${index}`;
    index += 1;
  }
  used.add(candidate);
  return candidate;
}

export interface ExternalSkillRootCheck {
  externalSkillsDirs: readonly string[];
  homeRepoPath: string;
  stateDbPath?: string | null;
  worktreesRoot?: string | null;
}

/**
 * A read-only external Skills root must never overlap a writable Kuro root.
 * Discovery follows symlinks there, so an overlap would make the Daemon read a
 * file it (or the user's Git) can also write — the exact confusion ADR-0003
 * forbids.
 */
export function assertExternalSkillRootsSafe(check: ExternalSkillRootCheck): void {
  for (const directory of check.externalSkillsDirs) {
    const canonicalDir = canonicalPath(directory);
    const canonicalHome = canonicalPath(check.homeRepoPath);
    if (
      canonicalDir === canonicalHome ||
      isPathInside(canonicalDir, canonicalHome) ||
      isPathInside(canonicalHome, canonicalDir)
    ) {
      throw new ExternalSkillsPathConflictError(
        directory,
        check.homeRepoPath,
        "equals, encloses, or is enclosed by the Home Repo",
      );
    }
    for (const [writablePath, description] of [
      [check.stateDbPath ?? null, "overlaps the runtime store"],
      [check.worktreesRoot ?? null, "overlaps the managed worktree root"],
    ] as const) {
      if (writablePath === null) continue;
      if (pathsOverlap(canonicalDir, writablePath)) {
        throw new ExternalSkillsPathConflictError(directory, writablePath, description);
      }
    }
  }
}

function pathsOverlap(candidate: string, other: string): boolean {
  const left = canonicalPath(candidate);
  const right = canonicalPath(other);
  return left === right || isPathInside(left, right) || isPathInside(right, left);
}
