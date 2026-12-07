import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectRecord, ThreadRecord } from "@kuro/core";
import * as Dialog from "@radix-ui/react-dialog";
import { Search } from "lucide-react";
import { cn } from "../../lib/cn";
import { isImeComposing } from "../../lib/ime";
import { CommandIcon } from "./CommandIcon";
import { filterCommands, type CommandItem } from "./commandFilter";
import { buildPaletteEntries, type PaletteHandlers } from "./commandItems";

/**
 * The `Cmd/Ctrl+K` palette: one keyboard path to every Thread and every app
 * action.
 *
 * Items are rebuilt from state on each open, never cached, so a Thread created a
 * second ago is immediately reachable. Ranking lives in `commandFilter.ts` and
 * item construction in `commandItems.ts`; both are pure and unit-tested.
 */
export interface CommandPaletteProps extends PaletteHandlers {
  open: boolean;
  onOpenChange(open: boolean): void;
  projects: ProjectRecord[];
  threads: ThreadRecord[];
}

export function CommandPalette(props: CommandPaletteProps) {
  const { open, projects, threads } = props;
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  const entries = useMemo(
    () =>
      buildPaletteEntries(projects, threads, {
        onSelectThread: props.onSelectThread,
        onNewThread: props.onNewThread,
        onToggleInspector: props.onToggleInspector,
        onToggleTerminal: props.onToggleTerminal,
        onOpenSettings: props.onOpenSettings,
        onAddProject: props.onAddProject,
      }),
    // The handlers are re-created by the caller each render, so only the data
    // that actually changes the list is tracked here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projects, threads],
  );

  const byId = useMemo(() => {
    const map = new Map<string, (typeof entries)[number]>();
    for (const entry of entries) map.set(entry.item.id, entry);
    return map;
  }, [entries]);

  const results = useMemo(
    () => filterCommands(entries.map((entry) => entry.item), query),
    [entries, query],
  );

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const run = (item: CommandItem | undefined) => {
    if (item === undefined) return;
    const entry = byId.get(item.id);
    props.onOpenChange(false);
    entry?.run();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // Typing pinyin/kana must never move or accept a suggestion (B#9).
    if (isImeComposing(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => Math.min(results.length - 1, current + 1));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => Math.max(0, current - 1));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      run(results[activeIndex]);
    }
  };

  let lastGroup: string | null = null;

  return (
    <Dialog.Root open={open} onOpenChange={props.onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/20" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed left-1/2 top-[18%] z-[90] flex max-h-[62vh] w-[520px] max-w-[92vw] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-[#E1E1E5] bg-white shadow-[0_20px_60px_rgba(29,29,31,0.18)]"
        >
          <Dialog.Title className="sr-only">Command palette</Dialog.Title>
          <div className="flex items-center gap-2 border-b border-[#E7E7EA] px-3 py-2">
            <Search size={13} className="shrink-0 text-[#9A9AA0]" />
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Search threads and commands…"
              aria-label="Command palette query"
              className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-[#B0B0B6]"
            />
            <span className="rounded bg-[#F2F2F4] px-1.5 py-0.5 font-mono text-[9.5px] text-[#9A9AA0]">
              esc
            </span>
          </div>

          <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto py-1">
            {results.length === 0 && (
              <p className="px-3 py-6 text-center text-[11.5px] text-[#9A9AA0]">
                没有匹配的命令。
              </p>
            )}
            {results.map((item, index) => {
              const header = item.group !== lastGroup ? item.group : null;
              lastGroup = item.group;
              return (
                <div key={item.id}>
                  {header !== null && (
                    <p className="px-3 pb-0.5 pt-1.5 text-[9.5px] uppercase tracking-[0.08em] text-[#B0B0B6]">
                      {header}
                    </p>
                  )}
                  <button
                    type="button"
                    data-index={index}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => run(item)}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-1 text-left",
                      index === activeIndex ? "bg-[#EDEDF1]" : "hover:bg-[#F5F5F7]",
                    )}
                  >
                    <CommandIcon group={item.group} id={item.id} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12px] text-[#1D1D1F]">
                        {item.title}
                      </span>
                      {item.subtitle !== undefined && (
                        <span className="block truncate font-mono text-[10px] text-[#9A9AA0]">
                          {item.subtitle}
                        </span>
                      )}
                    </span>
                    {item.shortcut !== undefined && (
                      <span className="shrink-0 font-mono text-[10px] text-[#B0B0B6]">
                        {item.shortcut}
                      </span>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
