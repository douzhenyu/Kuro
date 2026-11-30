import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowUp,
  Brain,
  CheckCircle2,
  ChevronRight,
  GitBranch,
  Pin,
  Sparkles,
  Terminal,
} from "lucide-react";
import type {
  ContextBudget,
  Habit,
  HarnessId,
  Skill,
  Thread,
  ThreadMessage,
} from "@kuro/core";
import { HARNESSES, HARNESS_ORDER } from "../data/seed";
import { cn } from "../lib/cn";
import { HandoffCard } from "./HandoffCard";

interface ThreadViewProps {
  thread: Thread;
  habits: Habit[];
  skills: Skill[];
  budget: ContextBudget;
  rightPanelOpen: boolean;
  onToggleRightPanel: () => void;
  onSwitchHarness: (nextHarness: HarnessId) => void;
  onSendMessage: (text: string) => void;
  isThinking: boolean;
}

export function ThreadView({
  thread,
  habits,
  skills,
  budget,
  rightPanelOpen,
  onToggleRightPanel,
  onSwitchHarness,
  onSendMessage,
  isThinking,
}: ThreadViewProps) {
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeHarness = HARNESSES[thread.activeHarness];

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
  }, [thread.messages.length, isThinking]);

  const handleSubmit = () => {
    const trimmed = input.trim();
    if (!trimmed || isThinking) return;
    onSendMessage(trimmed);
    setInput("");
  };

  const activeHabitsCount = habits.filter((h) => h.enabled).length;

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-white">
      {/* Top Bar: Calm, distraction-free Apple/Notion density */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[#ECECE9] bg-white/85 px-5 backdrop-blur-md">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-[#1D1D1F]">
            {thread.title}
          </h1>
          <span className="hidden shrink-0 items-center gap-1 rounded-md bg-[#F4F4F2] px-1.5 py-0.5 font-mono text-[10.5px] text-[#6E6E73] sm:inline-flex">
            <GitBranch className="h-2.5 w-2.5" />
            {thread.brief.workspaceState.branch}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Interactive Harness Switcher */}
          <div className="flex items-center rounded-lg border border-[#E8E8E5] bg-[#F6F6F4] p-0.5">
            {HARNESS_ORDER.map((id) => {
              const info = HARNESSES[id];
              const isActive = thread.activeHarness === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onSwitchHarness(id)}
                  title={`${info.name} ${info.version} (${info.protocol}) — ${info.tagline}`}
                  className={cn(
                    "relative flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors",
                    isActive ? "text-[#1D1D1F]" : "text-[#6E6E73] hover:text-[#1D1D1F]",
                  )}
                >
                  {isActive && (
                    <motion.span
                      layoutId="active-harness-pill"
                      transition={{ type: "spring", stiffness: 380, damping: 32 }}
                      className="absolute inset-0 rounded-md bg-white shadow-[0_1px_2px_rgba(0,0,0,0.06)] ring-1 ring-[#E4E4E0]"
                    />
                  )}
                  <span className={cn("relative z-10 h-1.5 w-1.5 rounded-full", info.dotClass)} />
                  <span className="relative z-10">{info.shortName}</span>
                </button>
              );
            })}
          </div>

          {/* Subtle Inspectable-by-Choice Brain Pill */}
          <button
            type="button"
            onClick={onToggleRightPanel}
            title={rightPanelOpen ? "收起大脑透视" : "透视 Kuro 自动装配的上下文与预算"}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition-all",
              rightPanelOpen
                ? "border-[#1D1D1F] bg-[#1D1D1F] text-white"
                : "border-[#E8E8E5] bg-white text-[#515155] hover:bg-[#F8F8F7] hover:text-[#1D1D1F]",
            )}
          >
            <Brain className="h-3.5 w-3.5" />
            <span className="hidden tabular-nums md:inline">{budget.percent}%</span>
          </button>
        </div>
      </header>

      {/* Conversation Stream */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-5 py-7">
        <div className="mx-auto max-w-[740px] space-y-6">
          {thread.messages.map((msg) => {
            if (msg.role === "handoff" && msg.handoff) {
              return (
                <HandoffCard
                  key={msg.id}
                  packet={msg.handoff}
                  allPins={thread.pins}
                  allHabits={habits}
                  allSkills={skills}
                />
              );
            }

            if (msg.role === "user") {
              const autoPinned = thread.pins.some((p) => p.sourceMessageId === msg.id);
              return (
                <motion.div
                  key={msg.id}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="flex flex-col items-end"
                >
                  <div className="max-w-[85%] rounded-2xl rounded-tr-md bg-[#F4F4F2] px-4 py-3 text-[13.5px] leading-relaxed text-[#1D1D1F]">
                    {msg.content}
                  </div>
                  <div className="mt-1 flex items-center gap-2 pr-1 text-[11px] text-[#9A9AA0]">
                    <span>{msg.timestamp}</span>
                    {autoPinned && (
                      <span className="inline-flex items-center gap-1 text-[#059669]">
                        <Sparkles className="h-2.5 w-2.5" />
                        已静默记住约束
                      </span>
                    )}
                  </div>
                </motion.div>
              );
            }

            return <AssistantMessageBlock key={msg.id} message={msg} />;
          })}

          {/* Streaming / Thinking Indicator */}
          <AnimatePresence>
            {isThinking && (
              <motion.div
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                className="flex items-start gap-3"
              >
                <div className="flex items-center gap-2 rounded-xl border border-[#ECECE9] bg-[#FAFAFA] px-3.5 py-2.5 text-[12.5px] text-[#515155]">
                  <span
                    className={cn(
                      "h-2 w-2 animate-pulse rounded-full",
                      activeHarness.dotClass,
                    )}
                  />
                  <span className="font-medium text-[#1D1D1F]">{activeHarness.name}</span>
                  <span>正在自动携带上下文与 {thread.pins.length} 条约束思考…</span>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* Calm Tactile Composer */}
      <div className="shrink-0 border-t border-[#F0F0ED] bg-white px-5 pt-2.5 pb-4">
        <div className="mx-auto max-w-[740px]">
          {/* Minimal Try-out Chips */}
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-[#9A9AA0]">体验静默自治：</span>
            {thread.activeHarness === "claude" ? (
              <QuickChip
                label="切到 Codex（极简自动交接）"
                onClick={() => onSwitchHarness("codex")}
                accent
              />
            ) : (
              <QuickChip
                label="让 Codex 直接续写序列化测试"
                onClick={() =>
                  onSendMessage(
                    "基于刚才自动交接过来的上下文，帮我写一份不 mock fs 的 HandoffPacket 序列化测试。",
                  )
                }
                accent
              />
            )}
            <QuickChip
              label="说一句硬要求，体验后台静默记忆 & 自动提交"
              onClick={() =>
                onSendMessage("记住：以后所有 API 路由都必须用 zod 校验入参，不要直接透传 body。")
              }
            />
          </div>

          <div className="rounded-2xl border border-[#DFDFDC] bg-white shadow-[0_2px_10px_rgba(0,0,0,0.03)] transition-all focus-within:border-[#B8B8B3] focus-within:shadow-[0_4px_16px_rgba(0,0,0,0.05)]">
            <textarea
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSubmit();
                }
              }}
              placeholder={`直接向 ${activeHarness.name} 发指令… Kuro 会在后台静默记住你的偏好与纠偏，无需任何手动设置`}
              className="w-full resize-none bg-transparent px-4 pt-3 pb-1.5 text-[13.5px] leading-relaxed text-[#1D1D1F] placeholder-[#9A9AA0] focus:outline-none"
            />

            <div className="flex items-center justify-between px-3 pb-2.5 pt-1">
              <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium",
                    activeHarness.bgTintClass,
                    activeHarness.textClass,
                  )}
                >
                  <span className={cn("h-1.5 w-1.5 rounded-full", activeHarness.dotClass)} />
                  {activeHarness.name}
                  <span className="opacity-65">{activeHarness.protocol}</span>
                </span>

                <button
                  type="button"
                  onClick={onToggleRightPanel}
                  className="hidden items-center gap-1 rounded-md px-1.5 py-0.5 text-[#86868B] tabular-nums transition-colors hover:bg-[#F4F4F2] hover:text-[#1D1D1F] sm:inline-flex"
                >
                  <Sparkles className="h-3 w-3 text-[#059669]" />
                  <span>
                    自动托管中 · {activeHabitsCount} Habits · {thread.pins.length} Pins
                  </span>
                </button>
              </div>

              <button
                type="button"
                disabled={!input.trim() || isThinking}
                onClick={handleSubmit}
                className={cn(
                  "flex h-8 w-8 items-center justify-center rounded-xl transition-all",
                  input.trim() && !isThinking
                    ? "bg-[#1D1D1F] text-white shadow-xs hover:bg-[#3A3A3D] active:scale-95"
                    : "bg-[#F0F0ED] text-[#AEAEB2] cursor-not-allowed",
                )}
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}

