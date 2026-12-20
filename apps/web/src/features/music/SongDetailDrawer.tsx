import { CardGrid } from "../../design-system/index.ts";
import { ActionBar, Stack, Alert, AudioPlayer, Button, Card, Dialog, DrawerSection, HumanOnly, MediaFrame, PipelineView, defaultPipelineStage, Loading, StatusChip, Turntable, VideoPlayer, useConfirm } from "../../design-system/index.ts";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { pipelineJobCounts } from "@acp/contract/pipeline/ci";
import { materialDownloadUrl, materialPosterUrl } from "../../runtime-api.ts";
import { MediaInfoBadge } from "../../MediaInfoBadge.tsx";
import { MusicSongLinks, type MusicShowcaseStatus } from "./MusicSongLinks.tsx";
import { LazySuspense } from "../../lazy-recovery.tsx";
const SongVersionCompare = React.lazy(() => import("./SongVersionCompare.tsx").then(module => ({ default: module.SongVersionCompare })));
import { ProductionBlock } from "./ProductionBlock.tsx";
import { RejectForm } from "./RejectForm.tsx";
const MvPipelinePanel = React.lazy(() => import("../mv/index.ts").then(module => ({ default: module.MvPipelinePanel })));
import "../mv/mv-panel.css";
import { LowConfidenceLinesBlock, NextStepBlock, NodeRecoveryBlock, PlatformRowsBlock, ReleaseCardBlock, Yue2LicenseBlock } from "./ReleaseSideBlocks.tsx";
import { ExecutionProgressTasks } from '../tasks/ExecutionProgress.tsx';
import { ProjectTasks } from '../tasks/ProjectTasks.tsx';
import { FreezeView } from './FreezeView.tsx';
import {
  decisionErrorText,
  type ConfirmPlatformBody,
  musicPipelineErrorMessage,
  type PipelineAcceptance,
  type PipelineDualConsensus,
  type PipelineDualItem,
  type PipelineHeard,
  type PipelineMVConfirmation,
  type PipelineProduction,
  type PipelineRejectReason,
  type PipelineSongDetail,
  type PipelineYue2LicenseCurrent,
} from "./music-pipeline-client.ts";
import { finalizeGate, formatMatchRate, PRONUNCIATION_BAR, rejectReasonLabels, rejectReasonsError, toggleRejectReason } from "./production-model.ts";
import {
  buildHeard,
  coveragePercent,
  coverageRatio,
  formatClock,
  ListeningTracker,
  type ListenWindow,
} from "./listening-coverage.ts";
import {
  alignmentLines, coverChoiceBody, coverRequired, finalizeOutcomeMessage, initialCoverChoice, lyricsApprovalNotice, lyricsAttentionLines, mvDescription, releaseChoiceSummary, selectNotice, sleeveCoverMaterialId,
  type AuthorizeOutcome, type ConfirmFn, type FinalizeOutcome,
} from "./pipeline-actions.ts";
import {
  formatPipelineTime,
  lyricsVerdictLabel,
  noteText,
  orderedStages,
  verdictLabel,
  verdictTone,
} from "./stage-model.ts";

/** Listening progress survives closing/reopening the drawer for the same candidate within this page session. */
const trackers = new Map<string, ListeningTracker>();
function trackerFor(key: string): ListeningTracker {
  let tracker = trackers.get(key);
  if (!tracker) { tracker = new ListeningTracker(); trackers.set(key, tracker); }
  return tracker;
}

type Tone = "ok" | "warn" | "danger";
const VERSION_KIND_LABEL: Record<string, string> = { native: "原始渲染", derived_master: "后期母带", other: "其他" };
/** The chip tone of a verdict word (通过 / 否决 / 其他 / 暂无). */
const VERDICT_CHIP = { ok: "done", bad: "fail", warn: "decide", none: "neutral" } as const;

export interface SongDetailDrawerProps {
  songTitle: string;
  detail: PipelineSongDetail | null;
  error: string | null;
  onClose: () => void;
  onRefresh?: () => Promise<void>;
  initialStageId?: string | null;
  /** 确认定稿: saves the bound cover/approval, then atomically selects and finalizes (pipeline-actions confirmFinalize). */
  onConfirmFinalize: (detail: PipelineSongDetail, heard: PipelineHeard, confirm: ConfirmFn, cover: string | null) => Promise<FinalizeOutcome>;
  /** 不认可: records a reject with its reasons (at least one) and an optional sentence; the Runtime opens the next round from it. */
  onReject: (detail: PipelineSongDetail, heard: PipelineHeard, reasons: readonly PipelineRejectReason[], notes: string) => Promise<PipelineAcceptance>;
  /** 授权发行 of the package the release precheck passed. Optional: without it the package is shown but cannot be authorized. */
  onAuthorizeRelease?: (detail: PipelineSongDetail, confirm: ConfirmFn) => Promise<AuthorizeOutcome>;
  onConfirmPlatform?: (body: ConfirmPlatformBody) => Promise<void>;
  /** Called after one of the user's MV decisions (确认分镜 / 确认样片 / 确认 MV / 勾选短视频) was recorded in the MV panel, so the page reloads the song. */
  onMvChanged?: () => void;
  /** The song's production view (round, renders used, pronunciation checks, hand-over). Absent / null: the drawer works as before, without that block. */
  production?: PipelineProduction | null;
  /** Why the production view could not be read (shown inside its block); null when it was read or the Runtime has no such view. */
  productionError?: string | null;
  /** The newest YuE2 license with its text (read from GET /music/licenses/yue2) and why it could not be read. Absent: the license block shows the summary only. */
  yue2License?: PipelineYue2LicenseCurrent | null;
  yue2Error?: string | null;
  /** 确认 the YuE2 license shown (the user's one-time confirmation; the page sends the license id and the text sha256 it displayed). Optional: without it the terms are shown but cannot be confirmed. */
  onConfirmYue2License?: (current: PipelineYue2LicenseCurrent) => Promise<void>;
}

type ConfirmScope = "decision" | "release" | "mv";
/** The title of the confirmation dialog of each user decision. */
const CONFIRM_TITLE: Record<ConfirmScope, string> = { decision: "确认定稿", release: "确认授权发行", mv: "确认 MV" };

