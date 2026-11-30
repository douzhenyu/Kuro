import { useState } from "react";
import { Brain, FileText, FolderGit2, GitBranch, Lock, LockOpen, Sparkles } from "lucide-react";
import type { Habit, ProjectNote, Skill } from "@kuro/core";
import { cn } from "../lib/cn";

interface HomeRepoViewProps {
  habits: Habit[];
  skills: Skill[];
  projectNotes: ProjectNote[];
  onToggleHabitLock: (habitId: string) => void;
}

export function HomeRepoView({
  habits,
  skills,
  projectNotes,
  onToggleHabitLock,
}: HomeRepoViewProps) {
  const [selectedHabitId, setSelectedHabitId] = useState<string>(habits[0]?.id ?? "");
  const selectedHabit = habits.find((h) => h.id === selectedHabitId) ?? habits[0];

  const lockedCount = habits.filter((h) => h.locked).length;

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-white">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[#ECECE9] px-6">
        <div className="flex items-center gap-2.5">
          <Brain className="h-4 w-4 text-[#1D1D1F]" />
          <h1 className="text-[14px] font-semibold tracking-[-0.01em] text-[#1D1D1F]">
            Home Repo 资产中心
          </h1>
          <span className="inline-flex items-center gap-1 rounded-md bg-[#F4F4F2] px-2 py-0.5 font-mono text-[11px] text-[#515155]">
            <FolderGit2 className="h-3 w-3" />
            ~/kuro-home
          </span>
          <span className="inline-flex items-center gap-1 rounded-md bg-[#F4F4F2] px-2 py-0.5 font-mono text-[11px] text-[#6E6E73]">
            <GitBranch className="h-3 w-3" />
            main
          </span>
        </div>

        <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E8E8E5] bg-[#FAFAFA] px-2.5 py-1 text-[11px] text-[#6E6E73]">
          <Lock className="h-3 w-3" />
          已只读挂载 ~/.agents/skills/（148 个外部 Skills）
        </span>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-6 overflow-y-auto bg-[#FAFAFA] p-6 lg:grid-cols-12">
        {/* Left: Habits & Skills */}
        <div className="space-y-6 lg:col-span-7">
          <section className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="text-[13.5px] font-semibold text-[#1D1D1F]">
                  Habits（Kuro 自动维护 · 可锁定铁律）
                </h2>
                <p className="text-[11.5px] text-[#86868B]">
                  按任务上下文自动路由；锁定后的铁律永远不会被自主 RSI 合并或淘汰
                </p>
              </div>
              <span className="rounded-full bg-[#F4F4F2] px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-[#515155]">
                {habits.length} 条 · {lockedCount} 锁定
              </span>
            </div>

            <div className="space-y-2">
              {habits.map((habit) => (
                <div
                  key={habit.id}
                  onClick={() => setSelectedHabitId(habit.id)}
                  className={cn(
                    "flex cursor-pointer items-center justify-between gap-3 rounded-xl border p-3 transition-all",
                    selectedHabit?.id === habit.id
                      ? "border-[#1D1D1F] bg-[#FBFBFB]"
                      : "border-[#ECECE9] bg-white hover:border-[#D4D4D0]",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[13px] font-medium text-[#1D1D1F]">
                        {habit.title}
                      </span>
                      <span
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[10px] font-medium",
                          habit.scope === "global"
                            ? "bg-[#F2F2F0] text-[#515155]"
                            : "bg-[#EEF2FF] text-[#4338CA]",
                        )}
                      >
                        {habit.scope}
                      </span>
                      {habit.lastModifiedBy === "kuro-rsi" && (
                        <span className="rounded bg-[#ECFDF5] px-1.5 py-0.5 text-[10px] font-medium text-[#059669]">
                          Kuro 自主沉淀
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-2 font-mono text-[10.5px] text-[#86868B]">
                      <span className="truncate">{habit.filePath}</span>
                      <span>·</span>
                      <span className="shrink-0 tabular-nums">{habit.tokens} tok</span>
                      <span>·</span>
                      <span className="shrink-0 tabular-nums">7天命中 {habit.hits7d}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleHabitLock(habit.id);
                    }}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors",
                      habit.locked
                        ? "border-[#1D1D1F] bg-[#1D1D1F] text-white"
                        : "border-[#E4E4E0] bg-white text-[#6E6E73] hover:text-[#1D1D1F]",
                    )}
                  >
                    {habit.locked ? (
                      <>
                        <Lock className="h-3 w-3" />
                        <span>已锁定</span>
                      </>
                    ) : (
                      <>
                        <LockOpen className="h-3 w-3" />
                        <span>自动托管</span>
                      </>
                    )}
                  </button>
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="text-[13.5px] font-semibold text-[#1D1D1F]">Skills 自动路由池</h2>
                <p className="text-[11.5px] text-[#86868B]">
                  由 Kuro 按当前任务自动装配；同名时 `~/kuro-home/skills/` 优先覆盖 `~/.agents/skills/`
                </p>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {skills.map((skill) => (
                <div
                  key={skill.id}
                  className="flex flex-col justify-between rounded-xl border border-[#ECECE9] bg-[#FCFCFB] p-3"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[12px] font-semibold text-[#1D1D1F]">
                        /{skill.name}
                      </span>
                      {skill.origin === "external-readonly" ? (
                        <span className="inline-flex items-center gap-0.5 rounded bg-[#F2F2F0] px-1.5 py-0.5 text-[10px] text-[#6E6E73]">
                          <Lock className="h-2.5 w-2.5" />
                          只读
                        </span>
                      ) : (
                        <span className="rounded bg-[#ECFDF5] px-1.5 py-0.5 text-[10px] font-medium text-[#059669]">
                          Home Repo
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[11.5px] leading-snug text-[#6E6E73]">
                      {skill.description}
                    </p>
                  </div>
                  <div className="mt-3 flex items-center justify-between text-[11px] text-[#86868B]">
                    <span className="font-mono tabular-nums">{skill.tokens} tok</span>
                    <span>{skill.enabled ? "当前线程自动挂载" : "按需待命"}</span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>

        {/* Right: Markdown File Inspector & Project Notes */}
        <div className="space-y-6 lg:col-span-5">
          {selectedHabit && (
            <section className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
              <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-[#1D1D1F]">
                <Sparkles className="h-3.5 w-3.5 text-[#6E6E73]" />
                <span>Markdown 源文件预览</span>
              </div>
              <div className="mb-3 rounded-lg bg-[#F5F5F3] px-2.5 py-1.5 font-mono text-[11px] text-[#515155]">
                {selectedHabit.filePath}
              </div>
              <pre className="overflow-x-auto rounded-xl border border-[#ECECE9] bg-[#FAFAFA] p-3.5 font-mono text-[11.5px] leading-relaxed text-[#2C2C2E]">
{`---
scope: ${selectedHabit.scope}
tags: [${selectedHabit.tags.join(", ")}]
priority: ${selectedHabit.priority}
locked: ${Boolean(selectedHabit.locked)}${selectedHabit.source ? `\nsource: ${selectedHabit.source}` : ""}
---

# ${selectedHabit.title}

${selectedHabit.body}`}
              </pre>
            </section>
          )}

          {projectNotes.map((note) => (
            <section
              key={note.id}
              className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs"
            >
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[#1D1D1F]">
                  <FileText className="h-3.5 w-3.5 text-[#6E6E73]" />
                  <span>{note.title}</span>
                </div>
                <span className="text-[11px] text-[#86868B]">{note.updatedAt}</span>
              </div>
              <div className="mb-2.5 font-mono text-[10.5px] text-[#86868B]">{note.filePath}</div>
              <pre className="whitespace-pre-wrap rounded-xl border border-[#ECECE9] bg-[#FAFAFA] p-3.5 font-sans text-[12px] leading-relaxed text-[#3A3A3D]">
                {note.content}
              </pre>
            </section>
          ))}
        </div>
      </div>
    </main>
  );
}
