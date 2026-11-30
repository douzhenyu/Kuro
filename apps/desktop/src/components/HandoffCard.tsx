import { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowRight, ChevronDown, FileCode2, Lock, Pin, Sparkles } from "lucide-react";
import type { Habit, HandoffPacket, Pin as PinType, Skill } from "@kuro/core";
import { HARNESSES } from "../data/seed";
import { cn } from "../lib/cn";

interface HandoffCardProps {
  packet: HandoffPacket;
  allPins: PinType[];
  allHabits: Habit[];
  allSkills: Skill[];
}

export function HandoffCard({ packet, allPins, allHabits, allSkills }: HandoffCardProps) {
  // Autonomous-first: collapsed into a calm hairline divider by default, inspectable on click
  const [expanded, setExpanded] = useState(false);
  const from = HARNESSES[packet.fromHarness];
  const to = HARNESSES[packet.toHarness];

  const includedPins = allPins.filter((p) => packet.includedPinIds.includes(p.id));
  const includedHabits = allHabits.filter((h) => packet.includedHabitIds.includes(h.id));
  const includedSkills = allSkills.filter((s) => packet.includedSkillIds.includes(s.id));

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
      className="my-5"
    >
      {/* Calm Inline Divider Pill */}
      <div className="flex items-center gap-3">
        <div className="h-px flex-1 bg-[#ECECE9]" />
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className={cn(
            "group inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[11.5px] transition-all",
            expanded
              ? "border-[#D8D8D4] bg-[#F5F5F3] text-[#1D1D1F]"
              : "border-[#EAEAE7] bg-[#FBFBFB] text-[#6E6E73] hover:border-[#D8D8D4] hover:bg-white hover:text-[#1D1D1F]",
          )}
        >
          <span className="inline-flex items-center gap-1 font-medium text-[#1D1D1F]">
            <span className={cn("h-1.5 w-1.5 rounded-full", from.dotClass)} />
            <span>{from.shortName}</span>
          </span>
          <ArrowRight className="h-3 w-3 text-[#AEAEB2]" />
          <span className="inline-flex items-center gap-1 font-medium text-[#1D1D1F]">
            <span className={cn("h-1.5 w-1.5 rounded-full", to.dotClass)} />
            <span>{to.shortName}</span>
          </span>
          <span className="text-[#D1D1D6]">·</span>
          <span>上下文已自动交接</span>
          <span className="hidden font-mono text-[10.5px] text-[#9A9AA0] tabular-nums sm:inline">
            {packet.totalTokens} tok
          </span>
          <ChevronDown
            className={cn(
              "h-3 w-3 text-[#86868B] transition-transform duration-200",
              expanded && "rotate-180",
            )}
          />
        </button>
        <div className="h-px flex-1 bg-[#ECECE9]" />
      </div>

      {/* Optional Transparent Inspector Drawer */}
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className="overflow-hidden"
          >
            <div className="mt-3 space-y-3 rounded-xl border border-[#EAEAE7] bg-[#FCFCFB] p-4 text-[12px] shadow-2xs">
              <div className="flex items-center justify-between text-[11px] text-[#86868B]">
                <span className="inline-flex items-center gap-1.5 font-medium text-[#3A3A3D]">
                  <Sparkles className="h-3.5 w-3.5 text-[#059669]" />
                  Kuro 自动编译的 Handoff Packet（只读透视）
                </span>
                <span className="font-mono tabular-nums">
                  {includedPins.length} Pins · {includedHabits.length} Habits · {includedSkills.length} Skills · 最近{" "}
                  {packet.recentTurnsIncluded} 轮
                </span>
              </div>

              {/* Living Thread Brief */}
              <div className="rounded-lg border border-[#EFEFEC] bg-white p-3">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[10.5px] font-semibold tracking-wide text-[#86868B] uppercase">
                    Living Thread Brief
                  </span>
                  <span className="font-mono text-[10.5px] text-[#86868B]">
                    branch: {packet.brief.workspaceState.branch}
                  </span>
                </div>
                <p className="leading-relaxed text-[#1D1D1F]">{packet.brief.goal}</p>
                {packet.brief.workspaceState.modifiedFiles.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {packet.brief.workspaceState.modifiedFiles.map((file) => (
                      <span
                        key={file}
                        className="inline-flex items-center gap-1 rounded border border-[#E8E8E5] bg-[#FAFAFA] px-1.5 py-0.5 font-mono text-[10.5px] text-[#515155]"
                      >
                        <FileCode2 className="h-2.5 w-2.5 text-[#86868B]" />
                        {file}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Auto-carried Pins */}
              {includedPins.length > 0 && (
                <div>
                  <div className="mb-1.5 flex items-center gap-1 text-[11px] font-medium text-[#2563EB]">
                    <Pin className="h-3 w-3" />
                    <span>零截断重锚约束（{includedPins.length}）</span>
                  </div>
                  <div className="space-y-1">
                    {includedPins.map((pin) => (
                      <div
                        key={pin.id}
                        className="flex items-center gap-2 rounded-lg border border-[#DBEAFE] bg-[#EFF6FF]/60 px-2.5 py-1.5 text-[11.5px] text-[#1E3A8A]"
                      >
                        <Pin className="h-3 w-3 shrink-0 text-[#2563EB]" />
                        <span>{pin.text}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Auto-routed Habits */}
              <div>
                <div className="mb-1.5 text-[11px] font-medium text-[#6E6E73]">
                  已自动装配的 Home Repo Habits
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {includedHabits.map((habit) => (
                    <span
                      key={habit.id}
                      className="inline-flex items-center gap-1 rounded-full border border-[#E5E5E2] bg-white px-2.5 py-0.5 text-[11px] text-[#3A3A3D]"
                    >
                      {habit.locked && <Lock className="h-2.5 w-2.5 text-[#6E6E73]" />}
                      <span>{habit.title}</span>
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
