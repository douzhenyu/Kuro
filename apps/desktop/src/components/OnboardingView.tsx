import { useCallback, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileSearch,
  FolderGit2,
  KeyRound,
  Loader2,
  ScanLine,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  MAX_IMPORT_CANDIDATES,
  MAX_SCAN_TRANSCRIPTS,
  type HistoryCandidate,
  type HistoryImportResult,
  type HistoryScanResult,
  type HistorySource,
  type HistorySourceCatalog,
} from "@kuro/core";
import { KuroApiError, type KuroApiClient } from "../lib/api";
import { cn } from "../lib/cn";

interface OnboardingViewProps {
  api: KuroApiClient;
}

const SOURCE_LABELS: Record<HistorySource, string> = {
  claude: "Claude Code (~/.claude)",
  codex: "Codex (~/.codex)",
};

/**
 * Opt-in local history-scan onboarding (Issue #10).
 *
 * The view mounts WITHOUT calling the Daemon: nothing is discovered, scanned, or
 * written until the user ticks the opt-in box and asks for one source. Every
 * finding is already redacted by the Daemon before it arrives here, so this
 * component never holds a raw secret and never needs to redact anything itself.
 */
export function OnboardingView({ api }: OnboardingViewProps) {
  const [optIn, setOptIn] = useState(false);
  const [source, setSource] = useState<HistorySource>("claude");
  const [catalog, setCatalog] = useState<HistorySourceCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedTranscriptIds, setSelectedTranscriptIds] = useState<string[]>([]);
  const [scan, setScan] = useState<HistoryScanResult | null>(null);
  const [scanLoading, setScanLoading] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<HistoryImportResult | null>(null);
  const [controlTokenRequired, setControlTokenRequired] = useState(false);
  const [pendingAction, setPendingAction] = useState<
    "catalog" | "scan" | "import" | null
  >(null);
  const [controlToken, setControlToken] = useState("");
  const [scanNotice, setScanNotice] = useState<string | null>(null);
  // Consent and request sequencing: a late catalog/scan response must NEVER
  // render an importable preview after the user revoked consent.
  const optInRef = useRef(false);
  const catalogRequestRef = useRef(0);
  const scanRequestRef = useRef(0);

  const resetScan = useCallback(() => {
    setScan(null);
    setSelectedCandidateIds([]);
    setImportResult(null);
    setImportError(null);
  }, []);

  const discover = useCallback(async () => {
    if (!optInRef.current) return;
    const request = ++catalogRequestRef.current;
    setCatalogLoading(true);
    setCatalogError(null);
    resetScan();
    try {
      const next = await api.listOnboardingSources(source, true);
      if (!optInRef.current || request !== catalogRequestRef.current) return;
      setCatalog(next);
      setSelectedTranscriptIds([]);
      setScanNotice(
        `只在本地发现了 ${next.transcripts.length} 份记录；尚未读取任何内容。`,
      );
    } catch (cause) {
      if (!optInRef.current || request !== catalogRequestRef.current) return;
      setCatalog(null);
      if (cause instanceof KuroApiError && cause.code === "unauthorized") {
        setPendingAction("catalog");
        setControlTokenRequired(true);
        setCatalogError(
          "发现本地记录属于受控操作：请先解锁 Daemon 的 control token。",
        );
      } else {
        setCatalogError(describeOnboardingError(cause));
      }
    } finally {
      if (request === catalogRequestRef.current) setCatalogLoading(false);
    }
  }, [api, resetScan, source]);

  const runScan = useCallback(async () => {
    if (!optInRef.current || selectedTranscriptIds.length === 0) return;
    const request = ++scanRequestRef.current;
    setScanLoading(true);
    setScanError(null);
    resetScan();
    try {
      const result = await api.scanOnboarding({
        source,
        consent: true,
        transcriptIds: selectedTranscriptIds.slice(0, MAX_SCAN_TRANSCRIPTS),
      });
      if (!optInRef.current || request !== scanRequestRef.current) return;
      setScan(result);
      // Nothing is selected for import by default: seeding a Habit is an
      // explicit act, not a side effect of previewing findings.
      setSelectedCandidateIds([]);
      setScanNotice(
        `已在本机解析 ${result.scannedTranscriptCount} 份记录，${result.redactions.length > 0 ? "并完成敏感内容脱敏" : "未发现敏感内容"}。`,
      );
    } catch (cause) {
      if (!optInRef.current || request !== scanRequestRef.current) return;
      if (cause instanceof KuroApiError && cause.code === "unauthorized") {
        setPendingAction("scan");
        setControlTokenRequired(true);
        setScanError(
          "扫描本地历史属于受控操作：请先解锁 Daemon 的 control token。",
        );
      } else {
        setScanError(describeOnboardingError(cause));
      }
    } finally {
      if (request === scanRequestRef.current) setScanLoading(false);
    }
  }, [api, resetScan, selectedTranscriptIds, source]);

  const runImport = useCallback(async () => {
    if (scan === null || !optInRef.current) return;
    const chosen = scan.candidates.filter((candidate) =>
      selectedCandidateIds.includes(candidate.id),
    );
    if (chosen.length === 0) return;
    setImporting(true);
    setImportError(null);
    try {
      const result = await api.importOnboarding({
        scanId: scan.scanId,
        consent: true,
        candidates: chosen
          .slice(0, MAX_IMPORT_CANDIDATES)
          .map((candidate) => ({ id: candidate.id })),
      });
      if (!optInRef.current) return;
      setImportResult(result);
      setControlTokenRequired(false);
    } catch (cause) {
      if (cause instanceof KuroApiError && cause.code === "unauthorized") {
        setPendingAction("import");
        setControlTokenRequired(true);
        setImportError(
          "导入会写入 Home Repo，属于人类控制操作：请先解锁 Daemon 的 control token。",
        );
      } else {
        setImportError(describeOnboardingError(cause));
      }
    } finally {
      setImporting(false);
    }
  }, [api, scan, selectedCandidateIds]);

  const unlockAndRetry = useCallback(async () => {
    if (controlToken.trim().length === 0) return;
    api.setControlToken(controlToken.trim());
    setControlToken("");
    const action = pendingAction;
    setPendingAction(null);
    setControlTokenRequired(false);
    if (action === "catalog") await discover();
    else if (action === "scan") await runScan();
    else if (action === "import") await runImport();
  }, [api, controlToken, discover, pendingAction, runImport, runScan]);

  const revokeConsent = useCallback(() => {
    optInRef.current = false;
    catalogRequestRef.current += 1;
    scanRequestRef.current += 1;
    setCatalog(null);
    setSelectedTranscriptIds([]);
    resetScan();
    setScanError(null);
    setCatalogError(null);
    setCatalogLoading(false);
    setScanLoading(false);
    setImporting(false);
    setPendingAction(null);
    setControlTokenRequired(false);
    setScanNotice("已撤销同意：任何仍在进行中的发现/扫描响应都会被忽略。");
  }, [resetScan]);

  const toggleTranscript = (id: string) => {
    setSelectedTranscriptIds((current) => {
      if (current.includes(id)) {
        return current.filter((entry) => entry !== id);
      }
      if (current.length >= MAX_SCAN_TRANSCRIPTS) {
        setScanNotice(`最多选择 ${MAX_SCAN_TRANSCRIPTS} 份记录。`);
        return current;
      }
      return [...current, id];
    });
  };

  const toggleCandidate = (id: string) => {
    setSelectedCandidateIds((current) => {
      if (current.includes(id)) {
        return current.filter((entry) => entry !== id);
      }
      if (current.length >= MAX_IMPORT_CANDIDATES) {
        setScanNotice(`一次最多导入 ${MAX_IMPORT_CANDIDATES} 条候选。`);
        return current;
      }
      return [...current, id];
    });
  };

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col overflow-y-auto bg-[#FBFBFB]">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[#ECECE9] bg-white px-6">
        <div className="flex items-center gap-2.5">
          <ScanLine className="h-4 w-4 text-[#1D1D1F]" />
          <h1 className="text-[14px] font-semibold tracking-[-0.01em] text-[#1D1D1F]">
            Onboarding · 本地历史扫描
          </h1>
          <span className="rounded-full bg-[#F4F4F2] px-2 py-0.5 text-[11px] font-medium text-[#6E6E73]">
            100% 本地 · 默认关闭
          </span>
        </div>
      </header>

      <div className="mx-auto w-full max-w-4xl space-y-4 p-6">
        <section
          data-testid="onboarding-optin"
          className="rounded-xl border border-[#E8E8E5] bg-white p-5 shadow-2xs"
        >
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#EEF2FF] text-[#4338CA]">
              <ShieldCheck className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold text-[#1D1D1F]">
                从你已有的 Claude Code / Codex 记录里提炼初始 Habits
              </h2>
              <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#515155]">
                Kuro 不会在启动时扫描任何历史。只有你在下面显式开启、并选定具体项目或记录后，
                才会在本机读取这些文件：先脱敏（API Key、Token、私钥、密码、带凭据 URL、邮箱等），
                再展示可预览的候选规则。你勾选哪几条，才可能写入 Home Repo。
              </p>
              <label className="mt-3 flex cursor-pointer items-start gap-2 rounded-lg border border-[#E6E6E3] bg-[#FAFAF9] p-3 text-[12.5px] text-[#3A3A3D]">
                <input
                  data-testid="onboarding-optin-checkbox"
                  type="checkbox"
                  checked={optIn}
                  onChange={(event) => {
                    setOptIn(event.target.checked);
                    optInRef.current = event.target.checked;
                    if (!event.target.checked) {
                      revokeConsent();
                    }
                  }}
                  className="mt-0.5 h-4 w-4"
                />
                <span>
                  我理解并选择开启本地历史扫描。所有解析与脱敏都只在本机完成，Kuro 不会上传任何记录。
                </span>
              </label>
            </div>
          </div>
        </section>

            {controlTokenRequired && (
              <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-[#E6E6E3] bg-[#FAFAF9] p-3">
                <KeyRound className="h-4 w-4 text-[#6E6E73]" />
                <input
                  type="password"
                  value={controlToken}
                  onChange={(event) => setControlToken(event.target.value)}
                  placeholder="粘贴 control token 以写入 Home Repo"
                  className="min-w-0 flex-1 rounded-md border border-[#E4E4E0] bg-white px-2 py-1 text-[12px]"
                />
                <button
                  type="button"
                  onClick={() => void unlockAndRetry()}
                  className="rounded-lg border border-[#E6E6E3] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#1D1D1F] hover:bg-[#F5F5F3]"
                >
                  解锁并重试
                </button>
              </div>
            )}

        <section className="rounded-xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FileSearch className="h-4 w-4 text-[#2563EB]" />
              <h2 className="text-[13.5px] font-semibold text-[#1D1D1F]">
                1. 选择本地历史来源
              </h2>
            </div>
            <div className="flex items-center gap-1.5">
              {(["claude", "codex"] as const).map((entry) => (
                <button
                  key={entry}
                  type="button"
                  disabled={!optIn}
                  onClick={() => {
                    catalogRequestRef.current += 1;
                    scanRequestRef.current += 1;
                    setSource(entry);
                    setCatalog(null);
                    setSelectedTranscriptIds([]);
                    resetScan();
                    setCatalogLoading(false);
                    setScanLoading(false);
                    setImporting(false);
                    setPendingAction(null);
                    setControlTokenRequired(false);
                    setScanNotice(null);
                  }}
                  className={cn(
                    "rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition-colors",
                    source === entry
                      ? "border-[#D4D4D0] bg-[#1D1D1F] text-white"
                      : "border-[#E6E6E3] bg-white text-[#515155] hover:bg-[#F5F5F3]",
                    !optIn && "cursor-not-allowed opacity-50",
                  )}
                >
                  {SOURCE_LABELS[entry]}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <button
              data-testid="onboarding-discover"
              type="button"
              disabled={!optIn || catalogLoading}
              onClick={() => void discover()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E6E6E3] bg-white px-3 py-1.5 text-[12px] font-medium text-[#1D1D1F] transition-colors hover:bg-[#F5F5F3] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {catalogLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FolderGit2 className="h-3.5 w-3.5" />
              )}
              仅发现可选记录（不读取内容）
            </button>
            {scanNotice !== null && (
              <span className="text-[11.5px] text-[#6E6E73]">{scanNotice}</span>
            )}
          </div>
          {catalogError !== null && (
            <p className="mt-2 flex items-center gap-1.5 text-[12px] text-[#B91C1C]">
              <AlertCircle className="h-3.5 w-3.5" />
              {catalogError}
            </p>
          )}

          {catalog !== null && (
            <div className="mt-3 space-y-2" data-testid="onboarding-transcripts">
              {catalog.transcripts.length === 0 ? (
                <p className="text-[12px] text-[#86868B]">
                  没有发现 .jsonl 记录。
                </p>
              ) : (
                catalog.projects.map((project) => {
                  const projectTranscripts = catalog.transcripts.filter(
                    (transcript) => transcript.projectId === project.id,
                  );
                  const projectCapped = projectTranscripts.slice(
                    0,
                    MAX_SCAN_TRANSCRIPTS,
                  );
                  const allSelected = projectCapped.every((transcript) =>
                    selectedTranscriptIds.includes(transcript.id),
                  );
                  return (
                    <div key={project.id} className="rounded-lg border border-[#EFEFEC]">
                      <div className="flex items-center justify-between gap-2 border-b border-[#F2F2EF] bg-[#FAFAF9] px-3 py-1.5">
                        <span className="truncate text-[11.5px] font-semibold text-[#3A3A3D]">
                          {project.label}
                          <span className="ml-1.5 font-normal text-[#9A9AA0]">
                            {project.transcriptCount} 份记录
                          </span>
                        </span>
                        <button
                          type="button"
                          data-project-id={project.id}
                          onClick={() =>
                            setSelectedTranscriptIds((current) => {
                              if (allSelected) {
                                return current.filter(
                                  (id) =>
                                    !projectTranscripts.some(
                                      (transcript) => transcript.id === id,
                                    ),
                                );
                              }
                              const remaining =
                                MAX_SCAN_TRANSCRIPTS - current.length;
                              const additions = projectCapped
                                .map((transcript) => transcript.id)
                                .filter((id) => !current.includes(id))
                                .slice(0, Math.max(0, remaining));
                              if (additions.length < projectTranscripts.length) {
                                setScanNotice(
                                  `最多选择 ${MAX_SCAN_TRANSCRIPTS} 份记录，已截断。`,
                                );
                              }
                              return [...current, ...additions];
                            })
                          }
                          className="shrink-0 text-[10.5px] text-[#6E6E73] underline decoration-[#D4D4D0] underline-offset-2 hover:text-[#1D1D1F]"
                        >
                          {allSelected ? "取消该项目" : "选择该项目"}
                        </button>
                      </div>
                      {projectTranscripts.map((transcript) => (
                        <label
                          key={transcript.id}
                          className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-[12px] hover:bg-[#FCFCFB]"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              data-transcript-id={transcript.id}
                              checked={selectedTranscriptIds.includes(transcript.id)}
                              onChange={() => toggleTranscript(transcript.id)}
                              className="h-3.5 w-3.5"
                            />
                            <span className="min-w-0">
                              <span className="block truncate font-medium text-[#1D1D1F]">
                                {transcript.label}
                              </span>
                              <span className="block truncate text-[11px] text-[#86868B]">
                                {transcript.projectId} · {formatBytes(transcript.sizeBytes)}
                              </span>
                            </span>
                          </span>
                          <span className="shrink-0 font-mono text-[10.5px] text-[#9A9AA0]">
                            {formatDate(transcript.modifiedAt)}
                          </span>
                        </label>
                      ))}
                    </div>
                  );
                })
              )}
              <div className="flex items-center gap-2 pt-1">
                <button
                  data-testid="onboarding-scan"
                  type="button"
                  disabled={scanLoading || selectedTranscriptIds.length === 0}
                  onClick={() => void runScan()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#1D1D1F] px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {scanLoading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  扫描所选记录并脱敏预览
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedTranscriptIds(
                      selectedTranscriptIds.length ===
                        Math.min(
                          catalog.transcripts.length,
                          MAX_SCAN_TRANSCRIPTS,
                        )
                        ? []
                        : catalog.transcripts
                            .map((transcript) => transcript.id)
                            .slice(0, MAX_SCAN_TRANSCRIPTS),
                    )
                  }
                  className="text-[11.5px] text-[#6E6E73] underline decoration-[#D4D4D0] underline-offset-2 hover:text-[#1D1D1F]"
                >
                  {selectedTranscriptIds.length ===
                  Math.min(catalog.transcripts.length, MAX_SCAN_TRANSCRIPTS)
                    ? "清空选择"
                    : "全选"}
                </button>
              </div>
            </div>
          )}
          {scanError !== null && (
            <p className="mt-2 flex items-center gap-1.5 text-[12px] text-[#B91C1C]">
              <AlertCircle className="h-3.5 w-3.5" />
              {scanError}
            </p>
          )}
        </section>

        {scan !== null && (
          <section
            data-testid="onboarding-preview"
            className="rounded-xl border border-[#E8E8E5] bg-white p-5 shadow-2xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-[#059669]" />
                <h2 className="text-[13.5px] font-semibold text-[#1D1D1F]">
                  2. 预览脱敏后的候选 Habits
                </h2>
              </div>
              <span className="text-[11.5px] text-[#6E6E73]">
                {scan.candidates.length} 条候选 · 已解析 {scan.scannedTranscriptCount} 份记录
              </span>
            </div>

            {scan.redactions.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5 rounded-lg border border-[#FDE68A] bg-[#FFFBEB] px-3 py-2 text-[11.5px] text-[#92400E]">
                <ShieldCheck className="h-3.5 w-3.5" />
                已脱敏：
                {scan.redactions.map((entry) => (
                  <span
                    key={entry.kind}
                    className="rounded bg-white/70 px-1.5 py-0.5 font-mono text-[10.5px]"
                  >
                    {entry.kind} ×{entry.count}
                  </span>
                ))}
              </div>
            )}

            <div className="mt-3 space-y-2">
              {scan.candidates.length === 0 ? (
                <p className="text-[12px] text-[#86868B]">
                  没有发现可提炼的长期偏好。Kuro 不会为了导入而编造规则。
                </p>
              ) : (
                scan.candidates.map((candidate) => (
                  <CandidateRow
                    key={candidate.id}
                    candidate={candidate}
                    selected={selectedCandidateIds.includes(candidate.id)}
                    onToggle={() => toggleCandidate(candidate.id)}
                  />
                ))
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button
                data-testid="onboarding-import"
                type="button"
                disabled={importing || selectedCandidateIds.length === 0}
                onClick={() => void runImport()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#1D1D1F] px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {importing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                )}
                将所选 {selectedCandidateIds.length} 条写入 Home Repo
              </button>
              <span className="text-[11.5px] text-[#86868B]">
                每一条都会成为一个独立、可 git revert 的 Habit 提交。
              </span>
            </div>

            {importError !== null && (
              <p className="mt-2 flex items-center gap-1.5 text-[12px] text-[#B91C1C]">
                <AlertCircle className="h-3.5 w-3.5" />
                {importError}
              </p>
            )}

            {importResult !== null && (
              <div
                data-testid="onboarding-import-result"
                className="mt-3 rounded-lg border border-[#BBF7D0] bg-[#F0FDF4] p-3 text-[12px] text-[#166534]"
              >
                <p className="font-medium">
                  已导入 {importResult.habits.length} 条 Habit，创建{" "}
                  {importResult.evolutions.length} 个可回滚提交。
                </p>
                {importResult.evolutions.length > 0 && (
                  <ul className="mt-1 space-y-0.5 font-mono text-[10.5px]">
                    {importResult.evolutions.map((evolution) => (
                      <li key={evolution.id}>
                        {evolution.commitHash.slice(0, 7)} · {evolution.targetPath}
                      </li>
                    ))}
                  </ul>
                )}
                {importResult.rejected.length > 0 && (
                  <ul className="mt-1 space-y-0.5 text-[11px] text-[#92400E]">
                    {importResult.rejected.map((entry) => (
                      <li key={entry.rule}>
                        已跳过：{entry.reason}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </main>
  );
}

function CandidateRow({
  candidate,
  selected,
  onToggle,
}: {
  candidate: HistoryCandidate;
  selected: boolean;
  onToggle: () => void;
}) {
  return (
    <label
      data-candidate-id={candidate.id}
      className={cn(
        "flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors",
        selected
          ? "border-[#D4D4D0] bg-white shadow-2xs"
          : "border-[#EFEFEC] bg-[#FCFCFB] hover:border-[#E4E4E0]",
      )}
    >
      <input
        type="checkbox"
        checked={selected}
        onChange={onToggle}
        className="mt-0.5 h-3.5 w-3.5"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-[12.5px] font-medium text-[#1D1D1F]">
          {candidate.title}
        </span>
        <span className="mt-0.5 block text-[12px] leading-relaxed text-[#515155]">
          {candidate.rule}
        </span>
        <span className="mt-1 block truncate font-mono text-[10.5px] text-[#9A9AA0]">
          {candidate.source} · {candidate.projectId} · {candidate.transcriptId} · ×
          {candidate.occurrences}
        </span>
      </span>
    </label>
  );
}

function describeOnboardingError(cause: unknown): string {
  if (cause instanceof KuroApiError) {
    if (cause.code === "history_scan_disabled") {
      return "本地历史扫描在当前 Daemon 上被关闭了。";
    }
    if (cause.code === "history_root_unavailable") {
      return "没有找到这个来源的本地目录（例如 ~/.claude/projects）。";
    }
    if (cause.code === "history_selection_required") {
      return "请至少选择一份记录再扫描；Kuro 不会自动选择。";
    }
    if (cause.code === "history_transcript_not_allowed") {
      return "所选记录不在允许的本地目录内，Kuro 已拒绝读取。";
    }
    if (cause.code === "history_import_rejected") {
      return cause.message;
    }
    if (cause.code === "habit_exists") {
      return "这条偏好已经是一个 Habit 了，不会重复导入。";
    }
    return `${cause.code} (${cause.status}): ${cause.message}`;
  }
  return cause instanceof Error ? cause.message : String(cause);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleDateString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
  });
}
