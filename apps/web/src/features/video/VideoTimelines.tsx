import { EditingTimeline } from "../timeline/EditingTimeline.tsx";
import { VideoEditAction } from "../timeline/VideoEditAction.tsx";
import { videoTimelineTracks } from "../timeline/timeline-adapters.ts";
import { CardGrid } from "../../design-system/index.ts";
import { Card, Button, Pagination, usePagedItems, VideoPlayer } from "../../design-system/index.ts";
import React, { useCallback, useEffect, useRef, useState } from 'react';

import type { VideoTimelineList, VideoTimelineView } from '@acp/contract/video';
import { sdk, materialDownloadUrl, materialPosterUrl, formatApiError } from '../../api.ts';
import { MaterialPreview } from '../../ImagePreview.tsx';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';
import { tasksHref } from './video-request.ts';

const LABEL = { not_submitted: '尚未导出', queued: '排队中', running: '正在导出', reconciling: '核对原任务', unknown: '结果未知，核对原任务',
  failed: '导出失败', canceled: '已取消', succeeded: '已产出，打开后核验', verified: '技术核验通过', unverifiable: '导出未通过核验' };

export function TimelineDetails({ view, showEditor = true }: { view: VideoTimelineView; showEditor?: boolean }): JSX.Element {
  const [previewOpen, setPreviewOpen] = useState(false);
  const { spec } = view;
  const clips = usePagedItems(spec.clips, view.timeline_id), tracks = usePagedItems(spec.audio_tracks, view.timeline_id);
  const cues = usePagedItems(spec.subtitles?.cues ?? [], view.timeline_id), exports = usePagedItems(view.exports, view.timeline_id);
  return <article aria-label={`时间线：${view.title}`}>
    <h4>{view.title}</h4>
    <p>{`${spec.width}×${spec.height} · ${spec.fps} fps · ${spec.duration_seconds.toFixed(3)} 秒 · ${LABEL[view.export_state]}`}</p>
    <p>{spec.audio_mode === 'original_song' ? '锁定完整原声：画面按帧覆盖原声，片段自身声音关闭。' : '按片段保留或关闭原音，附加音轨按明确的位置和增益混合。'}</p>
    {!view.spec_intact && <p role="alert" className="vw-warn">时间线已被修改，与冻结记录不一致；需重新准备后再导出。</p>}
    {view.selection_drift.length > 0 && <p role="note" className="vw-warn">部分镜头的工作版已变化；这条时间线仍使用准备时固定的素材。</p>}
    {showEditor && view.spec_intact && <details onToggle={event => setPreviewOpen(event.currentTarget.open)}><summary>打开剪辑时间轴与源片预览</summary>{previewOpen && <EditingTimeline key={view.timeline_id} tracks={videoTimelineTracks(spec)} fps={spec.fps} width={spec.width} height={spec.height} />}</details>}
    {showEditor && <VideoEditAction key={view.timeline_id} materialId={spec.clips[0]!.material_id} label={view.title} timeline={{ projectId: view.project_id, nodeId: view.timeline_id }} />}
    <ol start={(clips.page - 1) * clips.pageSize + 1} aria-label="镜头顺序和裁切">{clips.items.map(clip => <li key={clip.clip_id}>
      {`${clip.shot_id}：源片 ${clip.trim_start_seconds.toFixed(3)}–${clip.trim_end_seconds.toFixed(3)} 秒，接在 ${clip.timeline_start_seconds.toFixed(3)} 秒；${clip.original_audio === 'keep' ? '保留原音' : '关闭片段原音'}`}
    </li>)}</ol>
    <Pagination {...clips} label="时间线镜头分页" />
    {spec.audio_tracks.length > 0 && <><ul aria-label="附加音轨">{tracks.items.map(track => <li key={track.clip_id}>
      {`音轨 ${track.position}：源音 ${track.trim_start_seconds}–${track.trim_end_seconds} 秒，放置于 ${track.at_seconds} 秒，增益 ${track.gain}`}
    </li>)}</ul><Pagination {...tracks} label="时间线音轨分页" /></>}
    {spec.subtitles && <details><summary>{`字幕 · ${spec.subtitles.cues.length} 条`}</summary>
      <a href={materialDownloadUrl(spec.subtitles.material_id)} download>下载锁定的 SRT 字幕</a>
      <ol start={(cues.page - 1) * cues.pageSize + 1} aria-label="字幕时间与文字">{cues.items.map((cue, index) => <li key={index}>{`${cue.start_seconds.toFixed(3)}–${cue.end_seconds.toFixed(3)} 秒：${cue.text}`}</li>)}</ol>
      <Pagination {...cues} label="时间线字幕分页" />
    </details>}
    <details><summary>来源与锁定记录</summary><pre className="vw-mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(spec, null, 2)}</pre></details>
    {exports.items.map(item => <section key={item.job.job_id} className="vw-shot" aria-label={`导出：${item.job.job_id}`}>
      <p>{LABEL[item.state]}：{item.detail} <a href={tasksHref(view.project_id)}>查看原任务</a></p>
      {item.state === 'verified' && item.output && <div className="vw-candidate">
        <VideoPlayer key={item.output.video.sha256} poster={materialPosterUrl(item.output.video.material_id)} src={materialDownloadUrl(item.output.video.material_id)} aria-label={`${view.title} 导出视频`}>
          <a href={materialDownloadUrl(item.output.video.material_id)}>下载导出视频</a>
        </VideoPlayer>
        <div className="vw-candidate-info">
          <p>{`实测 ${item.output.video.width}×${item.output.video.height} · ${item.output.video.fps} fps · ${item.output.video.duration_seconds.toFixed(3)} 秒 · ${item.output.video.audio_streams} 条音轨`}</p>
          <MediaInfoBadge materialId={item.output.video.material_id} kind="video" />
          <MaterialPreview id={item.output.video.material_id} label="放大预览成片" />
          <a href={materialDownloadUrl(item.output.timeline.material_id)} download>下载时间线记录</a>
        </div>
      </div>}
    </section>)}
    <Pagination {...exports} label="时间线导出记录分页" />
    <p role="note" className="vw-note">{view.notice}</p>
  </article>;
}

