import React, { useEffect, useRef, useState } from 'react';
import { dissolveOpacity, parseTimelineSrt, overlayPixels, type VideoOverlay } from '@acp/contract/timeline-composition';
import { Alert } from '../../design-system/index.ts';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { materialDownloadUrl } from '../../api.ts';
import { fadeOpacity, type EditClip } from '@acp/contract/timeline-edit';

function PreviewAudio({ item, frame, fps, playing, volume, onError }: { item: EditClip; frame: number; fps: number; playing: boolean; volume: number; onError: (message: string) => void }) {
  const ref = useRef<HTMLAudioElement>(null);
  const sync = () => {
    const media = ref.current; if (!media || !media.readyState) return;
    const active = frame >= item.start && frame < item.end && !item.track.muted && !item.clip.muted;
    media.volume = Math.min(1, volume * (item.clip.gain ?? 1));
    if (!active || !playing) media.pause();
    if (active) { const time = item.sourceStart + (frame - item.start) / fps; if (!playing || Math.abs(media.currentTime - time) > .1) media.currentTime = time; if (playing && media.paused) void media.play().catch(() => onError('附加音轨无法播放，请重新点击播放。')); }
  };
  useEffect(sync, [frame, playing, volume, item.clip, item.track.muted]);
  useEffect(() => () => { ref.current?.pause(); }, []);
  return <audio ref={ref} src={materialDownloadUrl(item.materialId!)} preload="metadata" onLoadedMetadata={sync} onError={() => onError('附加音轨加载失败。')} />;
}

function PreviewLayer({ item, frame, fps, playing, clock, total, volume, audioWeight, rect, onFrame, onPlaying, onError }: {
  item: EditClip; frame: number; fps: number; playing: boolean; clock: boolean; total: number; volume: number; audioWeight: number; rect?: VideoOverlay;
  onFrame: (frame: number) => void; onPlaying: (value: boolean) => void; onError: (message: string) => void;
}) {
  const ref = useRef<HTMLVideoElement>(null), active = frame >= item.start && frame < item.end;
  const opacity = item.clip.overlay ? 1 : dissolveOpacity(item.start, item.clip.transition_frames ?? 0, frame);
  const sync = () => {
    const media = ref.current; if (!media?.readyState) return;
    media.muted = Boolean(item.track.muted || item.clip.muted);
    media.volume = Math.min(1, volume * (item.clip.gain ?? 1) * audioWeight);
    const time = Math.max(item.sourceStart, Math.min(item.sourceEnd - .0001, item.sourceStart + (frame - item.start + .1) / fps));
    if (!active || !playing) media.pause();
    if (Math.abs(media.currentTime - time) > (playing && active ? .1 : .001 / fps)) media.currentTime = time;
    if (active && playing && media.paused) void media.play().catch(() => { onError('视频无法播放，请重新点击播放。'); onPlaying(false); });
  };
  useEffect(sync, [frame, fps, playing, item.clip, item.track.muted, volume, audioWeight]);
  useEffect(() => {
    if (!playing || !clock) return;
    let raf = 0;
    const advance = () => {
      const media = ref.current;
      if (media && media.readyState >= 2 && !media.seeking) {
        const next = media.ended || media.currentTime >= item.sourceEnd - .002 ? item.end : item.start + Math.floor((media.currentTime - item.sourceStart) * fps + 1e-6);
        if (next >= total) { onFrame(total - 1); onPlaying(false); return; }
        onFrame(Math.max(item.start, next));
      }
      raf = requestAnimationFrame(advance);
    };
    raf = requestAnimationFrame(advance); return () => cancelAnimationFrame(raf);
  }, [playing, clock, item.start, item.end, item.sourceStart, item.sourceEnd, fps, total]);
  useEffect(() => () => { ref.current?.pause(); }, []);
  return <div className="edit-preview-layer" style={{ display: active ? undefined : 'none', opacity: item.track.hidden && item.clip.overlay ? 0 : opacity, ...(rect ? { left: rect.x + '%', top: rect.y + '%', width: rect.width + '%', height: rect.height + '%' } : {}) }}>
    <video ref={ref} style={{ opacity: item.track.hidden ? 0 : fadeOpacity(item, frame) }} src={materialDownloadUrl(item.materialId!)} preload="auto" playsInline aria-label={(item.clip.overlay ? '画中画 ' : '当前帧画面 ') + item.clip.id} onLoadedMetadata={sync} onCanPlay={sync} onError={() => { onError('视频解码失败，编辑已保留。'); onPlaying(false); }} />
  </div>;
}

