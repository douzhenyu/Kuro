/**
 * Pure ranking for the `Cmd/Ctrl+K` command palette.
 *
 * The palette mixes three kinds of entry — app actions, Threads, and Projects —
 * in one flat list, so the matcher must be predictable: every whitespace token
 * in the query has to appear somewhere, and an exact or prefix title match
 * outranks a merely incidental one. Ties keep their input order, which is the
 * order the caller built (actions first, then Threads, then Projects).
 *
 * No React, no DOM: the Node test runner exercises the real matcher.
 */

export interface CommandItem {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  /** Display-only hint such as `⌘B`; never matched. */
  shortcut?: string;
  keywords?: string[];
}

function tokensOf(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function haystackOf(item: CommandItem): string {
  return [
    item.title,
    item.subtitle ?? "",
    item.group,
    ...(item.keywords ?? []),
  ]
    .join(" ")
    .toLowerCase();
}

/**
 * Score buckets, lowest first:
 *   0 — the title IS the query
 *   1 — the title starts with the query's first token
 *   2 — every token appears in the title
 *   3 — every token appears in the title, subtitle, group, or keywords
 *   ∞ — no match
 */
function scoreOf(item: CommandItem, tokens: string[], query: string): number {
  const title = item.title.toLowerCase();
  const haystack = haystackOf(item);
  const inTitle = tokens.every((token) => title.includes(token));
  const anywhere = tokens.every((token) => haystack.includes(token));
  if (!anywhere) return Number.POSITIVE_INFINITY;
  if (title === query) return 0;
  if (!inTitle) return 3;
  const first = tokens[0] ?? "";
  return first.length > 0 && title.startsWith(first) ? 1 : 2;
}

/** Filters and ranks the palette's items; an empty query preserves order. */
export function filterCommands(
  items: CommandItem[],
  query: string,
): CommandItem[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return items;
  const tokens = tokensOf(needle);
  if (tokens.length === 0) return items;

  return items
    .map((item, index) => ({
      item,
      index,
      score: scoreOf(item, tokens, needle),
    }))
    .filter((entry) => Number.isFinite(entry.score))
    .sort((a, b) => (a.score !== b.score ? a.score - b.score : a.index - b.index))
    .map((entry) => entry.item);
}
