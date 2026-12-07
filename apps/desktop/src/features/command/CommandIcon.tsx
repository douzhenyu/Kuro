import {
  PanelBottom,
  PanelRight,
  Plus,
  Settings,
  SquareArrowOutUpRight,
  Terminal,
} from "lucide-react";

/** The leading icon for one palette row, keyed off its id and group. */
export function CommandIcon({ group, id }: { group: string; id: string }) {
  const size = 12;
  const className = "shrink-0 text-[#9A9AA0]";
  if (id === "action:toggle-inspector") {
    return <PanelRight size={size} className={className} />;
  }
  if (id === "action:toggle-terminal") {
    return <Terminal size={size} className={className} />;
  }
  if (id === "action:settings") {
    return <Settings size={size} className={className} />;
  }
  if (id === "action:add-project") {
    return <Plus size={size} className={className} />;
  }
  if (group === "Threads") {
    return <PanelBottom size={size} className={className} />;
  }
  return <SquareArrowOutUpRight size={size} className={className} />;
}
