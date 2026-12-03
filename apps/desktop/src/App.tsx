import { useCallback, useEffect, useMemo, useState } from "react";
import type { IntakeSessionV2Record, MissionV2Record } from "@kuro/core";
import { Sidebar, type ActivePage } from "./components/Sidebar";
import { HomeView } from "./components/HomeView";
import { OnboardingView } from "./components/OnboardingView";
import { ShellErrorBanner } from "./components/ShellErrorBanner";
import { createKuroApiClient, type KuroApiClient } from "./lib/api";
import { IntakeView } from "./workbench/IntakeView";
import { MissionView } from "./workbench/MissionView";
import { ControlTokenPrompt } from "./workbench/ControlTokenPrompt";

/**
 * The Brain v2.1 app shell: one incubator, one quiet Mission conversation, the
 * Home knowledge base, and opt-in history onboarding. Missions are the only
 * foreground work item; evolution stays silent in the background.
 */
export function App({
  api: injectedApi,
  shellError = null,
}: { api?: KuroApiClient; shellError?: string | null } = {}) {
  const api = useMemo(() => injectedApi ?? createKuroApiClient(), [injectedApi]);
  const [page, setPage] = useState<ActivePage>("intake");
  const [intakes, setIntakes] = useState<IntakeSessionV2Record[]>([]);
  const [missions, setMissions] = useState<Array<MissionV2Record & { goal: string }>>([]);
  const [selectedIntakeId, setSelectedIntakeId] = useState<string | null>(null);
  const [selectedMissionId, setSelectedMissionId] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [homePath, setHomePath] = useState<string | null>(null);
  const [tokenPrompt, setTokenPrompt] = useState(false);
  const [revision, setRevision] = useState(0);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const [snapshot, intakeList, missionList] = await Promise.all([
        api.getHomeSnapshot(), api.listIntakes(), api.listMissions(),
      ]);
      setHomePath(snapshot.homeRepoPath); setIntakes(intakeList); setMissions(missionList); setConnected(true);
    } catch { setConnected(false); }
  }, [api]);
  useEffect(() => { void refresh(); }, [refresh, revision]);

  const openIntake = (intakeId: string) => { setSelectedIntakeId(intakeId); setPage("intake"); };
  const openMission = (missionId: string) => { setSelectedMissionId(missionId); setPage("mission"); };
  const newIdea = () => { setSelectedIntakeId(null); setPage("intake"); };
  const changed = () => setRevision((value) => value + 1);

  return (
    <div className="relative flex h-screen w-screen overflow-hidden bg-white text-[#1D1D1F]">
      {shellError !== null && <ShellErrorBanner message={shellError} />}
      <Sidebar
        page={page}
        onSelectPage={setPage}
        intakes={intakes}
        missions={missions}
        selectedIntakeId={selectedIntakeId}
        selectedMissionId={selectedMissionId}
        onNewIdea={newIdea}
        onSelectIntake={openIntake}
        onSelectMission={openMission}
        connected={connected}
        homePath={homePath}
        canUnlockControl={!api.hasControlToken}
        onUnlockControl={() => setTokenPrompt(true)}
      />

      <main className="min-w-0 flex-1 overflow-hidden">
        {page === "intake" && (
          <IntakeView
            key={selectedIntakeId ?? "new"}
            api={api}
            intakeId={selectedIntakeId}
            onCreated={(intake) => { openIntake(intake.id); changed(); }}
            onLaunched={(missionId) => { openMission(missionId); changed(); }}
          />
        )}
        {page === "mission" && selectedMissionId !== null && (
          <MissionView key={selectedMissionId} api={api} missionId={selectedMissionId} onChanged={changed} onUnlockControl={() => setTokenPrompt(true)} />
        )}
        {page === "mission" && selectedMissionId === null && (
          <div className="flex h-full items-center justify-center text-[12px] text-[#9A9AA0]">从左侧选择一个 Mission，或孵化一个新想法。</div>
        )}
        {page === "home" && <HomeView api={api} />}
        {page === "onboarding" && <OnboardingView api={api} />}
      </main>

      {tokenPrompt && (
        <ControlTokenPrompt
          pending={false}
          onSubmit={async (token) => { api.setControlToken(token); setTokenPrompt(false); changed(); }}
          onClose={() => setTokenPrompt(false)}
        />
      )}
    </div>
  );
}
