import { CardGrid, Alert, Button, Dialog, EmptyState, HumanOnly, Loading, Pagination, Section, StatusChip, Tally, TallyRow, usePagedItems } from "../../design-system/index.ts";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  MusicPipelineClient,
  musicPipelineErrorMessage,
  type PaidConfirmation,
  type PipelineProduction,
  type PipelineSong,
  type PipelineSongDetail,
  type PipelineYue2LicenseCurrent,
} from "./music-pipeline-client.ts";
import { authorizeRelease, confirmFinalize, rejectCandidate } from "./pipeline-actions.ts";
import { AuthorizationWaitCard, ListeningWaitCard, MVWaitCard, PaidConfirmationCard, ReleaseStepsWaitCard } from "./ActionCards.tsx";
import { SongList } from "./SongList.tsx";
import { LazySuspense } from "../../lazy-recovery.tsx";
import { currentStage, matchesSongFilter, pendingRenderAuthorizations, songsWaitingForAuthorization, songsWaitingForListening, songsWaitingForMV, songsWaitingForReleaseSteps, type SongFilter } from "./stage-model.ts";
import { stageOwnerCaption } from "./release-view.ts";
import { planRowFetches, ROW_FETCH_PARALLEL, type ProductionCacheEntry } from "./production-model.ts";
import "./music-pipeline.css";
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';

const defaultClient = new MusicPipelineClient();
const SongDetailDrawer = React.lazy(() => import("./SongDetailDrawer.tsx").then(module => ({ default: module.SongDetailDrawer })));

export interface MusicPipelinePageProps {
  /** Title filter from the home search box. */
  searchTerm?: string;
  client?: MusicPipelineClient;
}

/**
 * 歌曲流水线: where every song is, plus the user-only actions (
 * 确认定稿 / 不认可 after listening, 授权发行 after the release
 * precheck, 确认 MV / 不认可 after watching the proposed MV). Read-only refresh on Runtime events, reconnect and focus; every write happens only on an
 * explicit click and is followed by an immediate refresh.
 */