export function SongDetailDrawer({ songTitle, detail, error, onClose, onRefresh, initialStageId = null, onConfirmFinalize, onReject, onAuthorizeRelease, onMvChanged, production = null, productionError = null,
  yue2License = null, yue2Error = null, onConfirmYue2License, onConfirmPlatform }: SongDetailDrawerProps): JSX.Element {
  const askConfirm = useConfirm();
  const candidate = detail?.candidate ?? null;
  const candidateVersion = detail?.versions.find(version => version.version_id === candidate?.version_id)?.version;
  const candidateKey = candidate ? `${candidate.material_id}:${candidate.sha256}` : "";
  const tracker = useMemo(() => trackerFor(candidateKey), [candidateKey]);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [mediaDuration, setMediaDuration] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [windows, setWindows] = useState<ListenWindow[]>(() => tracker.windows());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; tone: Tone } | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectNotes, setRejectNotes] = useState("");
  const [rejectReasons, setRejectReasons] = useState<PipelineRejectReason[]>([]);
  const [recordsOpen, setRecordsOpen] = useState(false);
  // One listening session: the cover picked on this card (seeded from the saved choice of these exact bytes), saved by 确认定稿.
  const [cover, setCover] = useState<string | null>(() => detail ? initialCoverChoice(detail) : null);
  const savedChoiceId = detail?.release_choice?.choice_id ?? null;
  const [authBusy, setAuthBusy] = useState(false);
  const [authResult, setAuthResult] = useState<{ text: string; tone: Tone } | null>(null);
  const [yue2Busy, setYue2Busy] = useState(false);
  const [yue2Result, setYue2Result] = useState<{ text: string; tone: Tone } | null>(null);
  const [selectedStage, setSelectedStage] = useState({ songId: detail?.song_id, id: initialStageId });
  const selectedStageId = selectedStage.songId === detail?.song_id ? selectedStage.id : initialStageId;
  const setSelectedStageId = (id: string | null) => setSelectedStage({ songId: detail?.song_id, id });
  const currentStageId = defaultPipelineStage(detail ? orderedStages(detail.stages) : []);
  const shownStageId = detail?.stages.some(stage => stage.id === selectedStageId) ? selectedStageId : currentStageId;
  useEffect(() => setSelectedStageId(currentStageId), [detail?.song_id, currentStageId]);
  const [visitedStages, setVisitedStages] = useState<{ songId: string; ids: string[] } | null>(null);
  const stageVisited = (id: string) => shownStageId === id || visitedStages !== null && visitedStages.songId === detail?.song_id && visitedStages.ids.includes(id);
  useEffect(() => {
    if (!detail || shownStageId !== "mastering" && shownStageId !== "mv_confirm") return;
    setVisitedStages(previous => previous?.songId === detail.song_id
      ? previous.ids.includes(shownStageId) ? previous : { ...previous, ids: [...previous.ids, shownStageId] }
      : { songId: detail.song_id, ids: [shownStageId] });
  }, [detail?.song_id, shownStageId]);
  useEffect(() => {
    document.querySelectorAll<HTMLMediaElement>('.ds-dialog.is-large .ds-dialog-body [hidden] audio, .ds-dialog.is-large .ds-dialog-body [hidden] video')
      .forEach(media => media.pause());
  }, [shownStageId]);

  const focusStage = (stageId: string, jobId?: string) => {
    const license = stageId === "release_package" && (jobId?.includes("license") || detail?.yue2_license?.applies && detail.yue2_license.state !== "confirmed");
    const targetStage = stageId;
    const id = targetStage === "release_authorized" ? "mp-authorize-title" : targetStage === "music_distribution" ? "mp-platforms-title" : license ? "mp-yue2-title"
      : targetStage === "user_final" ? "mp-decision-title" : targetStage === "release_package" ? "mp-release-title" : targetStage === "mv_confirm" ? "mp-mv-flow-title" : "mp-pipeline-title";
    setSelectedStageId(targetStage);
    requestAnimationFrame(() => {
      const target = document.getElementById(id);
      if (target) { target.tabIndex = -1; target.scrollIntoView({ block: "nearest" }); target.focus({ preventScroll: true }); }
    });
  };
  useEffect(() => {
    if (!initialStageId || !detail) return;
    const stage = detail.stages.find(item => item.id === initialStageId);
    if (!stage) return;
    setSelectedStageId(stage.id);
    focusStage(stage.id, stage.jobs?.find(job => job.state === "waiting_user")?.id);
  }, [initialStageId, detail?.song_id]);

  // One entry per MV aspect (9:16 and 16:9 are separate MVs); the showcase never lists the -clean file.
  const [showcase, setShowcase] = useState<{ songId: string; status: MusicShowcaseStatus; item: { song_id: string; title: string; mv_path?: string; mvs?: Array<{ aspect: string | null; label: string; path: string }>; cover_3000?: string } | null } | null>(null);
  const showcaseItem = showcase?.songId === detail?.song_id ? showcase?.item : null;
  const showcaseStatus = showcase?.songId === detail?.song_id ? showcase?.status ?? 'loading' : 'loading';

  useEffect(() => {
    const songId = detail?.song_id;
    if (!songId) {
      setShowcase(null);
      return;
    }
    const abort = new AbortController();
    setShowcase({ songId, status: 'loading', item: null });
    fetch('/showcase/catalog.json', { signal: abort.signal }).then(async response => {
      if (!response.ok) throw new Error('showcase unavailable');
      const data = await response.json();
      if (!Array.isArray(data?.songs)) throw new Error('invalid catalogue');
      const item = data.songs.find((song: { song_id: string }) => song.song_id === songId) ?? null;
      if (!abort.signal.aborted) setShowcase({ songId, status: item ? 'found' : 'missing', item });
    }).catch(() => {
      if (!abort.signal.aborted) setShowcase({ songId, status: 'error', item: null });
    });
    return () => abort.abort();
  }, [detail?.song_id]);

  useEffect(() => {
    setWindows(tracker.windows());
    setMediaDuration(null);
    setPlaying(false);
    setResult(null);
    setRejectOpen(false);
    setRejectReasons([]);
  }, [tracker]);
  // A new candidate or a newly saved choice re-seeds the cover pick from the saved record.
  useEffect(() => {
    if (detail) setCover(initialCoverChoice(detail));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidateKey, savedChoiceId]);

  // Stop counting when the player unmounts. Esc and the close button belong to the shared Dialog; an open confirmation dialog takes Esc first.
  useEffect(() => {
    const audio = audioRef.current;
    return () => tracker.stop(audio ? audio.currentTime : Number.NaN);
  }, [tracker]);

  const duration = candidate?.duration_sec && candidate.duration_sec > 0 ? candidate.duration_sec : mediaDuration;
  const ratio = coverageRatio(windows, duration);
  const sync = () => setWindows(tracker.windows());
  // 确认定稿 is on only for the version handed to the user (a version at the pronunciation bar, or the best of 3); other songs keep the old flow.
  const gate = finalizeGate(production, candidate?.version_id ?? null);
  const versionLabels = useMemo(() => new Map((detail?.versions ?? []).map((version) => [version.version_id, `v${version.version}`] as const)), [detail?.versions]);

  // The soft confirmations ("仍要定稿吗") are ds confirmation dialogs; the flows in pipeline-actions only see a plain (message, labels) => Promise<boolean>.
  const confirmIn = useCallback((scope: ConfirmScope): ConfirmFn => (message, labels) => askConfirm({
    title: CONFIRM_TITLE[scope], message, cancelLabel: labels?.cancel ?? "继续试听", confirmLabel: labels?.ok ?? "仍然定稿",
  }), [askConfirm]);

  const seekTo = (seconds: number | null) => {
    const audio = audioRef.current;
    if (!audio || seconds === null) return;
    audio.currentTime = Math.max(0, seconds);
    void audio.play().catch(() => undefined);
  };

  const currentHeard = (): PipelineHeard => {
    if (!duration) throw new Error("音频时长还没加载出来，请先点播放再操作");
    return buildHeard(tracker.windows(duration), duration);
  };

  const handleConfirmFinalize = async () => {
    if (!detail || busy || !gate.allowed) return;
    setResult(null);
    try { coverChoiceBody(detail, cover); } catch (err) { setResult({ text: musicPipelineErrorMessage(err), tone: "warn" }); return; }
    setBusy(true);
    try {
      const outcome = await onConfirmFinalize(detail, currentHeard(), confirmIn("decision"), cover);
      setResult(finalizeOutcomeMessage(outcome));
    } catch (err) {
      setResult({ text: decisionErrorText("确认定稿没有完成", err), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  const handleAuthorize = async () => {
    if (!detail || !onAuthorizeRelease || authBusy) return;
    setAuthResult(null);
    setAuthBusy(true);
    try {
      const outcome = await onAuthorizeRelease(detail, confirmIn("release"));
      if (outcome.status === "authorized") setAuthResult({ text: `已授权发行（${outcome.authorization.release_slug}）`, tone: "ok" });
    } catch (err) {
      setAuthResult({ text: decisionErrorText("授权发行没有记录成功", err), tone: "danger" });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleConfirmYue2 = async () => {
    if (!onConfirmYue2License || !yue2License || yue2Busy) return;
    setYue2Result(null);
    setYue2Busy(true);
    try {
      await onConfirmYue2License(yue2License);
      setYue2Result({ text: "已确认 YuE2 许可", tone: "ok" });
    } catch (err) {
      setYue2Result({ text: decisionErrorText("确认 YuE2 许可没有记录成功", err), tone: "danger" });
    } finally {
      setYue2Busy(false);
    }
  };

  const handleReject = async () => {
    if (!detail || busy) return;
    const missing = rejectReasonsError(rejectReasons);
    if (missing) { setResult({ text: missing, tone: "warn" }); return; }
    setResult(null);
    setBusy(true);
    try {
      await onReject(detail, currentHeard(), rejectReasons, rejectNotes);
      setRejectOpen(false);
      setRejectNotes("");
      setRejectReasons([]);
      setResult({ text: "已记录不认可，新一轮已开启", tone: "ok" });
    } catch (err) {
      setResult({ text: decisionErrorText("不认可没有记录成功", err), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  const selectInfo = detail ? selectNotice(detail) : null;
  const finalizedHere = Boolean(detail?.finalization && candidate && detail.finalization.version_id === candidate.version_id);
  // `cover` is a cover candidate id; the sleeve needs the candidate's real material (a bare "a" would request /materials/a/poster and 404).
  const sleeveMaterialId = sleeveCoverMaterialId(detail, cover);
  const sleeveCover = sleeveMaterialId ? materialPosterUrl(sleeveMaterialId)
    : showcaseItem?.cover_3000 ? `/showcase/${showcaseItem.cover_3000.replace(/^\.\//, "")}` : null;
  const listening = detail?.model_listening ?? null;
  const modelReviewSkipped = detail?.stages.find((stage) => stage.id === "model_listening")?.state === "skipped";
  const lyricsAttention = detail ? lyricsAttentionLines(detail) : [];
  const lyricsNotice = detail ? lyricsApprovalNotice(detail) : null;
  const openLines = detail ? alignmentLines(detail) : [];
  const lyricsTone = detail?.lyrics_report?.verdict === "pass" ? "ok" : detail?.lyrics_report?.verdict === "failed" ? "bad" : detail?.lyrics_report ? "warn" : "none";

  // The user's decision buttons live in the fixed foot of the drawer, next to the "only you" note; their explanations stay in the 「你的决定」 section.
  const decisionActions = !detail || !candidate || finalizedHere || rejectOpen ? null : (
    <>
      <p className="ds-hint">已听 {coveragePercent(ratio)}%，提交时会一并记录{coverRequired(detail) ? "；所选封面随确认定稿一起保存" : ""}{lyricsNotice ? `；${lyricsNotice}` : ""}</p>
      <div className="mp-foot-row">
        {gate.matchRate !== null && (
          <StatusChip tone={gate.matchRate >= PRONUNCIATION_BAR ? "done" : "decide"} title="本机语音识别算出的歌词发音匹配率">
            发音匹配 {formatMatchRate(gate.matchRate)}{gate.badge ? `（${gate.badge}）` : ""}
          </StatusChip>
        )}
        <HumanOnly />
        <Button disabled={busy} onClick={() => { setResult(null); setRejectOpen(true); }}>不认可</Button>
        <Button variant="primary" icon="check" busy={busy} disabled={!gate.allowed} title={gate.reason ?? undefined} onClick={() => void handleConfirmFinalize()}>
          {busy ? "正在提交…" : lyricsNotice ? "确认定稿（含歌词行）" : "确认定稿"}
        </Button>
      </div>
    </>
  );
  const foot = result || decisionActions ? (
    <div className="mp-foot">
      {result && <Alert tone={result.tone} role="status">{result.text}</Alert>}
      {decisionActions}
    </div>
  ) : undefined;

  const shownTitle = detail?.title ?? songTitle;
  const deck = candidate || sleeveCover ? (
    <>
      <Turntable playing={playing}>{sleeveCover ? <SleeveArt key={sleeveCover} src={sleeveCover} /> : null}</Turntable>
      <div className="mp-deck-text">
        <h2 className="mp-deck-title" title={shownTitle}>{shownTitle}</h2>
        <div className="mp-deck-meta ds-hint" aria-label="关键进展">
          <span>当前进展：{detail?.stages.find(stage => stage.id === currentStageId)?.label ?? "读取中"}</span>
          {detail?.finalization && <StatusChip tone="done">已定稿</StatusChip>}
          {detail?.release_authorization && <StatusChip tone="done">已授权发行</StatusChip>}
        </div>
        {candidate ? <>
          <div className="mp-deck-meta ds-hint">
            <span title={candidate.version_id}>{candidateVersion ? `版本 ${candidateVersion}` : "当前版本"}</span>
            <span>{candidate.audio_role === "master" ? "母带" : "交付音频"}</span>
            {duration ? <span className="ds-num">时长 {formatClock(duration)}</span> : null}
          </div>
          <AudioPlayer
            key={candidateKey}
            ref={audioRef}
            className="mp-audio"
            preload="metadata"
            aria-label="候选音频试听"
            src={materialDownloadUrl(candidate.material_id)}
            onLoadedMetadata={(event) => { const d = event.currentTarget.duration; setMediaDuration(Number.isFinite(d) && d > 0 ? d : null); }}
            onPlay={(event) => { tracker.play(event.currentTarget.currentTime); sync(); }}
            onPlaying={() => setPlaying(true)}
            onWaiting={() => setPlaying(false)}
            onError={() => setPlaying(false)}
            onTimeUpdate={(event) => { const a = event.currentTarget; tracker.timeUpdate(a.currentTime, !a.paused && !a.seeking); sync(); }}
            onSeeking={() => { tracker.seeking(); sync(); }}
            onSeeked={(event) => { const a = event.currentTarget; tracker.seeked(a.currentTime, !a.paused); }}
            onPause={(event) => { setPlaying(false); tracker.stop(event.currentTarget.currentTime); sync(); }}
            onEnded={(event) => { setPlaying(false); const a = event.currentTarget; tracker.stop(Number.isFinite(a.duration) ? a.duration : a.currentTime); sync(); }}
          />
          <div className="mp-coverage">
            <div className="mp-coverage-track" aria-hidden="true">
              {duration ? windows.map(([start, end]) => (
                <span key={`${start}-${end}`} style={{ left: `${(start / duration) * 100}%`, width: `${((end - start) / duration) * 100}%` }} />
              )) : null}
            </div>
            <span className={`mp-coverage-label ds-num ${ratio >= 1 ? "is-full" : ""}`}>已听 {coveragePercent(ratio)}%</span>
          </div>
        </> : <p className="ds-hint">暂无候选音频，流水线产出后再来试听</p>}
      </div>
    </>
  ) : null;

  return (
    <Dialog
      size="large"
      closeOnOverlay={!rejectOpen}
      open
      static={typeof document === "undefined"}
      onClose={onClose}
      aria-label={`歌曲详情：${songTitle}`}
      closeLabel="关闭详情"
      title={shownTitle}
      head={deck ?? undefined}
      footer={shownStageId === "user_final" ? foot : undefined}
    >
      {error && <DrawerSection><Alert tone="danger">{error}</Alert></DrawerSection>}
      {!detail && !error && <DrawerSection><p className="ds-hint">正在读取歌曲详情…</p></DrawerSection>}

      {detail && <>
        <div aria-label="公共信息">
        <DrawerSection>
          <MusicSongLinks songId={detail.song_id} status={showcaseStatus} />
          <a href={`/evaluations?work=${encodeURIComponent(shownTitle)}`}>查看发布评测</a>
        </DrawerSection>
        <NextStepBlock detail={detail} production={production} />
        <ExecutionProgressTasks key={detail.project_id} projectId={detail.project_id}/>
          <details className="mp-fold" onToggle={event => setRecordsOpen(event.currentTarget.open)}>
            <summary>作品任务与确认记录</summary>
        <DrawerSection aria-label="作品任务" className="mp-tasks">{recordsOpen && <ProjectTasks key={detail.project_id} projectId={detail.project_id} />}</DrawerSection>
        {/* -------- 确认记录 -------- */}
        <DrawerSection aria-labelledby="mp-history-title" title={<span id="mp-history-title">确认记录</span>}>
          {detail.acceptances.length ? (
            <ul className="mp-rows">
              {[...detail.acceptances].reverse().map((item) => (
                <li key={item.acceptance_id} className="mp-row">
                  <StatusChip tone={item.decision === "approve" ? "done" : "fail"}>{item.decision === "approve" ? "认可" : "不认可"}</StatusChip>
                  <span className="ds-hint">{formatPipelineTime(item.created_at)} · 已听 {coveragePercent(item.heard.coverage_ratio)}%{item.version_id ? ` · 版本 ${item.version_id}` : ""}</span>
                  {item.decision === "reject" && item.reasons?.length ? <span className="ds-hint">原因：{rejectReasonLabels(item.reasons)}</span> : null}
                  {item.notes && <span className="mp-row-note">{item.notes}</span>}
                </li>
              ))}
            </ul>
          ) : <p className="ds-hint">这个版本还没有确认记录</p>}
        </DrawerSection>

          </details>
        </div>
        <DrawerSection aria-labelledby="mp-pipeline-title" title={<span id="mp-pipeline-title">制作流水线</span>}
          aside={<NodeRecoveryBlock key={`${detail.song_id}:${shownStageId}`} detail={detail} stageId={shownStageId} onRefresh={onRefresh} />}>
          <PipelineView aria-label={`${detail.title}制作流水线`} stages={orderedStages(detail.stages).map(stage => ({ ...stage, jobs: stage.jobs ?? [], counts: stage.counts ?? pipelineJobCounts(stage.jobs ?? []) }))}
            selectedStageId={shownStageId} onSelectStage={setSelectedStageId}
            renderAction={(job, stage) => job.action?.kind === "user_button" ? <Button variant="primary" size="sm" onClick={() => focusStage(stage.id, job.id)}>查看待审内容</Button> : null}
            evidenceHref={evidence => materialDownloadUrl(evidence.material_id)}>
            <div hidden={shownStageId !== "creative_preflight"}>
        <FreezeView freeze={production?.freeze ?? null} inDrawer />
            </div>
            <div hidden={shownStageId !== "generation"}>
        {/* -------- 本轮制作：轮次、用量、本机发音检查、交给你的版本 -------- */}
        <ProductionBlock production={production} error={productionError} title={detail.title} versionLabels={versionLabels} />

        {detail.versions.length > 0 && (
          <DrawerSection aria-labelledby="mp-versions-title" title={<span id="mp-versions-title">版本</span>}>
            <ul className="mp-rows">
              {detail.versions.map((version) => (
                <li key={version.version_id} className={`mp-row${candidate?.version_id === version.version_id ? " is-current" : ""}`}>
                  <strong>v{version.version}</strong>
                  <span className="ds-hint">{VERSION_KIND_LABEL[version.kind] ?? version.kind}</span>
                  <span className="ds-hint">{formatPipelineTime(version.created_at)}</span>
                  {candidate?.version_id === version.version_id && <StatusChip tone="run">当前候选</StatusChip>}
                </li>
              ))}
            </ul>
          </DrawerSection>
        )}
            </div>
            <div hidden={shownStageId !== "mastering"}>
        {stageVisited("mastering") && <LazySuspense fallback={<Loading label="正在读取版本对比…" />}>
          <SongVersionCompare songId={detail.song_id} active={shownStageId === "mastering"} refreshKey={detail.updated_at} />
        </LazySuspense>}
            </div>
            <div hidden={shownStageId !== "model_listening"}>
        {/* -------- 模型听审要点 -------- */}
        <DrawerSection aria-labelledby="mp-model-title" title={<span id="mp-model-title">模型听审要点</span>}>
          <Stack className="mp-stack">
            {modelReviewSkipped && <p className="ds-hint">可选模型检查未执行；不代表审核通过</p>}
            {listening ? <>
              <div className="mp-kv">
                <span className="ds-hint">整曲判定</span>
                <StatusChip tone={VERDICT_CHIP[verdictTone(listening.verdict)]}>{verdictLabel(listening.verdict)}</StatusChip>
              </div>
              {listening.low_dimensions.some((item) => item.dimensions.length > 0) && (
                <div className="mp-kv is-top"><span className="ds-hint">低分维度</span><span className="mp-inline">{listening.low_dimensions.flatMap((item) => item.dimensions.map((name) => ({ track: item.track_id, name }))).map((item, index) => <StatusChip key={index} tone="neutral" title={item.track}>{item.name}</StatusChip>)}</span></div>
              )}
              {listening.dual_consensus && <DualConsensusBlock consensus={listening.dual_consensus} canSeek={Boolean(candidate)} onSeek={seekTo} />}
              {listening.blocking_gaps.length > 0 && (
                <Alert tone="danger" title="阻断项"><ul className="mp-plain">{listening.blocking_gaps.map((item, index) => <li key={index}>{noteText(item)}</li>)}</ul></Alert>
              )}
              {listening.warnings.length > 0 && (
                <Alert tone="warn" title="提醒"><ul className="mp-plain">{listening.warnings.map((item, index) => <li key={index}>{noteText(item)}</li>)}</ul></Alert>
              )}
              {listening.attention.length > 0 && (
                <div>
                  <div className="ds-label">需留意的句子</div>
                  <ul className="mp-lines">
                    {listening.attention.map((line, index) => (
                      <li key={index}>
                        <Button size="sm" className="mp-time-link" disabled={line.start === null || !candidate} onClick={() => seekTo(line.start)} title={line.start === null ? "没有时间信息" : "跳到这一句"}>
                          {formatClock(line.start)}
                        </Button>
                        <span>{line.text || (line.line !== null ? `第 ${line.line} 句` : "")}</span>
                        {line.cues.length > 0 && <span className="mp-heard">{line.cues.join("、")}</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </> : !modelReviewSkipped && <p className="ds-hint">暂无模型听审记录；未审核不表示通过</p>}
          </Stack>
        </DrawerSection>

        {/* -------- 歌词核验 -------- */}
        <DrawerSection aria-label="歌词核验">
          <div className="mp-kv">
            <span className="ds-hint">歌词核验</span>
            <StatusChip tone={VERDICT_CHIP[lyricsTone]}>{lyricsVerdictLabel(detail.lyrics_report?.verdict)}</StatusChip>
            {detail.lyrics_report && !detail.lyrics_report.bound_to_candidate && <span className="ds-hint">（报告不是针对当前候选生成的，仅供参考）</span>}
          </div>
          {/* 歌词规则 v3：整句重复唱（如多唱一遍副歌）属于编曲偏差，不计入错误率，只作提示 */}
          {(detail.lyrics_report?.structural_repeats?.length ?? 0) > 0 && (
            <p className="ds-hint" role="note">
              提示：演唱多唱了 {detail.lyrics_report!.structural_repeats!.length} 处完整歌词（{detail.lyrics_report!.structural_repeats!.map((repeat) => `「${repeat.heard}」`).join("、")}），属于结构性重复，不计入错误率，也不改变判定。
            </p>
          )}
        </DrawerSection>

            </div>
            <div hidden={shownStageId !== "user_final"}>
        {/* -------- 试听（唱机、播放器和已听进度在抽屉顶部的 deck 里） -------- */}
        <DrawerSection aria-labelledby="mp-listen-title" title={<span id="mp-listen-title">试听候选</span>}>
          {candidate ? <Stack className="mp-stack">
            {detail.selection && <SelectionBasis selection={detail.selection} />}
            {coverRequired(detail) && <CoverChoiceBlock detail={detail} cover={cover} onCover={setCover} busy={busy || finalizedHere} />}
            {openLines.length > 0 && <AutoAlignmentNote count={openLines.length} />}
            <LowConfidenceLinesBlock detail={detail} canSeek={Boolean(candidate)} onSeek={seekTo} />
            {!detail.selection && !coverRequired(detail) && openLines.length === 0 && detail.lyrics_alignment_review?.state !== "auto_aligned_unreviewed" && (
              <p className="ds-hint">在上方的唱机里试听；已听进度会随确认一起记录。</p>
            )}
          </Stack> : <p className="ds-hint">暂无候选音频，流水线产出后再来试听</p>}
        </DrawerSection>

        {/* -------- 歌词需你判断（歌词规则 v2/v3：[听不清] 按错计入，未超上限时交给你听） -------- */}
        {lyricsAttention.length > 0 && (
          <DrawerSection aria-labelledby="mp-lyrics-attention-title" title={<span id="mp-lyrics-attention-title">歌词需你判断</span>}>
            <Stack className="mp-stack">
              <p className="ds-hint">{lyricsAttention.some((line) => line.consensus)
                ? `Gemini 与 Qwen 各自盲听：${lyricsAttention.filter((line) => line.consensus === "agreed").length} 行两模型一致没听清（仍在上限内），${lyricsAttention.filter((line) => line.consensus === "disputed").length} 项复核后仍未达成共识（不是最终结论）。请点时间跳到那一句，自己听后决定认可或不认可。`
                : `模型有 ${lyricsAttention.length} 行没听清（已按错误计入错误率，仍在上限内）。请点时间跳到那一句，自己听后决定认可或不认可。`}</p>
              <ul className="mp-lines">
                {lyricsAttention.map((line) => (
                  <li key={line.line_id}>
                    <Button size="sm" className="mp-time-link" disabled={line.start === null || !candidate}
                      onClick={() => seekTo(line.start)} title={line.start === null ? "没有时间信息" : "跳到这一句"}>
                      {line.start === null ? "时间未知" : `${formatClock(line.start)}–${formatClock(line.end ?? line.start)}`}
                    </Button>
                    <span title="冻结歌词">应为：{line.expected}</span>
                    {line.consensus === "disputed" && <StatusChip tone="decide">未达成共识</StatusChip>}
                    {line.consensus === "agreed" && <StatusChip tone="done">两模型一致</StatusChip>}
                    {line.heard_by
                      ? <><span className="mp-heard" title="Gemini 听到的">Gemini：{line.heard_by.gemini || "（未听到）"}</span><span className="mp-heard" title="Qwen 听到的">Qwen：{line.heard_by.qwen || "（未听到）"}</span></>
                      : <span className="mp-heard" title="模型听到的（[听不清] 处已略去）">听到：{line.heard || "（未听到）"}</span>}
                  </li>
                ))}
              </ul>
            </Stack>
          </DrawerSection>
        )}

        {/* -------- 你的决定（按钮在抽屉底部） -------- */}
        <DrawerSection aria-labelledby="mp-decision-title" title={<span id="mp-decision-title">你的决定</span>}>
          <Stack className="mp-stack">
            {finalizedHere ? (
              <Alert tone="ok">这个版本已定稿</Alert>
            ) : candidate ? <>
              {!detail.finalize_request && (
                <Alert tone="warn">现在只能记录认可，暂不能定稿{detail.finalize_request_reason ? `：${detail.finalize_request_reason}` : ""}</Alert>
              )}
              {selectInfo && (
                <Alert tone={selectInfo.replaces ? "warn" : "info"} role="note" aria-label="确认定稿的选定说明">{selectInfo.text}</Alert>
              )}
              {!gate.allowed && gate.reason && (
                <Alert tone="warn" role="note" aria-label="暂不能定稿的原因">{gate.reason}</Alert>
              )}
              {rejectOpen && (
                <RejectForm reasons={rejectReasons} note={rejectNotes} busy={busy} onToggle={(reason) => setRejectReasons((current) => toggleRejectReason(current, reason))}
                  onNote={setRejectNotes} onCancel={() => setRejectOpen(false)} onSubmit={() => void handleReject()} />
              )}
            </> : <p className="ds-hint">没有候选音频时不能确认定稿或不认可</p>}
          </Stack>
        </DrawerSection>

        {detail.finalization && <>
          <DrawerSection aria-labelledby="mp-final-title" title={<span id="mp-final-title">定稿信息</span>}>
            <Stack className="mp-stack">
              <dl className="mp-dl">
                <dt>定稿版本</dt><dd>{detail.finalization.version_id}</dd>
                <dt>定稿时间</dt><dd>{formatPipelineTime(detail.finalization.accepted_at)}</dd>
                <dt>确认方式</dt><dd>{detail.finalization.reviewer === 'user-codex-conversation' ? '用户对话授权' : detail.finalization.kind === "human" ? "本人试听确认" : detail.finalization.kind || "—"}</dd>
                {detail.finalization.reviewer && <><dt>确认人</dt><dd>{detail.finalization.reviewer}</dd></>}
                {detail.finalization.human_acceptance_id && <><dt>确认记录</dt><dd className="ds-mono">{detail.finalization.human_acceptance_id}</dd></>}
                {detail.finalization.reason && <><dt>依据</dt><dd>{detail.finalization.reason}</dd></>}
              </dl>
            </Stack>
          </DrawerSection>
        </>}
            </div>
            <div hidden={shownStageId !== "release_package"}>
        <Yue2LicenseBlock summary={detail.yue2_license} current={yue2License} error={yue2Error} busy={yue2Busy} result={yue2Result}
          onConfirm={onConfirmYue2License && yue2License ? () => void handleConfirmYue2() : undefined} />
        {detail.finalization && <>
          <DrawerSection aria-labelledby="mp-release-title" title={<span id="mp-release-title">发行预检</span>}>
            <Stack className="mp-stack">
              {detail.release ? <>
                <Alert tone={detail.release.release_ready === true ? "ok" : "warn"}>
                  <span className="mp-inline">
                    {detail.release.release_ready === true ? "发行预检通过" : detail.release.release_ready === null ? "发行预检结果未定" : `发行预检未通过，缺 ${detail.release.findings.length} 项`}
                    {detail.release.updated_at && <span className="ds-hint">{formatPipelineTime(detail.release.updated_at)}</span>}
                  </span>
                </Alert>
                {detail.release.findings.length > 0 && <ul className="mp-lines">{detail.release.findings.map((item, index) => <li key={index}>{item.code ? <span className="ds-mono">{item.code} </span> : null}{item.message}{item.layer ? <span className="ds-hint">（{item.layer}）</span> : null}</li>)}</ul>}
              </> : <p className="ds-hint">还没有发行预检结果</p>}
            </Stack>
          </DrawerSection>
        </>}
            </div>
            <div hidden={shownStageId !== "release_authorized"}>
        {detail.finalization && <>
          <DrawerSection aria-labelledby="mp-authorize-title" title={<span id="mp-authorize-title">授权发行</span>}>
            <Stack className="mp-stack">
              <ReleaseCardBlock detail={detail}>
                <ReleaseAuthorizationBlock detail={detail} canAuthorize={Boolean(onAuthorizeRelease)} busy={authBusy} onAuthorize={() => void handleAuthorize()} />
              </ReleaseCardBlock>
              {authResult && <Alert tone={authResult.tone} role="status">{authResult.text}</Alert>}
            </Stack>
          </DrawerSection>
        </>}
            </div>
            <div hidden={shownStageId !== "music_distribution"}>
        <PlatformRowsBlock key={detail.song_id} detail={detail} onConfirm={onConfirmPlatform} />

            </div>
            <div hidden={shownStageId !== "mv_confirm"}>
        {stageVisited("mv_confirm") && <>
        {(showcaseItem?.mvs?.length ?? 0) > 0 && (
          <DrawerSection aria-labelledby="mp-mv-title" title={<span id="mp-mv-title">MV 预览</span>} aside={<StatusChip tone="done">MV 已就绪</StatusChip>}>
            <Stack className="mp-stack">
              {showcaseItem!.mvs!.map((mv) => (
                <figure key={mv.path} className="mp-mv-aspect" data-aspect={mv.aspect ?? "other"}>
                  <figcaption className="ds-hint">{mv.label}</figcaption>
                  <MediaFrame variant="film" ratio={mv.aspect === "9:16" ? "tall" : "wide"} className={mv.aspect === "9:16" ? "mp-film-tall" : undefined}>
                    <VideoPlayer
                      preload="metadata"
                      poster={showcaseItem!.cover_3000 ? `/showcase/${showcaseItem!.cover_3000.replace(/^\.\//, "")}` : undefined}
                      src={`/showcase/${mv.path.replace(/^\.\//, "")}`}
                    />
                  </MediaFrame>
                </figure>
              ))}
            </Stack>
          </DrawerSection>
        )}
        {/* -------- MV（每个画幅：分镜确认 → 样片 → 确认样片 → 成片 → 确认 MV → 勾选短视频 → 平台草稿） -------- */}
        {(detail.mv || production?.finalized_version_id) && (
          <DrawerSection id="mp-mv-flow-title" className="mp-mv-host">
            <LazySuspense fallback={<Loading label="正在读取 MV 流水线…" />}>
            <MvPipelinePanel songId={detail.song_id} active={shownStageId === "mv_confirm"} versionId={detail.mv?.confirm_request?.version_id ?? production?.finalized_version_id ?? null}
              refreshKey={Date.parse(detail.updated_at) || 0} onChanged={onMvChanged} />
            </LazySuspense>
          </DrawerSection>
        )}

        </>}
            </div>
          </PipelineView>
        </DrawerSection>
      </>}
    </Dialog>
  );
}

/** Historical dual-model listening: which models agreed per item; 未达成共识 items are not a conclusion and are for the user to judge. */
const TIER_LABEL: Record<string, string> = { ok: "满足", minor: "局部问题", major: "重大问题", cannot_judge: "无法判断", not_applicable: "不适用" };
const ISSUE = new Set(["minor", "major"]);
/** Severity split: after the recheck both models hear an issue, one says 局部问题 and the other 重大问题. It is NOT an agreement (never "复核后两模型一致"):
 *  whether it blocks is undecided, so it stays 未达成共识 for the user. */
const severitySplit = (item: PipelineDualItem) => item.status === "disputed" && !!item.gemini_recheck && !!item.qwen_recheck && ISSUE.has(item.gemini_recheck) && ISSUE.has(item.qwen_recheck) && item.gemini_recheck !== item.qwen_recheck;
const agreedBy = (item: PipelineDualItem) => item.status === "common" ? "两模型盲审一致" : item.status === "consensus" ? "复核后两模型一致" : item.status === "withdrawn" ? "复核后两模型均撤回"
  : severitySplit(item) ? "未达成共识：两模型都认为有问题，但对严重程度不一致" : "未达成共识";
const sideText = (tier: string, recheck: string | null) => `${TIER_LABEL[tier] ?? tier}${recheck ? ` → 复核 ${TIER_LABEL[recheck] ?? recheck}` : ""}`;
function DualConsensusBlock({ consensus, canSeek, onSeek }: { consensus: PipelineDualConsensus; canSeek: boolean; onSeek: (seconds: number | null) => void }) {
  const row = (item: PipelineDualItem, detail: string) => {
    const start = item.windows.length ? Math.min(...item.windows.map((w) => w[0])) : null;
    return (
      <li key={item.key}>
        <Button size="sm" className="mp-time-link" disabled={start === null || !canSeek} onClick={() => onSeek(start)} title={start === null ? "没有时间信息" : "跳到这一段"}>{formatClock(start)}</Button>
        <span>{item.label || item.key}</span>
        <span className="mp-heard">{detail}</span>
      </li>
    );
  };
  const c = consensus.counts;
  return (
    <Stack className="mp-stack" aria-label="双模型听审共识">
      <div className="mp-kv is-top"><span className="ds-hint">双模型听审</span><span>Gemini 与 Qwen 各自盲审：一致 {c.common} 项，复核后一致 {c.consensus} 项，复核后撤回 {c.withdrawn} 项，未达成共识 {c.disputed} 项</span></div>
      {consensus.final_issues.length > 0 && (
        <Alert tone="danger" title="最终问题（两模型一致，返修一并修正）">
          <ul className="mp-lines">{consensus.final_issues.map((item) => row(item, `${TIER_LABEL[item.final_tier ?? ""] ?? item.final_tier}；${agreedBy(item)}`))}</ul></Alert>
      )}
      {consensus.disputed.length > 0 && (
        <Alert tone="warn" title="未达成共识（不是结论，请你试听判断）">
          <ul className="mp-lines">{consensus.disputed.map((item) => row(item, `Gemini ${sideText(item.gemini, item.gemini_recheck)}；Qwen ${sideText(item.qwen, item.qwen_recheck)}${severitySplit(item) ? "；两模型都认为有问题，但一方判局部问题、一方判重大问题（严重程度未达成共识，是否阻断由你判断）" : ""}`))}</ul></Alert>
      )}
    </Stack>
  );
}

/** Multi-seed round: why this candidate was chosen; the other candidates stay collapsed. */
function SelectionBasis({ selection }: { selection: NonNullable<PipelineSongDetail["selection"]> }) {
  return (
    <Stack className="mp-stack" aria-label="候选选优依据">
      <div className="mp-kv is-top"><span className="ds-hint">选优依据</span><span>{selection.final ? selection.basis : `选优尚未完成：${selection.basis}`}</span></div>
      {selection.alternates.length > 0 && (
        <details className="mp-fold">
          <summary>另外 {selection.alternates.length} 个候选</summary>
          <ul className="mp-lines">
            {selection.alternates.map((item) => (
              <li key={item.key}>
                <span className="ds-mono">{item.key}</span>
                <span className="ds-hint">{item.master_version_id ? `母带版本 ${item.master_version_id}` : "没有母带版本"}</span>
                {item.notes.length > 0 && <span className="ds-hint">{item.notes.join("，")}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Stack>
  );
}

/** The picture on the record label. An image that fails to load is dropped, so the label stays the neutral record label instead of a broken-image icon. */
function SleeveArt({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? null : <img decoding="async" src={src} alt="" onError={() => setFailed(true)} />;
}

/** Cover candidates (single choice), each in a photo-paper frame. The pick is saved by 「确认定稿」 together with the approval; there is no separate save button. */
function CoverChoiceBlock({ detail, cover, onCover, busy }: { detail: PipelineSongDetail; cover: string | null; onCover: (next: string | null) => void; busy: boolean }) {
  const covers = detail.cover_candidates?.candidates ?? [], saved = detail.release_choice;
  return (
    <Stack className="mp-stack" aria-label="封面选择">
      <div className="ds-label">封面候选（选一张，随「确认定稿」一起保存）</div>
      <CardGrid className="mp-cover-grid" role="radiogroup" aria-label="封面候选">
        {covers.map((item) => {
          const chosen = cover === item.candidate_id;
          return (
            <Card as="div" variant="block" key={item.candidate_id} selected={chosen} className="mp-cover-item">
              <MediaFrame variant="print" ratio="square" caption={item.candidate_id.toUpperCase()}>
                <img src={materialDownloadUrl(item.material_id)} alt={`封面候选 ${item.candidate_id.toUpperCase()}`} loading="lazy" title={item.prompt} />
              </MediaFrame>
              <MediaInfoBadge materialId={item.material_id} kind="image" />
              <Button size="sm" role="radio" aria-checked={chosen} variant={chosen ? "primary" : "default"} disabled={busy}
                onClick={() => onCover(chosen ? null : item.candidate_id)}>{chosen ? "已选" : "选这张"}</Button>
            </Card>
          );
        })}
      </CardGrid>
      {saved && <Alert tone="ok" role="note"><span className="mp-inline">已保存的选择：{releaseChoiceSummary(saved)}<span className="ds-hint">{formatPipelineTime(saved.created_at)}</span></span></Alert>}
    </Stack>
  );
}

/** The timeline is the automatic alignment (user 2026-10-19): the lines the two models left open are only reported, never ruled on here. */
function AutoAlignmentNote({ count }: { count: number }) {
  return (
    <p className="ds-hint" role="note">
      歌词时间轴：Gemini 与 Qwen 对 {count} 句的时间轴未达成共识，按自动对齐处理，不需要你逐句判断。
    </p>
  );
}

/**
 * 授权发行: after the release precheck passed, the user authorizes exactly that package (finalized version, release slug, manifest bytes). It sits at the foot of
 * the release sheet (a paper): the 授权发行 button with the "only you" note, or the record that it was given.
 */
function ReleaseAuthorizationBlock({ detail, canAuthorize, busy, onAuthorize }: { detail: PipelineSongDetail; canAuthorize: boolean; busy: boolean; onAuthorize: () => void }) {
  const current = detail.release_authorization, request = detail.release_authorize_request;
  const stage = detail.stages.find((item) => item.id === "release_authorized");
  const hasCard = Boolean(detail.release_card);
  return (
    <div className="mp-release-authorize" aria-label="授权发行">
      {current ? (
        <p className="mp-paper-line">你已授权发行 {current.release_slug}
          <span className="mp-paper-note"> {formatPipelineTime(current.created_at)} · 清单 SHA {current.manifest_sha256.slice(0, 12)}…</span></p>
      ) : request ? <>
        {!hasCard && <dl className="mp-paper-dl">
          <dt>发行包</dt><dd className="ds-mono">{request.release_slug}</dd>
          <dt>清单 SHA</dt><dd className="ds-mono" title={request.manifest_sha256}>{request.manifest_sha256.slice(0, 12)}…</dd>
        </dl>}
        <p className="mp-paper-note">只授权这个发行包；之后发行包有任何改动，都要重新预检并重新授权</p>
        <ActionBar className="mp-actions">
          <HumanOnly />
          <Button variant="primary" icon="check" busy={busy} disabled={!canAuthorize} onClick={onAuthorize}>{busy ? "正在提交…" : "授权发行"}</Button>
        </ActionBar>
      </> : <p className="mp-paper-note">{stage?.detail || "发行预检通过后可以授权发行"}</p>}
    </div>
  );
}