function OverlayHandles({ item, width, height, onChange, onDraft }: { item: EditClip; width: number; height: number; onDraft: (rect: VideoOverlay | null) => void; onChange: (item: EditClip, rect: VideoOverlay) => void }) {
  const [draft, setDraft] = useState<VideoOverlay | null>(null);
  const drag = useRef<{ x: number; y: number; width: number; height: number; original: VideoOverlay; next: VideoOverlay; resize: boolean } | null>(null);
  const rect = draft ?? item.clip.overlay!, pixels = overlayPixels(rect, width, height);
  const start = (event: React.PointerEvent, resize: boolean) => {
    event.preventDefault(); event.stopPropagation();
    const bounds = event.currentTarget.closest('.edit-preview-canvas')!.getBoundingClientRect();
    drag.current = { x: event.clientX, y: event.clientY, width: bounds.width, height: bounds.height, original: rect, next: rect, resize };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: React.PointerEvent) => {
    const value = drag.current; if (!value) return;
    const dx = (event.clientX - value.x) / value.width, dy = (event.clientY - value.y) / value.height, original = value.original;
    value.next = value.resize ? { ...original, width: Math.max(2 / width, Math.min(1 - original.x, original.width + dx)), height: Math.max(2 / height, Math.min(1 - original.y, original.height + dy)) } : { ...original, x: Math.max(0, Math.min(1 - original.width, original.x + dx)), y: Math.max(0, Math.min(1 - original.height, original.y + dy)) };
    setDraft(value.next); onDraft(value.next);
  };
  const end = () => { const value = drag.current; drag.current = null; if (value) onChange(item, value.next); setDraft(null); onDraft(null); };
  const keys = (event: React.KeyboardEvent, resize: boolean) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    const dx = event.key === 'ArrowLeft' ? -2 / width : event.key === 'ArrowRight' ? 2 / width : 0, dy = event.key === 'ArrowUp' ? -2 / height : event.key === 'ArrowDown' ? 2 / height : 0;
    onChange(item, resize ? { ...rect, width: Math.max(2 / width, Math.min(1 - rect.x, rect.width + dx)), height: Math.max(2 / height, Math.min(1 - rect.y, rect.height + dy)) } : { ...rect, x: Math.max(0, Math.min(1 - rect.width, rect.x + dx)), y: Math.max(0, Math.min(1 - rect.height, rect.y + dy)) });
  };
  return <div className="edit-overlay-handles" style={{ left: pixels.x / width * 100 + '%', top: pixels.y / height * 100 + '%', width: pixels.width / width * 100 + '%', height: pixels.height / height * 100 + '%' }}>
    <button className="edit-overlay-move" aria-label="拖动画中画位置" onPointerDown={event => start(event, false)} onPointerMove={move} onPointerUp={end} onPointerCancel={() => { drag.current = null; setDraft(null); onDraft(null); }} onKeyDown={event => keys(event, false)} />
    <button className="edit-overlay-resize" aria-label="拖动画中画大小" onPointerDown={event => start(event, true)} onPointerMove={move} onPointerUp={end} onPointerCancel={() => { drag.current = null; setDraft(null); onDraft(null); }} onKeyDown={event => keys(event, true)} />
  </div>;
}

