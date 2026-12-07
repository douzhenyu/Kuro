import type { ProjectRecord, ThreadRecord } from "@kuro/core";
import type { CommandItem } from "./commandFilter";

/**
 * Builds the palette's flat item list.
 *
 * Order is the default ranking order and is therefore part of the contract:
 * app actions first, then one "New Thread in …" per Project, then Threads, then
 * Projects. A Project entry opens its own new-Thread form, since a Project has
 * no dedicated page.
 */
export interface PaletteHandlers {
  onSelectThread(threadId: string): void;
  onNewThread(projectId: string): void;
  onToggleInspector(): void;
  onToggleTerminal(): void;
  onOpenSettings(): void;
  onAddProject(): void;
}

export interface PaletteEntry {
  item: CommandItem;
  run(): void;
}

function actionEntries(handlers: PaletteHandlers): PaletteEntry[] {
  return [
    {
      item: {
        id: "action:toggle-inspector",
        group: "Actions",
        title: "Toggle Inspector",
        shortcut: "⌘B",
        keywords: ["panel", "diff", "changes", "files"],
      },
      run: handlers.onToggleInspector,
    },
    {
      item: {
        id: "action:toggle-terminal",
        group: "Actions",
        title: "Toggle Terminal",
        shortcut: "⌘J",
        keywords: ["pty", "shell", "console"],
      },
      run: handlers.onToggleTerminal,
    },
    {
      item: {
        id: "action:settings",
        group: "Actions",
        title: "Open Settings",
        shortcut: "⌘,",
        keywords: ["harness", "token", "preferences"],
      },
      run: handlers.onOpenSettings,
    },
    {
      item: {
        id: "action:add-project",
        group: "Actions",
        title: "Add Project",
        keywords: ["repository", "repo", "register", "folder"],
      },
      run: handlers.onAddProject,
    },
  ];
}

export function buildPaletteEntries(
  projects: ProjectRecord[],
  threads: ThreadRecord[],
  handlers: PaletteHandlers,
): PaletteEntry[] {
  const newThreadEntries: PaletteEntry[] = projects.map((project) => ({
    item: {
      id: `new-thread:${project.id}`,
      group: "Actions",
      title: `New Thread in ${project.name}`,
      subtitle: project.path,
      keywords: ["create", "spawn", "worktree"],
    },
    run: () => handlers.onNewThread(project.id),
  }));

  const threadEntries: PaletteEntry[] = threads.map((thread) => ({
    item: {
      id: `thread:${thread.id}`,
      group: "Threads",
      title: thread.title,
      subtitle: `${thread.state}${thread.branch !== null ? ` · ${thread.branch}` : ""}`,
      keywords: [thread.id, thread.harnessId, thread.waitingReason ?? ""],
    },
    run: () => handlers.onSelectThread(thread.id),
  }));

  const projectEntries: PaletteEntry[] = projects.map((project) => ({
    item: {
      id: `project:${project.id}`,
      group: "Projects",
      title: project.name,
      subtitle: project.path,
      keywords: ["repository", "repo"],
    },
    run: () => handlers.onNewThread(project.id),
  }));

  return [
    ...actionEntries(handlers),
    ...newThreadEntries,
    ...threadEntries,
    ...projectEntries,
  ];
}
