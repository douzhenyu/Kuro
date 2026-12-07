import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { createKuroApiClient, type KuroApiClient } from "./client/api";
import { resolveHostBridge, type KuroHostBridge } from "./client/hostBridge";
import { createKuroWsClient, type KuroWsClient } from "./client/wsClient";
import { ShellErrorBanner } from "./features/common/ShellErrorBanner";
import { InspectorPanel } from "./features/inspector/InspectorPanel";
import { SettingsDialog } from "./features/settings/SettingsDialog";
import { Sidebar } from "./features/sidebar/Sidebar";
import { ThreadView } from "./features/thread/ThreadView";
import { useWorkbenchActions } from "./features/workbench/useWorkbenchActions";
import { useWorkbenchSession } from "./features/workbench/useWorkbenchSession";

/**
 * The three-pane Workbench (`control-plane.md` §8.2).
 *
 * Sidebar | (Timeline + Composer + collapsible PTY drawer) | Inspector.
 * Everything flows through two seams: the HTTP client for snapshots/commands
 * and the single `/ws` client for realtime events. State is a pure reducer
 * (`client/store.ts`), so a reconnect with `afterSeq` is all it takes to catch
 * up after a sleep or a reload.
 *
 * The PTY drawer is lazy: it is the only view that pulls in `xterm.js` + its
 * stylesheet, so the first paint never pays for it.
 */

const TerminalDrawer = lazy(() => import("./features/terminal/TerminalDrawer"));

export interface AppProps {
  api?: KuroApiClient;
  ws?: KuroWsClient;
  bridge?: KuroHostBridge;
  shellError?: string | null;
}

export function App({
  api: injectedApi,
  ws: injectedWs,
  bridge: injectedBridge,
  shellError = null,
}: AppProps = {}) {
  const api = useMemo(() => injectedApi ?? createKuroApiClient(), [injectedApi]);
  const ws = useMemo(
    () => injectedWs ?? createKuroWsClient({ baseUrl: api.baseUrl }),
    [injectedWs, api],
  );
  const bridge = useMemo(
    () => injectedBridge ?? resolveHostBridge(),
    [injectedBridge],
  );

  const session = useWorkbenchSession(api, ws);
  const actions = useWorkbenchActions(session, api, ws, bridge);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const { selectedThread, selectedDetail, selectedThreadId, state } = session;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "j") {
        event.preventDefault();
        setTerminalOpen((value) => !value);
        return;
      }
      if (
        event.key === "Escape" &&
        selectedThreadId !== null &&
        state.threads[selectedThreadId]?.state === "running"
      ) {
        event.preventDefault();
        void actions.interrupt();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [actions, selectedThreadId, state.threads]);

  return (
    <div className="relative flex h-screen w-screen overflow-hidden bg-white text-[#1D1D1F]">
      {shellError !== null && <ShellErrorBanner message={shellError} />}

      <Sidebar
        projects={state.projects}
        threads={state.threads}
        threadOrder={state.threadOrder}
        selectedThreadId={selectedThreadId}
        pendingByThread={session.pendingByThread}
        connectionStatus={session.status}
        daemonUrl={api.baseUrl.length > 0 ? api.baseUrl : null}
        canPickDirectory={bridge.kind === "electron"}
        onSelectThread={session.selectThread}
        onCreateThread={(projectId) => void actions.createThread(projectId)}
        onAddProject={(path) => void actions.addProject(path)}
        onDeleteThread={(threadId) => void actions.deleteThread(threadId)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {session.loadError !== null && (
          <div className="flex items-baseline gap-2 border-b border-[#F3C3C3] bg-[#FFF7F7] px-4 py-1.5 text-[11px] text-[#8A1F1F]">
            <span className="font-medium">请求失败</span>
            <span className="min-w-0 flex-1 truncate font-mono">
              {session.loadError}
            </span>
            <button
              type="button"
              onClick={() => void session.loadSnapshot()}
              className="rounded px-1.5 py-0.5 hover:bg-[#F7E3E3]"
            >
              重试
            </button>
          </div>
        )}

        {selectedThread !== null && selectedDetail !== null ? (
          <ThreadView
            thread={selectedThread}
            detail={selectedDetail}
            harnesses={session.harnesses}
            inspectorOpen={inspectorOpen}
            terminalOpen={terminalOpen}
            onToggleInspector={() => setInspectorOpen((value) => !value)}
            onToggleTerminal={() => setTerminalOpen((value) => !value)}
            onSend={actions.send}
            onInterrupt={actions.interrupt}
            onAccept={actions.accept}
            onDecidePermission={actions.decidePermission}
            onRestoreCheckpoint={actions.restoreCheckpoint}
          />
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center px-6">
            <div className="max-w-md text-center">
              <p className="text-[13px] font-medium">Kuro 统一 Agent 控制面</p>
              <p className="mt-1.5 text-[11.5px] leading-relaxed text-[#9A9AA0]">
                {state.projects.length === 0
                  ? "先注册一个本地 Git 仓库，然后在左侧创建 Thread。"
                  : "从左侧选择一个 Thread，或为项目创建新的 Thread。"}
              </p>
              {session.status !== "connected" && (
                <p className="mt-2 text-[11px] text-[#B45309]">
                  Daemon 实时连接：{session.status}。可在左下角设置中查看 Harness
                  与解锁 control token。
                </p>
              )}
            </div>
          </div>
        )}

        {terminalOpen && selectedThread !== null && (
          <Suspense fallback={null}>
            <TerminalDrawer
              threadId={selectedThread.id}
              ws={ws}
              status={session.status}
              onClose={() => setTerminalOpen(false)}
            />
          </Suspense>
        )}
      </main>

      {inspectorOpen && selectedThread !== null && selectedDetail !== null && (
        <InspectorPanel
          api={api}
          thread={selectedThread}
          detail={selectedDetail}
          revision={state.diffRevisionByThread[selectedThread.id] ?? 0}
          onClose={() => setInspectorOpen(false)}
          onChanged={() => {
            void session.loadDetail(selectedThread.id);
          }}
        />
      )}

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        api={api}
        harnesses={session.harnesses}
        daemonUrl={api.baseUrl}
        connectionStatus={session.status}
        onTokenUnlocked={actions.unlockToken}
      />
    </div>
  );
}
