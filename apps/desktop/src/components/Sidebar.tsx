import { Brain, Lightbulb, Plus, ScanLine, Sparkles } from "lucide-react";
import type { IntakeSessionV2Record, MissionV2Record } from "@kuro/core";
import { cn } from "../lib/cn";
import { MISSION_STATE_LABEL, preview, stateDotClass } from "../lib/missionState";

export type ActivePage = "intake" | "mission" | "home" | "onboarding";

interface SidebarProps {
  page: ActivePage;
  onSelectPage: (page: ActivePage) => void;
  intakes: readonly IntakeSessionV2Record[];
  missions: ReadonlyArray<MissionV2Record & { goal: string }>;
  selectedIntakeId: string | null;
  selectedMissionId: string | null;
  onNewIdea: () => void;
  onSelectIntake: (intakeId: string) => void;
  onSelectMission: (missionId: string) => void;
  connected: boolean;
  homePath: string | null;
  canUnlockControl: boolean;
  onUnlockControl: () => void;
}

const INTAKE_LABEL: Record<IntakeSessionV2Record["status"], string> = {
  clarifying: "澄清中", proposed: "待确认", launched: "已启动", cancelled: "已取消",
};

/** The one navigator: ideas in incubation, Missions, knowledge, and onboarding. */
export function Sidebar(props: SidebarProps) {
  return (
    <aside className="flex h-full w-[252px] shrink-0 flex-col border-r border-[#EAEAE7] bg-[#F8F8F7] select-none">
      <header className="flex h-12 items-center gap-2 px-3.5">
        <div className="flex h-6 w-6 items-center justify-center rounded-[7px] bg-[#1D1D1F] text-[11px] font-semibold text-white">K</div>
        <span className="text-[14px] font-semibold tracking-[-0.015em]">Kuro</span>
        <span className="rounded-full border border-[#E5E5E2] bg-white px-1.5 py-0.5 text-[10px] text-[#6E6E73]">Brain v2.1</span>
      </header>

      <div className="px-2.5">
        <button onClick={props.onNewIdea}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#1D1D1F] py-1.5 text-[12.5px] font-medium text-white hover:bg-[#333336]">
          <Plus className="h-3.5 w-3.5" /> 新想法（主 Agent 孵化）
        </button>
      </div>

      <div className="mt-3 flex-1 space-y-4 overflow-y-auto px-2.5 pb-3">
        <Section icon={<Lightbulb className="h-3 w-3" />} title="孵化">
          {props.intakes.length === 0 && <Empty>还没有想法。点上方开始。</Empty>}
          {props.intakes.map((intake) => {
            const idea = intake.messages.find((message) => message.role === "user")?.content ?? "（未命名想法）";
            return (
              <button key={intake.id} onClick={() => props.onSelectIntake(intake.id)}
                className={cn(item, props.page === "intake" && props.selectedIntakeId === intake.id && selected)}>
                <span className="min-w-0 flex-1 truncate text-[12px]">{preview(idea)}</span>
                <span className="shrink-0 text-[10px] text-[#9A9AA0]">{INTAKE_LABEL[intake.status]}</span>
              </button>
            );
          })}
        </Section>

        <Section icon={<Sparkles className="h-3 w-3" />} title="Missions">
          {props.missions.length === 0 && <Empty>确认启动提案后，Mission 会出现在这里。</Empty>}
          {[...props.missions].reverse().map((mission) => (
            <button key={mission.id} onClick={() => props.onSelectMission(mission.id)}
              className={cn(item, props.page === "mission" && props.selectedMissionId === mission.id && selected)}>
              <span className={cn("mt-1 h-1.5 w-1.5 shrink-0 rounded-full", stateDotClass(mission.state))} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12px]">{preview(mission.goal)}</span>
                <span className="mt-0.5 block text-[10px] text-[#9A9AA0]">
                  {MISSION_STATE_LABEL[mission.state]} · {mission.mode === "squad" ? "Squad" : "Solo"}
                </span>
              </span>
            </button>
          ))}
        </Section>
      </div>

      <nav className="space-y-0.5 border-t border-[#EAEAE7] px-2.5 py-2">
        <NavItem active={props.page === "home"} onClick={() => props.onSelectPage("home")} icon={<Brain className="h-3.5 w-3.5" />} label="Home 知识与蓝图" />
        <NavItem active={props.page === "onboarding"} onClick={() => props.onSelectPage("onboarding")} icon={<ScanLine className="h-3.5 w-3.5" />} label="导入本地历史" />
      </nav>

      <footer className="border-t border-[#EAEAE7] px-3 py-2.5">
        <div className="flex items-center justify-between text-[11px]">
          <span className="flex items-center gap-1.5 text-[#3A3A3D]">
            <span className={cn("h-1.5 w-1.5 rounded-full", props.connected ? "bg-[#10B981]" : "bg-[#EF4444]")} /> 本地 Daemon
          </span>
          <span className={props.connected ? "text-[#059669]" : "text-[#B91C1C]"}>{props.connected ? "已连接" : "未连接"}</span>
        </div>
        <p className="mt-1 truncate font-mono text-[10px] text-[#86868B]">{props.homePath ?? "~/kuro-home"}</p>
        {props.canUnlockControl && (
          <button onClick={props.onUnlockControl} className="mt-1.5 text-[10.5px] text-[#3B82F6] hover:underline">
            解锁控制权（验收 / 合并）
          </button>
        )}
      </footer>
    </aside>
  );
}

const item = "flex w-full items-start gap-1.5 rounded-lg px-2 py-1.5 text-left text-[#515155] transition-colors hover:bg-[#EFEFED]";
const selected = "bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.04)] ring-1 ring-[#E6E6E3]";

function Section({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 flex items-center gap-1.5 px-2 text-[11px] font-medium text-[#86868B]">{icon}<span>{title}</span></div>
      <div className="space-y-0.5">{children}</div>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="px-2 py-1 text-[11px] leading-relaxed text-[#9A9AA0]">{children}</p>;
}

function NavItem({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string }) {
  return (
    <button onClick={onClick}
      className={cn("flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium",
        active ? "bg-white text-[#1D1D1F] ring-1 ring-[#E6E6E3]" : "text-[#5C5C61] hover:bg-[#EFEFED] hover:text-[#1D1D1F]")}>
      <span className={active ? "text-[#1D1D1F]" : "text-[#86868B]"}>{icon}</span>{label}
    </button>
  );
}
