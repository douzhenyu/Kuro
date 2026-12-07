import assert from "node:assert/strict";
import test from "node:test";
import {
  filterCommands,
  type CommandItem,
} from "../src/features/command/commandFilter.ts";

/**
 * The `Cmd/Ctrl+K` palette ranks actions, Threads, and Projects in one list
 * (`control-plane.md` §8.2), so the matcher must be both predictable and
 * stable: an unchanged query must never reorder the caller's build order.
 */

const ITEMS: CommandItem[] = [
  { id: "a", group: "Actions", title: "Toggle Inspector", shortcut: "⌘B" },
  { id: "b", group: "Actions", title: "Toggle Terminal", shortcut: "⌘J" },
  { id: "c", group: "Actions", title: "Open Settings" },
  { id: "d", group: "Threads", title: "Refactor auth middleware", subtitle: "idle" },
  { id: "e", group: "Threads", title: "Fix flaky terminal test", subtitle: "running" },
  {
    id: "f",
    group: "Projects",
    title: "Kuro",
    subtitle: "/repo/kuro",
    keywords: ["repository"],
  },
];

test("an empty query preserves the caller's order exactly", () => {
  assert.deepEqual(filterCommands(ITEMS, ""), ITEMS);
  assert.deepEqual(filterCommands(ITEMS, "   "), ITEMS);
});

test("a single term matches titles, subtitles, groups, and keywords", () => {
  assert.deepEqual(
    filterCommands(ITEMS, "terminal").map((item) => item.id),
    ["b", "e"],
  );
  assert.deepEqual(
    filterCommands(ITEMS, "/repo/kuro").map((item) => item.id),
    ["f"],
  );
  assert.deepEqual(
    filterCommands(ITEMS, "repository").map((item) => item.id),
    ["f"],
  );
  assert.deepEqual(
    filterCommands(ITEMS, "threads").map((item) => item.id),
    ["d", "e"],
  );
});

test("every whitespace token must match somewhere", () => {
  assert.deepEqual(
    filterCommands(ITEMS, "refactor middleware").map((item) => item.id),
    ["d"],
  );
  assert.deepEqual(
    filterCommands(ITEMS, "flaky terminal").map((item) => item.id),
    ["e"],
  );
  // "refactor" alone matches, "nonexistent" alone does not — so neither may.
  assert.deepEqual(filterCommands(ITEMS, "refactor nonexistent"), []);
  assert.deepEqual(filterCommands(ITEMS, "toggle nonexistent"), []);
});

test("an exact title outranks a prefix, which outranks a contains", () => {
  const ranked: CommandItem[] = [
    { id: "contains", group: "Threads", title: "Reopen the terminal" },
    { id: "prefix", group: "Actions", title: "Terminal settings" },
    { id: "exact", group: "Actions", title: "Terminal" },
    { id: "unrelated", group: "Actions", title: "Toggle Inspector" },
  ];
  assert.deepEqual(
    filterCommands(ranked, "terminal").map((item) => item.id),
    ["exact", "prefix", "contains"],
  );
});

test("matching is case-insensitive", () => {
  assert.deepEqual(
    filterCommands(ITEMS, "FLAKY TERMINAL").map((item) => item.id),
    ["e"],
  );
  assert.deepEqual(
    filterCommands(ITEMS, "kUrO").map((item) => item.id),
    ["f"],
  );
});

test("no match yields an empty list", () => {
  assert.deepEqual(filterCommands(ITEMS, "zzzz-not-a-command"), []);
});

test("ties keep the original order", () => {
  const tied: CommandItem[] = [
    { id: "1", group: "Threads", title: "Fix A" },
    { id: "2", group: "Threads", title: "Fix B" },
    { id: "3", group: "Threads", title: "Fix C" },
  ];
  assert.deepEqual(
    filterCommands(tied, "fix").map((item) => item.id),
    ["1", "2", "3"],
  );
});