function AssistantMessageBlock({ message }: { message: ThreadMessage }) {
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const harness = HARNESSES[message.harness ?? "claude"];

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      className="space-y-2.5"
    >
      {/* Harness Meta Row */}
      <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[#1D1D1F]">
          <span className={cn("h-2 w-2 rounded-full", harness.dotClass)} />
          {harness.name}
        </span>
        <span className="font-mono text-[10.5px] text-[#9A9AA0]">{harness.version}</span>
        <span className="text-[#C7C7CC]">·</span>
        <span className="text-[#9A9AA0]">{message.timestamp}</span>
        {message.reanchoredPinsCount !== undefined && message.reanchoredPinsCount > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-[#EFF6FF] px-2 py-0.5 text-[10.5px] font-medium text-[#2563EB]">
            <Pin className="h-2.5 w-2.5" />
            已自动重锚 {message.reanchoredPinsCount} 条约束
          </span>
        )}
      </div>

      {/* Collapsible Reasoning / Activity Stack */}
      {message.thinkingSteps && message.thinkingSteps.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setThinkingOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#ECECE9] bg-[#FAFAFA] px-2.5 py-1 text-[11.5px] text-[#6E6E73] transition-colors hover:bg-[#F3F3F0] hover:text-[#1D1D1F]"
          >
            <ChevronRight
              className={cn(
                "h-3 w-3 transition-transform duration-150",
                thinkingOpen && "rotate-90",
              )}
            />
            <span>思考与自动装配（{message.thinkingSteps.length} 步）</span>
          </button>
          <AnimatePresence initial={false}>
            {thinkingOpen && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                className="overflow-hidden"
              >
                <div className="mt-1.5 space-y-1 border-l-2 border-[#E8E8E5] pl-3 text-[12px] text-[#6E6E73]">
                  {message.thinkingSteps.map((step, i) => (
                    <div key={i} className="flex items-center gap-1.5">
                      <CheckCircle2 className="h-3 w-3 shrink-0 text-[#10B981]" />
                      <span>{step}</span>
                    </div>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* Tool Chips */}
      {message.tools && message.tools.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {message.tools.map((t) => (
            <span
              key={t.id}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#EAEAE7] bg-[#FBFBFB] px-2 py-0.5 font-mono text-[11px] text-[#515155]"
            >
              <Terminal className="h-3 w-3 text-[#86868B]" />
              <span className="font-semibold text-[#1D1D1F]">{t.tool}</span>
              <span>{t.label}</span>
              {t.durationMs !== undefined && (
                <span className="text-[#9A9AA0]">{t.durationMs}ms</span>
              )}
            </span>
          ))}
        </div>
      )}

      {/* Clean Markdown-like Body */}
      <div className="space-y-2 text-[13.5px] leading-[1.7] text-[#1D1D1F]">
        {message.content.split("\n\n").map((block, idx) => (
          <p key={idx} className="whitespace-pre-line">
            {renderInlineFormatting(block)}
          </p>
        ))}
      </div>
    </motion.div>
  );
}

function QuickChip({
  label,
  onClick,
  accent,
}: {
  label: string;
  onClick: () => void;
  accent?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-all active:scale-95",
        accent
          ? "border-[#D6E6FF] bg-[#F3F8FF] text-[#1D4ED8] hover:bg-[#E7F0FF]"
          : "border-[#E8E8E5] bg-[#F8F8F7] text-[#515155] hover:bg-[#EFEFED] hover:text-[#1D1D1F]",
      )}
    >
      {label}
    </button>
  );
}

function renderInlineFormatting(text: string): React.ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return tokens.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={i} className="font-semibold text-[#111113]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={i}
          className="rounded bg-[#F3F3F0] px-1.5 py-0.5 font-mono text-[12px] text-[#3A3A3D]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={i}>{part}</span>;
  });
}
