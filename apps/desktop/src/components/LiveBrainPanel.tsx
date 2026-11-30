import { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  BookOpen,
  Brain,
  FileCode2,
  GitBranch,
  History,
  Lock,
  LockOpen,
  Pin,
  Plus,
  ShieldCheck,
  X,
} from "lucide-react";
import type { ContextBudget, Habit, Pin as PinType, Skill, ThreadBrief } from "@kuro/core";
import { cn } from "../lib/cn";

interface LiveBrainPanelProps {
  budget: ContextBudget;
  pins: PinType[];
  habits: Habit[];
  skills: Skill[];
  brief: ThreadBrief;
  onClose: () => void;
  onAddPin: (text: string) => void;
  onRemovePin: (pinId: string) => void;
  onToggleHabitLock: (habitId: string) => void;
  onOpenTimeline: () => void;
}

export function LiveBrainPanel({
  budget,
  pins,
  habits,
  skills,
  brief,
  onClose,
  onAddPin,
  onRemovePin,
  onToggleHabitLock,
  onOpenTimeline,
}: LiveBrainPanelProps) {
  const [tab, setTab] = useState<"brain" | "brief">("brain");
  const [newPinText, setNewPinText] = useState("");
  const [addingPin, setAddingPin] = useState(false);

  const handleSubmitPin = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPinText.trim()) return;
    onAddPin(newPinText.trim());
    setNewPinText("");
    setAddingPin(false);
  };

  const habitsPct = Math.round((budget.habitsTokens / budget.capTokens) * 100);
  const skillsPct = Math.round((budget.skillsTokens / budget.capTokens) * 100);
  const pinsPct = Math.round((budget.pinsTokens / budget.capTokens) * 100);
  const briefPct = Math.round((budget.briefTokens / budget.capTokens) * 100);

  const activeHabits = habits.filter((h) => h.enabled);
  const activeSkills = skills.filter((s) => s.enabled);

  return (
    <motion.aside
      initial={{ width: 0, opacity: 0 }}
      animate={{ width: 328, opacity: 1 }}
      exit={{ width: 0, opacity: 0 }}
      transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
      className="flex h-full shrink-0 flex-col overflow-hidden border-l border-[#EAEAE7] bg-[#F8F8F7]"
    >
      <div className="flex h-full w-[328px] flex-col">
        {/* Header Tabs */}
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-[#EAEAE7] px-3.5">
          <div className="flex items-center gap-1 rounded-lg bg-[#EFEFED] p-0.5">
            <button
              type="button"
              onClick={() => setTab("brain")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[12px] font-medium transition-all",
                tab === "brain"
                  ? "bg-white text-[#1D1D1F] shadow-2xs"
                  : "text-[#6E6E73] hover:text-[#1D1D1F]",
              )}
            >
              <Brain className="h-3.5 w-3.5" />
              <span>大脑透视</span>
            </button>
            <button
              type="button"
              onClick={() => setTab("brief")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[12px] font-medium transition-all",
                tab === "brief"
                  ? "bg-white text-[#1D1D1F] shadow-2xs"
                  : "text-[#6E6E73] hover:text-[#1D1D1F]",
              )}
            >
              <BookOpen className="h-3.5 w-3.5" />
              <span>Thread Brief</span>
            </button>
          </div>
          <button
            type="button"
            onClick={onClose}
            title="关闭透视面板"
            className="flex h-7 w-7 items-center justify-center rounded-md text-[#86868B] transition-colors hover:bg-[#EBEBE8] hover:text-[#1D1D1F]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Hard Context Budget Guardrail */}
        <div className="shrink-0 border-b border-[#EAEAE7] bg-white px-3.5 py-3">
          <div className="mb-1.5 flex items-center justify-between text-[11.5px]">
            <span className="inline-flex items-center gap-1 font-medium text-[#3A3A3D]">
              <ShieldCheck className="h-3.5 w-3.5 text-[#059669]" />
              硬预算上限（自动防膨胀）
            </span>
            <span className="font-mono text-[11px] tabular-nums text-[#6E6E73]">
              {budget.totalTokens.toLocaleString()} / {budget.capTokens.toLocaleString()} tok
            </span>
          </div>
          <div className="flex h-2 w-full overflow-hidden rounded-full bg-[#F0F0ED]">
            <motion.div
              className="h-full bg-[#1D1D1F]"
              animate={{ width: `${habitsPct}%` }}
              transition={{ type: "spring", stiffness: 260, damping: 28 }}
            />
            <motion.div
              className="h-full bg-[#4A5BD4]"
              animate={{ width: `${skillsPct}%` }}
              transition={{ type: "spring", stiffness: 260, damping: 28 }}
            />
            <motion.div
              className="h-full bg-[#2563EB]"
              animate={{ width: `${pinsPct}%` }}
              transition={{ type: "spring", stiffness: 260, damping: 28 }}
            />
            <motion.div
              className="h-full bg-[#A1A1A6]"
              animate={{ width: `${briefPct}%` }}
              transition={{ type: "spring", stiffness: 260, damping: 28 }}
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-[#86868B]">
            <LegendDot color="bg-[#1D1D1F]" label={`Habits ${budget.habitsTokens}`} />
            <LegendDot color="bg-[#4A5BD4]" label={`Skills ${budget.skillsTokens}`} />
            <LegendDot color="bg-[#2563EB]" label={`Pins ${budget.pinsTokens}`} />
            <LegendDot color="bg-[#A1A1A6]" label={`Brief ${budget.briefTokens}`} />
          </div>
          <p className="mt-2 text-[10.5px] leading-snug text-[#86868B]">
            接近上限时，Kuro 会自动合并或淘汰低命中且未锁定的旧习惯，无需手动开关。
          </p>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-3.5 py-3">
          {tab === "brain" ? (
            <div className="space-y-5">
              {/* Section 1: Auto-Anchored Pins */}
              <section>
                <div className="mb-2 flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#1D1D1F]">
                    <Pin className="h-3.5 w-3.5 text-[#2563EB]" />
                    <span>线程锚定约束</span>
                    <span className="rounded-full bg-[#EFF6FF] px-1.5 py-0.2 text-[10.5px] tabular-nums text-[#2563EB]">
                      {pins.length}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAddingPin((v) => !v)}
                    className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[#515155] transition-colors hover:bg-[#EAEAE7] hover:text-[#1D1D1F]"
                  >
                    <Plus className="h-3 w-3" />
                    <span>补充</span>
                  </button>
                </div>

                <AnimatePresence initial={false}>
                  {addingPin && (
                    <motion.form
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: "auto" }}
                      exit={{ opacity: 0, height: 0 }}
                      onSubmit={handleSubmitPin}
                      className="mb-2 overflow-hidden"
                    >
                      <div className="rounded-lg border border-[#D4D4D0] bg-white p-2 shadow-2xs">
                        <input
                          autoFocus
                          value={newPinText}
                          onChange={(e) => setNewPinText(e.target.value)}
                          placeholder="手动补充一条本线程硬约束..."
                          className="w-full bg-transparent text-[12px] text-[#1D1D1F] placeholder-[#9A9AA0] focus:outline-none"
                        />
                        <div className="mt-2 flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setAddingPin(false)}
                            className="rounded px-2 py-0.5 text-[11px] text-[#6E6E73] hover:bg-[#F2F2F0]"
                          >
                            取消
                          </button>
                          <button
                            type="submit"
                            className="rounded bg-[#1D1D1F] px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-[#3A3A3D]"
                          >
                            添加
                          </button>
                        </div>
                      </div>
                    </motion.form>
                  )}
                </AnimatePresence>

                <div className="space-y-1.5">
                  {pins.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-[#DFDFDC] px-3 py-3 text-center text-[11.5px] text-[#9A9AA0]">
                      你正常发指令即可，Kuro 会静默识别并锚定硬要求
                    </div>
                  ) : (
                    pins.map((pin) => (
                      <motion.div
                        layout
                        key={pin.id}
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        className="group rounded-lg border border-[#E5E8F0] bg-white p-2.5 shadow-2xs"
                      >
                        <p className="text-[12px] leading-snug text-[#1D1D1F]">{pin.text}</p>
                        <div className="mt-1.5 flex items-center justify-between text-[10.5px]">
                          <span className="inline-flex items-center gap-1.5 text-[#86868B]">
                            <span
                              className={cn(
                                "rounded px-1 py-0.2 text-[9.5px] font-medium",
                                pin.origin === "auto"
                                  ? "bg-[#ECFDF5] text-[#059669]"
                                  : "bg-[#F4F4F2] text-[#515155]",
                              )}
                            >
                              {pin.origin === "auto" ? "静默提取" : "手动添加"}
                            </span>
                            <span>{pin.createdAt}</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => onRemovePin(pin.id)}
                            className="rounded px-1.5 py-0.5 text-[#86868B] opacity-0 transition-all hover:bg-[#FEF2F2] hover:text-[#B91C1C] group-hover:opacity-100"
                          >
                            撤销
                          </button>
                        </div>
                      </motion.div>
                    ))
                  )}
                </div>
              </section>

              {/* Section 2: Auto-Routed Habits (Lockable, no noisy toggle wall) */}
              <section>
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[#1D1D1F]">
                    自动装配的 Habits（{activeHabits.length}）
                  </span>
                  <button
                    type="button"
                    onClick={onOpenTimeline}
                    className="inline-flex items-center gap-1 text-[10.5px] font-medium text-[#6E6E73] hover:text-[#1D1D1F]"
                  >
                    <History className="h-3 w-3" />
                    <span>进化日志</span>
                  </button>
                </div>
                <div className="space-y-1.5">
                  {activeHabits.map((habit) => (
                    <div
                      key={habit.id}
                      className="rounded-lg border border-[#E6E6E3] bg-white px-2.5 py-2 shadow-2xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[12px] font-medium text-[#1D1D1F]">
                              {habit.title}
                            </span>
                            {habit.health === "new" && (
                              <span className="shrink-0 rounded bg-[#ECFDF5] px-1 py-0.2 text-[9.5px] font-semibold text-[#059669]">
                                自主习得
                              </span>
                            )}
                          </div>
                          <div className="mt-1 flex items-center gap-1.5 text-[10.5px] text-[#86868B]">
                            <span
                              className={cn(
                                "rounded px-1 py-0.2 font-medium",
                                habit.scope === "global"
                                  ? "bg-[#F2F2F0] text-[#515155]"
                                  : "bg-[#EEF2FF] text-[#4338CA]",
                              )}
                            >
                              {habit.scope}
                            </span>
                            <span className="tabular-nums">{habit.tokens} tok</span>
                            <span>·</span>
                            <span className="tabular-nums">命中 {habit.hits7d}</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => onToggleHabitLock(habit.id)}
                          title={
                            habit.locked
                              ? "已锁定为铁律（点击解锁，允许 Kuro 自主精简）"
                              : "Kuro 自动维护（点击锁定为不可修改铁律）"
                          }
                          className={cn(
                            "flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors",
                            habit.locked
                              ? "bg-[#1D1D1F] text-white"
                              : "text-[#9A9AA0] hover:bg-[#F2F2F0] hover:text-[#1D1D1F]",
                          )}
                        >
                          {habit.locked ? (
                            <Lock className="h-3 w-3" />
                          ) : (
                            <LockOpen className="h-3 w-3" />
                          )}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              {/* Section 3: Auto-Mounted Skills */}
              <section>
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[#1D1D1F]">
                    按需挂载 Skills（{activeSkills.length}）
                  </span>
                  <span className="text-[10.5px] text-[#86868B]">自动路由</span>
                </div>
                <div className="space-y-1.5">
                  {activeSkills.map((skill) => (
                    <div
                      key={skill.id}
                      className="rounded-lg border border-[#E6E6E3] bg-white px-2.5 py-2 shadow-2xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-[11.5px] font-medium text-[#1D1D1F]">
                          /{skill.name}
                        </span>
                        {skill.origin === "external-readonly" ? (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[#F2F2F0] px-1 py-0.2 text-[9.5px] text-[#6E6E73]">
                            <Lock className="h-2 w-2" />
                            ~/.agents
                          </span>
                        ) : (
                          <span className="shrink-0 rounded bg-[#ECFDF5] px-1 py-0.2 text-[9.5px] text-[#059669]">
                            Home
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-[10.5px] text-[#86868B]">
                        {skill.tokens} tok · {skill.description}
                      </p>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          ) : (
            /* Thread Brief Tab */
            <div className="space-y-4">
              <div className="rounded-xl border border-[#E6E6E3] bg-white p-3.5 shadow-2xs">
                <div className="text-[11px] font-semibold tracking-wide text-[#86868B] uppercase">
                  当前目标（Goal）
                </div>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#1D1D1F]">
                  {brief.goal}
                </p>
              </div>

              <div className="rounded-xl border border-[#E6E6E3] bg-white p-3.5 shadow-2xs">
                <div className="text-[11px] font-semibold tracking-wide text-[#86868B] uppercase">
                  已敲定决策（Settled Decisions）
                </div>
                <ul className="mt-2 space-y-2 text-[12px] leading-snug text-[#3A3A3D]">
                  {brief.settledDecisions.map((item, i) => (
                    <li key={i} className="flex items-start gap-2">
                      <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#F2F2F0] text-[10px] font-semibold text-[#515155]">
                        {i + 1}
                      </span>
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="rounded-xl border border-[#E6E6E3] bg-white p-3.5 shadow-2xs">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold tracking-wide text-[#86868B] uppercase">
                    代码现场（Workspace）
                  </span>
                  <span className="inline-flex items-center gap-1 rounded bg-[#F2F2F0] px-1.5 py-0.5 font-mono text-[10.5px] text-[#515155]">
                    <GitBranch className="h-2.5 w-2.5" />
                    {brief.workspaceState.branch}
                  </span>
                </div>
                <p className="mt-1.5 text-[12px] text-[#515155]">
                  {brief.workspaceState.statusSummary}
                </p>
                <div className="mt-2.5 space-y-1">
                  {brief.workspaceState.modifiedFiles.map((file) => (
                    <div
                      key={file}
                      className="flex items-center gap-1.5 rounded-md bg-[#F8F8F7] px-2 py-1 font-mono text-[11px] text-[#3A3A3D]"
                    >
                      <FileCode2 className="h-3 w-3 text-[#86868B]" />
                      <span className="truncate">{file}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </motion.aside>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1 tabular-nums">
      <span className={cn("h-1.5 w-1.5 rounded-full", color)} />
      <span>{label}</span>
    </span>
  );
}
