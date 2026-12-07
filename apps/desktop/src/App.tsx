import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { createKuroApiClient, type KuroApiClient } from "./client/api";
import { resolveHostBridge, type KuroHostBridge } from "./client/hostBridge";
import { createKuroWsClient, type KuroWsClient } from "./client/wsClient";
import { CommandPalette } from "./features/command/CommandPalette";
import { LoadErrorBanner } from "./features/common/LoadErrorBanner";
import { ShellErrorBanner } from "./features/common/ShellErrorBanner";
import { ResizeHandle, usePaneSizes } from "./features/common/usePaneSizes";
import { useWorkbenchShortcuts } from "./features/common/useWorkbenchShortcuts";
import { InspectorPanel } from "./features/inspector/InspectorPanel";
import { SettingsDialog } from "./features/settings/SettingsDialog";
import { NewThreadDialog } from "./features/sidebar/NewThreadDialog";
import { ProjectSettingsDialog } from "./features/sidebar/ProjectSettingsDialog";
import { Sidebar } from "./features/sidebar/Sidebar";
import { ThreadView } from "./features/thread/ThreadView";
import type { ComposerDrafts } from "./features/thread/composer/drafts";
import { WorkbenchEmptyState } from "./features/thread/WorkbenchEmptyState";
import { useWorkbenchActions } from "./features/workbench/useWorkbenchActions";
import { useWorkbenchSession } from "./features/workbench/useWorkbenchSession";