/** Reads the existing CLI/Agent timelines and immutable outputs; opening or refreshing never starts an export. */
export function VideoTimelines({ projectId }: { projectId: string }): JSX.Element {
  const [list, setList] = useState<VideoTimelineList['timelines'] | null>(null), [view, setView] = useState<VideoTimelineView | null>(null);
  const [selected, setSelected] = useState<string | null>(null), [error, setError] = useState('');
  const selection = useRef<string | null>(null), sequence = useRef(0), active = useRef(true);
  const paged = usePagedItems(list ?? [], projectId);
  const load = useCallback(async (requested?: string) => {
    const token = ++sequence.current;
    try {
      const result = await sdk.video.timelines(projectId);
      if (!active.current || token !== sequence.current) return;
      setList(result.timelines);
      const id = result.timelines.find(item => item.timeline_id === (requested ?? selection.current))?.timeline_id ?? result.timelines[0]?.timeline_id ?? null;
      selection.current = id; setSelected(id);
      if (!id) { setView(null); setError(''); return; }
      const detail = await sdk.video.getTimeline(projectId, id);
      if (active.current && token === sequence.current && selection.current === id) { setView(detail); setError(''); }
    } catch (failure) {
      if (active.current && token === sequence.current) { setError(formatApiError(failure)); setView(null); }
    }
  }, [projectId]);
  useEffect(() => {
    active.current = true;
    const dispose = subscribeRuntimeRefresh(() => load(), { projectId, initialRead: true, focusTarget: window });
    return () => { active.current = false; sequence.current++; dispose(); };
  }, [projectId, load]);
  return <Card as="section" variant="block" className="ds-stack vw-block" aria-labelledby="vw-timelines-title">
    <h3 id="vw-timelines-title">4. 时间线与成片</h3>
    <p className="vw-hint">查看 Agent 准备的镜头装配与导出记录。刷新只读取已有结果。</p>
    <Button type="button" onClick={() => void load()}>刷新时间线</Button>
    {error && <p role="alert" className="vw-error">{error}</p>}
    {list === null ? !error && <p role="status">正在读取时间线…</p> : list.length === 0 ? <p className="vw-muted">还没有时间线。可让 Agent 从已选镜头准备剪辑。</p> : <>
      <CardGrid className="vw-work-list" aria-label="已准备的时间线">{paged.items.map(item => <Button type="button" key={item.timeline_id} aria-pressed={selected === item.timeline_id}
        className={selected === item.timeline_id ? 'is-active' : undefined} onClick={() => {
          selection.current = item.timeline_id; setSelected(item.timeline_id); setView(null); void load(item.timeline_id);
        }}><strong>{item.title}</strong><span>{`${item.clip_count} 段 · ${item.duration_seconds.toFixed(3)} 秒 · ${LABEL[item.job_state]}`}</span></Button>)}</CardGrid>
      <Pagination {...paged} label="时间线列表分页" />
      {view ? <TimelineDetails view={view} /> : !error && <p role="status">正在核验时间线与成片…</p>}
    </>}
  </Card>;
}