export function TimelinePreview({ items, frame, fps, playing, onFrame, onPlaying, width = 640, height = 360, rendered, selected, onOverlayChange }: {
  items: EditClip[]; frame: number; fps: number; playing: boolean; onFrame: (frame: number) => void; onPlaying: (playing: boolean) => void; width?: number; height?: number; rendered?: boolean; selected?: string | null; onOverlayChange?: (item: EditClip, rect: VideoOverlay) => void;
}): JSX.Element {
  const [subtitleText, setSubtitleText] = useState<Record<string,string>>({});
  const subtitleIds = [...new Set(items.filter(item=>item.track.kind==='subtitle' && item.materialId).map(item=>item.materialId!))].join(',');
  useEffect(()=>{ const controller=new AbortController(); setSubtitleText({}); for (const id of subtitleIds.split(',').filter(Boolean)) void fetch(materialDownloadUrl(id),{signal:controller.signal}).then(async response=>{if(!response.ok)throw new Error('字幕加载失败');const text=await response.text();if(!controller.signal.aborted)setSubtitleText(current=>({...current,[id]:text}));}).catch(cause=>{if(!controller.signal.aborted)setError(String(cause));}); return ()=>controller.abort(); },[subtitleIds]);
  const [overlayDraft, setOverlayDraft] = useState<VideoOverlay | null>(null);
  const stage = useRef<HTMLDivElement>(null), [size, setSize] = useState({ width: 0, height: 0 }), [error, setError] = useState('');
  const videos = items.filter(item => item.track.kind === 'video' && item.materialId && item.known), base = videos.filter(item => !item.clip.overlay), total = Math.max(1, ...base.map(item => item.end));
  const active = base.find(item => frame >= item.start && frame < item.end), audio = items.filter(item => item.track.kind === 'audio' && item.materialId);
  const audioVolume = 1 / (audio.filter(item => !item.track.muted && !item.clip.muted && frame < item.end).length + 1);
  const normalization = audioVolume / (videos.filter(item => item.clip.overlay && frame < item.end).length + 1);
  const activeIndex = base.findIndex(item => item.clip.id === active?.clip.id);
  const visibleVideos = [...base.filter((_, index) => index === activeIndex || index === activeIndex + 1), ...videos.filter(item => item.clip.overlay && frame >= item.start - fps && frame < item.end)];
  const chosen = videos.find(item => item.clip.id === selected && item.clip.overlay && frame >= item.start && frame < item.end);
  useEffect(() => { if (!stage.current) return; const observer = new ResizeObserver(entries => setSize({ width: entries[0]!.contentRect.width, height: entries[0]!.contentRect.height })); observer.observe(stage.current); return () => observer.disconnect(); }, []);
  const canvasWidth = Math.min(size.width, size.height * width / height), canvasHeight = canvasWidth * height / width;
  const captions = items.filter(item=>item.track.kind==='subtitle' && !item.track.hidden && !item.track.muted && !item.clip.muted).flatMap(item=>{ const text=(item.materialId ? subtitleText[item.materialId] : item.clip.text) ?? ''; const parsed=parseTimelineSrt(text); return parsed.length ? parsed.filter(cue=>frame>=item.start+cue.start*fps && frame<item.start+cue.end*fps).map(cue=>({id:item.clip.id+cue.start,text:cue.text})) : frame>=item.start && frame<item.end && text ? [{id:item.clip.id,text}] : []; });
  return <section className="edit-preview" aria-label="剪辑预览">
    <div ref={stage} className="edit-preview-stage"><div className="edit-preview-canvas" style={{ width: canvasWidth, height: canvasHeight }}>
      {visibleVideos.map(item => { const next = base[base.findIndex(entry => entry.clip.id === item.clip.id) + 1]; const audioWeight = item.clip.overlay ? 1 : dissolveOpacity(item.start, item.clip.transition_frames ?? 0, frame) * (next?.clip.transition_frames ? 1 - dissolveOpacity(next.start, next.clip.transition_frames, frame) : 1); const pixels = item.clip.overlay ? overlayPixels(item.clip.id === selected && overlayDraft ? overlayDraft : item.clip.overlay, width, height) : undefined; return <PreviewLayer key={item.clip.id + ':' + item.materialId} item={item} frame={frame} fps={fps} playing={playing} clock={active?.clip.id === item.clip.id} total={total} volume={normalization} audioWeight={audioWeight} rect={pixels ? { x: pixels.x / width * 100, y: pixels.y / height * 100, width: pixels.width / width * 100, height: pixels.height / height * 100 } : undefined} onFrame={onFrame} onPlaying={onPlaying} onError={setError} />; })}
      {!active && <p className="ds-hint">选择真实视频素材后查看当前帧。</p>}
      {captions.length > 0 && <div className="edit-preview-captions" style={{fontSize:canvasHeight * 16/288,bottom:canvasHeight * 14/288,WebkitTextStrokeWidth:canvasHeight/288}}>{captions.map(item => <div key={item.id}>{item.text}</div>)}</div>}
      {chosen && !chosen.track.hidden && !chosen.track.locked && onOverlayChange && !playing && <OverlayHandles key={chosen.clip.id} item={chosen} width={width} height={height} onChange={onOverlayChange} onDraft={setOverlayDraft} />}
    </div></div>
    {active?.materialId && <MediaInfoBadge materialId={active.materialId} kind="video" />}
    <p className="ds-hint" role="status">{rendered ? '渲染成片预览 · 播放与下载 MP4 使用同一文件，包含交叠、画中画、字幕与混音。' : '编辑预览 · 交叠与画中画按输出帧和像素布局；渲染后可在同一时间轴核对最终画面与声音。'}</p>
    <div hidden>{audio.map(item => <PreviewAudio key={item.clip.id + ':' + item.materialId} item={item} frame={frame} fps={fps} playing={playing} volume={audioVolume} onError={setError} />)}</div>
    {error && <Alert tone="danger">{error}</Alert>}
  </section>;
}