/**
 * The three-pane Workbench (`control-plane.md` §8.2).
 *
 * Sidebar | (Timeline + Composer + PTY drawer) | Inspector, with every boundary
 * drag-resizable and every pane size remembered between sessions. Data flows
 * through two seams: the HTTP client for snapshots/commands and the single `/ws`
 * client for realtime events. The PTY drawer is lazy, so the first paint never
 * pays for `xterm.js`.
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

  // Owned HERE, above `ThreadView`: a Thread whose detail is still loading
  // unmounts the Composer, and drafts must survive that (B#7).
  const [composerDrafts, setComposerDrafts] = useState<ComposerDrafts>({});
  const [inspectorOpen, setInspectorOpen] = useState(true);
  // The Inspector competes with the Timeline for width, so the pane store needs
  // to know whether it is open to keep the center pane usable (B#P2-6).
  const panes = usePaneSizes({ inspectorOpen });
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [newThreadProjectId, setNewThreadProjectId] = useState<string | null>(null);
  const [settingsProjectId, setSettingsProjectId] = useState<string | null>(null);

  const { selectedThread, selectedDetail, selectedThreadId, state } = session;
  const { projects } = state;

  const orderedThreads = useMemo(
    () =>
      state.threadOrder
        .map((id) => state.threads[id])
        .filter((thread) => thread !== undefined),
    [state.threadOrder, state.threads],
  );

  const byId = (projectId: string | null) =>
    projects.find((project) => project.id === projectId) ?? null;
  const newThreadProject = byId(newThreadProjectId);
  const settingsProject = byId(settingsProjectId);

  const openNewThreadFor = useCallback(
    (projectId: string | null) => {
      const target = projectId ?? selectedThread?.projectId ?? projects[0]?.id ?? null;
      if (target !== null) setNewThreadProjectId(target);
    },
    [projects, selectedThread?.projectId],
  );

  useWorkbenchShortcuts({
    overlayOpen:
      settingsOpen ||
      paletteOpen ||
      newThreadProjectId !== null ||
      settingsProjectId !== null,
    canInterrupt: selectedThreadId !== null && state.threads[selectedThreadId]?.state === "running",
    onInterrupt: () => void actions.interrupt(),
    onTogglePalette: () => setPaletteOpen((value) => !value),
    onToggleInspector: () => setInspectorOpen((value) => !value),
    onToggleTerminal: () => setTerminalOpen((value) => !value),
    onOpenSettings: () => setSettingsOpen(true),
    onNewThread: () => openNewThreadFor(null),
  });

  return (
    <div className="relative flex h-screen w-screen overflow-hidden bg-white text-[#1D1D1F]">
      {shellError !== null && <ShellErrorBanner message={shellError} />}

      <Sidebar
        projects={projects}
        threads={state.threads}
        threadOrder={state.threadOrder}
        selectedThreadId={selectedThreadId}
        pendingByThread={session.pendingByThread}
        connectionStatus={session.status}
        daemonUrl={api.baseUrl.length > 0 ? api.baseUrl : null}
        canPickDirectory={bridge.kind === "electron"}
        width={panes.sidebarWidth}
        onSelectThread={session.selectThread}
        onCreateThread={(projectId) => setNewThreadProjectId(projectId)}
        onOpenProjectSettings={(projectId) => setSettingsProjectId(projectId)}
        onAddProject={(path) => void actions.addProject(path)}
        onDeleteThread={(threadId) => void actions.deleteThread(threadId)}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenCommandPalette={() => setPaletteOpen(true)}
      />

      <ResizeHandle
        axis="x"
        label="Resize sidebar"
        onDrag={(delta) => panes.nudge("sidebarWidth", delta)}
      />

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {session.loadError !== null && (
          <LoadErrorBanner
            message={session.loadError}
            onRetry={() => void session.loadSnapshot()}
          />
        )}
        {session.detailError !== null && (
          <LoadErrorBanner
            message={session.detailError}
            onRetry={() => void session.retryDetail()}
          />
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
            composerDrafts={composerDrafts}
            onComposerDraftsChange={setComposerDrafts}
            onSend={actions.send}
            onInterrupt={actions.interrupt}
            onAccept={actions.accept}
            onDecidePermission={actions.decidePermission}
            onRestoreCheckpoint={actions.restoreCheckpoint}
            onCancelSubtask={actions.cancelSubtask}
          />
        ) : (
          <WorkbenchEmptyState
            projectCount={projects.length}
            connectionStatus={session.status}
            onNewThread={() => openNewThreadFor(null)}
          />
        )}

        {terminalOpen && selectedThread !== null && (
          <Suspense fallback={null}>
            <TerminalDrawer
              threadId={selectedThread.id}
              ws={ws}
              status={session.status}
              height={panes.terminalHeight}
              // A drag is reported as an incremental delta, so the pane store's
              // functional update accumulates every pointer move (B#P2-5).
              onResizeBy={(delta) => panes.nudge("terminalHeight", delta)}
              onClose={() => setTerminalOpen(false)}
            />
          </Suspense>
        )}
      </main>

      {inspectorOpen && selectedThread !== null && selectedDetail !== null && (
        <>
          <ResizeHandle
            axis="x"
            label="Resize inspector"
            onDrag={(delta) => panes.nudge("inspectorWidth", -delta)}
          />
          <InspectorPanel
            key={selectedThread.id}
            api={api}
            bridge={bridge}
            thread={selectedThread}
            detail={selectedDetail}
            revision={state.diffRevisionByThread[selectedThread.id] ?? 0}
            width={panes.inspectorWidth}
            onClose={() => setInspectorOpen(false)}
            onChanged={() => {
              void session.loadDetail(selectedThread.id);
            }}
          />
        </>
      )}

      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        projects={projects}
        threads={orderedThreads}
        onSelectThread={session.selectThread}
        onNewThread={(projectId) => setNewThreadProjectId(projectId)}
        onToggleInspector={() => setInspectorOpen((value) => !value)}
        onToggleTerminal={() => setTerminalOpen((value) => !value)}
        onOpenSettings={() => setSettingsOpen(true)}
        onAddProject={() => void actions.addProject(null)}
      />

      <NewThreadDialog
        open={newThreadProjectId !== null}
        project={newThreadProject}
        harnesses={session.harnesses}
        api={api}
        onOpenChange={(open) => {
          if (!open) setNewThreadProjectId(null);
        }}
        onCreate={actions.createThread}
      />

      <ProjectSettingsDialog
        project={settingsProject}
        harnesses={session.harnesses}
        canOpenPath={bridge.kind === "electron"}
        onOpenChange={(open) => {
          if (!open) setSettingsProjectId(null);
        }}
        onUpdate={(projectId, input) => void actions.updateProject(projectId, input)}
        onDelete={(projectId) => void actions.deleteProject(projectId)}
        onOpenPath={(path) => void bridge.openPath(path)}
      />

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