export function MusicPipelinePage({ searchTerm = "", client = defaultClient }: MusicPipelinePageProps): JSX.Element {
  const [songs, setSongs] = useState<PipelineSong[]>([]);
  const [confirmations, setConfirmations] = useState<PaidConfirmation[]>([]);
  const [songsError, setSongsError] = useState<string | null>(null);
  const [confirmationsError, setConfirmationsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshedAt, setRefreshedAt] = useState<Date | null>(null);
  const [connected, setConnected] = useState(false);
  const [filter, setFilter] = useState<SongFilter>("all");
  const [selectedSongId, setSelectedSongId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PipelineSongDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  // Production of the open song (the drawer's 本轮制作 block) and the list badges of the shown rows (bounded, see planRowFetches).
  const [production, setProduction] = useState<PipelineProduction | null>(null);
  const [productionError, setProductionError] = useState<string | null>(null);
  const [rowProductions, setRowProductions] = useState<Record<string, PipelineProduction | null>>({});
  // The YuE2 license text of the open song (read only when the song was made by the native YuE2 route) and why it could not be read.
  const [yue2License, setYue2License] = useState<PipelineYue2LicenseCurrent | null>(null);
  const [yue2Error, setYue2Error] = useState<string | null>(null);
  const rowCache = useRef(new Map<string, ProductionCacheEntry>());
  const mounted = useRef(true);
  const selectedRef = useRef<string | null>(null);
  const refreshSeq = useRef(0);

  const detailSeq = useRef(0);
  const loadDetail = useCallback(async (songId: string) => {
    const seq = ++detailSeq.current;
    const current = () => seq === detailSeq.current && selectedRef.current === songId;
    const [detailResult, productionResult] = await Promise.allSettled([client.getSong(songId), client.getProduction(songId)]);
    if (!current()) return;
    if (detailResult.status === "fulfilled") {
      setDetail(detailResult.value); setDetailError(null);
      if (detailResult.value.yue2_license?.applies) {
        try {
          const license = await client.getYue2License();
          if (!current()) return;
          setYue2License(license); setYue2Error(null);
        } catch (error) {
          if (!current()) return;
          setYue2License(null); setYue2Error(musicPipelineErrorMessage(error));
        }
      } else { setYue2License(null); setYue2Error(null); }
    }
    else setDetailError(`读取歌曲详情失败：${musicPipelineErrorMessage(detailResult.reason)}`);
    // The production view is extra: when it cannot be read the drawer keeps working as before and says why inside its own block.
    if (productionResult.status === "fulfilled") {
      setProduction(productionResult.value); setProductionError(null);
      // The list badge of the open song follows the fresh read, so a decision made in the drawer shows in the list at once.
      setRowProductions((previous) => ({ ...previous, [songId]: productionResult.value }));
    } else {
      setProductionError(musicPipelineErrorMessage(productionResult.reason));
    }
  }, [client]);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    const songId = selectedRef.current;
    const freshDetail = songId ? loadDetail(songId) : Promise.resolve();
    const current = () => seq === refreshSeq.current;
    const songRead = client.listSongs().then(value => {
      if (current()) { setSongs(value); setSongsError(null); }
    }, reason => {
      if (current()) setSongsError(musicPipelineErrorMessage(reason));
    }).finally(() => {
      if (current()) { setLoading(false); setRefreshedAt(new Date()); }
    });
    const queueRead = client.listPaidConfirmations("pending").then(value => {
      if (current()) { setConfirmations(pendingRenderAuthorizations(value)); setConfirmationsError(null); }
    }, reason => {
      if (current()) setConfirmationsError(musicPipelineErrorMessage(reason));
    });
    await Promise.all([songRead, queueRead, freshDetail]);
  }, [client, loadDetail]);

  useEffect(() => {
    return subscribeRuntimeRefresh(refresh, { initialRead: true, focusTarget: window, onConnection: state => setConnected(state === 'connected') });
  }, [refresh]);

  const openSong = useCallback((songId: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set("song", songId);
    window.history.replaceState(null, "", url);
    selectedRef.current = songId;
    setSelectedSongId(songId);
    setDetail(null);
    setDetailError(null);
    setProduction(null);
    setProductionError(null);
    setYue2License(null);
    setYue2Error(null);
    void loadDetail(songId);
  }, [loadDetail]);

  const closeSong = useCallback(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete("song");
    url.searchParams.delete("stage");
    window.history.replaceState(null, "", url);
    selectedRef.current = null;
    setSelectedSongId(null);
    setDetail(null);
    setDetailError(null);
    setProduction(null);
    setProductionError(null);
    setYue2License(null);
    setYue2Error(null);
  }, []);

  useEffect(() => {
    const sync = () => {
      const songId = new URLSearchParams(window.location.search).get("song");
      if (songId) openSong(songId);
    };
    sync();
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, [openSong]);

  // 确认定稿: save the cover and approval, then atomically select and finalize.
  const handleConfirmFinalize = useCallback<React.ComponentProps<typeof SongDetailDrawer>["onConfirmFinalize"]>(async (current, heard, confirm, cover) => {
    try {
      return await confirmFinalize(client, current, heard, { confirm, cover });
    } finally {
      await refresh();
    }
  }, [client, refresh]);

  const handleReject = useCallback<React.ComponentProps<typeof SongDetailDrawer>["onReject"]>(async (current, heard, reasons, notes) => {
    try {
      return await rejectCandidate(client, current, heard, reasons, notes);
    } finally {
      await refresh();
    }
  }, [client, refresh]);

  // 授权发行: one POST of the package the release precheck passed; refreshed right after so stage 7 shows the authorization.
  const handleAuthorizeRelease = useCallback<NonNullable<React.ComponentProps<typeof SongDetailDrawer>["onAuthorizeRelease"]>>(async (current, confirm) => {
    try {
      return await authorizeRelease(client, current, { confirm });
    } finally {
      await refresh();
    }
  }, [client, refresh]);

  // 确认 the YuE2 license: one POST naming the license and the text sha256 the page showed; refreshed right after so the song shows the license as confirmed.
  const handleConfirmYue2License = useCallback<NonNullable<React.ComponentProps<typeof SongDetailDrawer>["onConfirmYue2License"]>>(async (current) => {
    const license = current.license;
    if (!license) throw new Error("没有可确认的 YuE2 许可条款");
    try {
      await client.confirmYue2License(license.license_id, license.text_sha256);
    } finally {
      await refresh();
    }
  }, [client, refresh]);

  const term = searchTerm.trim().toLowerCase();
  const visibleSongs = useMemo(() => term ? songs.filter((song) => song.title.toLowerCase().includes(term)) : songs, [songs, term]);
  const waiting = useMemo(() => songsWaitingForListening(visibleSongs), [visibleSongs]);
  const releaseSteps = useMemo(() => songsWaitingForReleaseSteps(visibleSongs), [visibleSongs]);
  const authorizing = useMemo(() => songsWaitingForAuthorization(visibleSongs), [visibleSongs]);
  const mvWaiting = useMemo(() => songsWaitingForMV(visibleSongs), [visibleSongs]);
  const songTitle = songs.find(song => song.song_id === selectedSongId)?.title ?? detail?.title ?? "歌曲详情";
  const actionCount = waiting.length + releaseSteps.length + authorizing.length + mvWaiting.length;
  const actionPage = usePagedItems([
    ...waiting.map(song => <ListeningWaitCard key={song.song_id} song={song} onOpen={openSong} />),
    ...releaseSteps.map(song => <ReleaseStepsWaitCard key={`release-${song.song_id}`} song={song} onOpen={openSong} />),
    ...authorizing.map(song => <AuthorizationWaitCard key={`auth-${song.song_id}`} song={song} onOpen={openSong} />),
    ...mvWaiting.map(song => <MVWaitCard key={`mv-${song.song_id}`} song={song} onOpen={openSong} />),
  ], term);
  const confirmationPage = usePagedItems(confirmations, term);

  // List badges ("k/3 · 匹配 xx%"): one GET per shown, unfinished song, only when it is new or changed (or still rendering / checking), at most
  // MAX_ROW_FETCH per pass and ROW_FETCH_PARALLEL at a time. A Runtime without the route (404) yields no badge and is not asked again until the song changes.
  const shownSongs = useMemo(() => visibleSongs.filter((song) => matchesSongFilter(song, filter)), [visibleSongs, filter]);
  const songPage = usePagedItems(shownSongs, `${filter}:${term}`);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    const now = Date.now(), cache = rowCache.current, queue = planRowFetches(songPage.items, cache, now);
    if (queue.length === 0) return;
    const updatedAt = new Map(shownSongs.map((song) => [song.song_id, song.updated_at]));
    for (const songId of queue) cache.set(songId, { updated_at: updatedAt.get(songId) ?? "", fetched_at: now, view: cache.get(songId)?.view ?? null, loading: true });
    const worker = async () => {
      for (let songId = queue.shift(); songId !== undefined; songId = queue.shift()) {
        let view: PipelineProduction | null = null, failed = false;
        try { view = await client.getProduction(songId); } catch { failed = true; }
        // A failed read is not remembered as "this song has nothing": an empty stamp makes the next pass ask again.
        cache.set(songId, { updated_at: failed ? "" : updatedAt.get(songId) ?? "", fetched_at: Date.now(), view, loading: false });
        if (mounted.current) setRowProductions((previous) => ({ ...previous, [songId]: view }));
      }
    };
    void Promise.all(Array.from({ length: Math.min(ROW_FETCH_PARALLEL, queue.length) }, worker));
  }, [songPage.items, client]);

  const stalledCount = useMemo(() => visibleSongs.filter((song) => stageOwnerCaption(currentStage(song)).stalled).length, [visibleSongs]);
  const doneCount = useMemo(() => visibleSongs.filter((song) => matchesSongFilter(song, "done")).length, [visibleSongs]);
  const runningCount = useMemo(() => visibleSongs.filter((song) => matchesSongFilter(song, "in_progress")).length, [visibleSongs]);
  const waitingCount = useMemo(() => visibleSongs.filter((song) => matchesSongFilter(song, "needs_user")).length, [visibleSongs]);

  return (
    <div className="mp-page">
      <Section
        title="歌曲流水线"
        description={`共 ${songs.length} 首${actionCount ? ` · ${actionCount} 项等你操作` : ""}`}
        actions={<>
          <span className="ds-hint">{refreshedAt ? `${refreshedAt.toLocaleTimeString("zh-CN", { hour12: false })} 已更新 · ${connected ? '实时连接' : '连接中断，可手动刷新'}` : "正在读取…"}</span>
          <Button size="sm" icon="rotateCw" onClick={() => void refresh()}>刷新</Button>
        </>}
      >
        <TallyRow>
          <Tally tone="decide" count={waitingCount} label="等你" />
          <Tally tone="run" count={runningCount} label="进行中" />
          <Tally tone="stall" count={stalledCount} label="可能停滞" />
          <Tally tone="done" count={doneCount} label="已完成" />
        </TallyRow>
      </Section>

      <Section title={<><span id="mp-attention-title">需要你操作</span>{actionCount ? <StatusChip tone="decide" className="mp-count">{actionCount}</StatusChip> : null}</>} aria-labelledby="mp-attention-title">
        {actionCount > 0 ? (
          <CardGrid className="mp-card-grid">
            {actionPage.items}
          </CardGrid>
        ) : loading ? <Loading label="正在读取…" /> : <EmptyState title="暂时没有需要你操作的事项" />}
        <Pagination {...actionPage} label="歌曲待办分页" />
      </Section>

      {(confirmations.length > 0 || confirmationsError) && <Section title="自动渲染队列" aria-label="自动渲染队列">
        {confirmationsError && <Alert tone="danger">读取渲染队列失败：{confirmationsError}</Alert>}
        <CardGrid className="mp-card-grid">{confirmationPage.items.map(item => <PaidConfirmationCard key={item.confirmation_id} confirmation={item} />)}</CardGrid>
        <Pagination {...confirmationPage} label="渲染队列分页" />
      </Section>}

      {songsError && (
        <Alert tone="danger" className="mp-songs-error">
          <span className="mp-inline">读取歌曲列表失败：{songsError}
            <Button size="sm" onClick={() => void refresh()}>重试</Button></span>
        </Alert>
      )}

      <SongList songs={visibleSongs} paged={songPage} filter={filter} onFilter={setFilter} onOpen={openSong} selectedSongId={selectedSongId} loading={loading} productions={rowProductions} />

      <HumanOnly className="mp-footnote">渲染默认按常设授权自动执行。确认定稿、不认可、授权发行等按钮只供你本人使用；agent 不会代你操作。</HumanOnly>

      {selectedSongId && (
        <LazySuspense resetKey={selectedSongId} fallback={
          <Dialog open size="large" title={songTitle} aria-label={`歌曲详情：${songTitle}`} closeLabel="关闭详情" onClose={closeSong}>
            <Loading label="正在打开歌曲详情…" />
          </Dialog>
        }>
          <SongDetailDrawer
            songTitle={songTitle}
            detail={detail}
            error={detailError}
            initialStageId={typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("stage")}
            onClose={closeSong}
            onRefresh={refresh}
            onConfirmFinalize={handleConfirmFinalize}
            onReject={handleReject}
            onAuthorizeRelease={handleAuthorizeRelease}
            onConfirmPlatform={async body => { await client.confirmPlatform(selectedSongId, body); await refresh(); }}
            onMvChanged={() => void refresh()}
            production={production}
            productionError={productionError}
            yue2License={yue2License}
            yue2Error={yue2Error}
            onConfirmYue2License={handleConfirmYue2License}
          />
        </LazySuspense>
      )}
    </div>
  );
}
