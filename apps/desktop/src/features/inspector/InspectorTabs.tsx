import { cn } from "../../lib/cn";

/**
 * The Inspector's tab strip: Changes / Files / Subtasks / Checkpoints, each with
 * its own count badge.
 *
 * Split out of `InspectorPanel.tsx` so the panel keeps only the diff fetching,
 * the stale-response guards, and the write actions it owns (B#10).
 */
export type InspectorTab = "changes" | "files" | "subtasks" | "checkpoints";

export const INSPECTOR_TABS: InspectorTab[] = [
  "changes",
  "files",
  "subtasks",
  "checkpoints",
];

export interface InspectorTabsProps {
  tab: InspectorTab;
  onSelect(tab: InspectorTab): void;
  /** Badge count per tab; `0` hides the badge. */
  counts: Partial<Record<InspectorTab, number>>;
  /** Sub-tasks still running: a small dot, not a count, keeps the strip calm. */
  activeSubtasks: number;
}

export function InspectorTabs(props: InspectorTabsProps) {
  return (
    <>
      {INSPECTOR_TABS.map((value) => {
        const count = props.counts[value] ?? 0;
        return (
          <button
            key={value}
            type="button"
            onClick={() => props.onSelect(value)}
            aria-pressed={props.tab === value}
            className={cn(
              "rounded-md px-2 py-1 text-[11.5px] capitalize",
              props.tab === value
                ? "bg-[#EDEDF1] font-medium text-[#1D1D1F]"
                : "text-[#6F6F76] hover:bg-[#F2F2F4]",
            )}
          >
            {value}
            {count > 0 ? ` (${count})` : ""}
            {value === "subtasks" && props.activeSubtasks > 0 && (
              <span
                title={`${props.activeSubtasks} sub-task(s) still running`}
                className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-[#5A5AC0] align-middle"
              />
            )}
          </button>
        );
      })}
    </>
  );
}
