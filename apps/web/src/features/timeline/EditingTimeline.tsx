import { compositionIssue } from '@acp/contract/timeline-composition';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, IconButton, Field, Inline, Input, Select, Timeline, TimelineTrack as TrackRow, TimelineRange, TimelineRuler } from '../../design-system/index.ts';
import type { TimelineEditOperation } from '@acp/contract';
import { UiIcon } from '../../UiIcon.tsx';
import { TimelineMediaBin, type TimelineAsset } from './TimelineMediaBin.tsx';
import { TimelineClipVisual } from './TimelineClipVisual.tsx';
import { TimelinePreview } from './TimelinePreview.tsx';
import { useTimelineSources } from './use-timeline-sources.ts';
import { applyTimelineEdits, frameAt, reorderVideo, splitClip, timecode, timelineItems, trimClip, type TimelineTrack, type EditClip } from '@acp/contract/timeline-edit';

export interface EditingTimelineProps { assets?: TimelineAsset[]; onImport?: () => void; header?: React.ReactNode; settings?: React.ReactNode; tracks: TimelineTrack[]; fps: number; ports?: Record<string, string>; width?: number; height?: number; locked?: boolean; renderedMaterialId?: string; onChange?: (tracks: TimelineTrack[]) => void; onSelect?: (trackId: string, clipId: string) => void }
const EMPTY_PORTS: Record<string, string> = {};
const KIND = { video: '视频', audio: '音轨', subtitle: '字幕' };

/** Reusable editorial UI: the caller owns saving, generation, versioning and all human decisions. */
export function EditingTimeline({ assets = [], onImport, header, settings, tracks, fps, ports = EMPTY_PORTS, width, height, locked, renderedMaterialId, onChange, onSelect }: EditingTimelineProps): JSX.Element {
  const { sources, error } = useTimelineSources(tracks, ports);
  const items = useMemo(() => timelineItems(tracks, sources, ports, fps), [tracks, sources, ports, fps]);
  const videos = items.filter(item => item.track.kind === 'video' && !item.clip.overlay), end = Math.max(0, ...videos.map(item => item.end));
  const total = Math.max(1, end);
  const [frame, setFrame] = useState(0), [playing, setPlaying] = useState(false), [zoom, setZoom] = useState(1), [selected, setSelected] = useState<string | null>(null);
  const [snap, setSnap] = useState(true), [tool, setTool] = useState<'select' | 'split'>('select'), [maxPreview, setMaxPreview] = useState(false);
  const [editError, setEditError] = useState('');
  const [renderedPreview, setRenderedPreview] = useState(false);
  useEffect(() => { setPlaying(false); setRenderedPreview(Boolean(renderedMaterialId)); }, [renderedMaterialId]);
  const previewItems = useMemo<EditClip[]>(() => renderedPreview && renderedMaterialId ? [{ track: { id: 'rendered', kind: 'video', clips: [] }, clip: { id: 'rendered', material_id: renderedMaterialId }, materialId: renderedMaterialId, start: 0, end, sourceStart: 0, sourceEnd: end / fps, known: end > 0 }] : items, [renderedPreview, renderedMaterialId, end, fps, items]);
  const [dragFrame, setDragFrame] = useState<number | null>(null);
  const acceptedTracks = useRef(JSON.stringify(tracks));
  const history = useRef<{ past: TimelineTrack[][]; future: TimelineTrack[][] }>({ past: [], future: [] });
  useEffect(()=>{const value=JSON.stringify(tracks);if(value!==acceptedTracks.current){history.current={past:[],future:[]};acceptedTracks.current=value;}},[tracks]);
  const drag = useRef<{ item: EditClip; edge?: 'start' | 'end'; origin: number; target: number; left: number; width: number } | null>(null);
  const selectedItem = items.find(item => item.clip.id === selected), editable = Boolean(onChange) && !locked;
  const compositionError = items.filter(item => item.track.kind === 'video').every(item => item.known) ? compositionIssue(items.filter(item => item.track.kind === 'video').map(item => ({ ...item.clip, frames: item.end - item.start })), fps) : null;
  const ready = videos.length > 0 && !compositionError && items.filter(item => item.track.kind === 'video').every(item => item.known && item.materialId);
  const firstSource = videos[0]?.materialId ? sources[videos[0].materialId] : undefined;
  const outputWidth = width || firstSource?.width, outputHeight = height || firstSource?.height;
  const position = Math.min(frame, Math.max(0, end - 1));
  const seek = (value: number) => { setPlaying(false); setFrame(Math.max(0, Math.min(Math.max(0, end - 1), Math.round(value)))); };
  const change = (next: TimelineTrack[]) => { if (!editable || JSON.stringify(next) === JSON.stringify(tracks)) return; try { next=applyTimelineEdits(tracks,[{op:'replace_tracks',tracks:next}],fps); } catch(cause){setEditError(String(cause));return;} history.current.past.push(tracks); if (history.current.past.length > 50) history.current.past.shift(); history.current.future = []; acceptedTracks.current=JSON.stringify(next); setPlaying(false); onChange?.(next); };
  const restore = (undo: boolean) => {
    const from = undo ? history.current.past : history.current.future, to = undo ? history.current.future : history.current.past, next = from.pop();
    if (next) { to.push(tracks); acceptedTracks.current=JSON.stringify(next); setPlaying(false); onChange?.(next); }
  };
  const edit = (ops: TimelineEditOperation[]) => { try { change(applyTimelineEdits(tracks, ops, fps)); setEditError(''); } catch (cause) { setEditError(String(cause)); } };
  const patch = (item: EditClip, values: Partial<EditClip['clip']>) => edit([{ op: 'update_clip', clip_id: item.clip.id, changes: Object.fromEntries(Object.entries(values).filter(([,value]) => value !== undefined)), unset: Object.keys(values).filter(key => values[key as keyof typeof values] === undefined) as (keyof Omit<EditClip['clip'], 'id'>)[] }]);
  const addAsset = (asset: TimelineAsset, targetTrack?: string, at = position) => {
    const target = tracks.find(track => track.id === targetTrack) ?? tracks.find(track => !track.locked && track.kind === asset.kind && !track.clips.some(clip => clip.overlay));
    if (target && target.kind!==asset.kind) {setEditError('请选择相同素材类型的轨道');return;}
    const id = crypto.randomUUID(), clip = { id, name: asset.name, material_id: asset.id, ...(asset.kind !== 'video' ? { at_seconds: at / fps } : {}), ...(target?.clips.some(clip => clip.overlay) ? { at_seconds: at / fps, overlay: {x:.65,y:.05,width:.3,height:.3} } : {}) };
    edit(target ? [{op:'add_clip',track_id:target.id,clip}] : [{op:'add_track',track:{id:crypto.randomUUID(),name:KIND[asset.kind],kind:asset.kind,clips:[clip]}}]); setSelected(id);
  };
  const label = (item: EditClip) => item.clip.name || item.clip.text || assets.find(asset => asset.id === item.materialId)?.name || KIND[item.track.kind] + '片段 ' + (items.filter(entry => entry.track.kind === item.track.kind).findIndex(entry => entry.clip.id === item.clip.id) + 1);
  const point = (clientX: number, bounds: { left: number; width: number }) => Math.max(0, Math.min(total, Math.round((clientX - bounds.left) / bounds.width * total)));
  const dragStart = (event: React.PointerEvent, item: EditClip, edge?: 'start' | 'end') => {
    setSelected(item.clip.id); setPlaying(false);
    if (!editable || item.track.locked || tool === 'split' || !item.known || !item.materialId) return;
    event.preventDefault(); event.stopPropagation();
    const row = event.currentTarget.closest('.edit-timeline-row')!;
    const bounds = row.getBoundingClientRect(), origin = point(event.clientX, bounds);
    drag.current = { item, edge, origin, target: origin, left: bounds.left, width: bounds.width };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const dragMove = (event: React.PointerEvent) => { const value = drag.current; if (!value) return; value.target = point(event.clientX, value); if (snap && !value.edge) { const nearby = [position, ...items.filter(item => item.clip.id !== value.item.clip.id).flatMap(item => [item.start, item.end])].find(frame => Math.abs(frame - value.target) < total / value.width * 8); if (nearby !== undefined) value.target = nearby; } setDragFrame(value.target); };
  const dragEnd = () => {
    const value = drag.current; drag.current = null; setDragFrame(null); if (!value || value.origin === value.target) return;
    const { item } = value;
    if (value.edge) { const duration = item.materialId ? sources[item.materialId]?.duration : undefined; if (duration) patch(item, trimClip(item.clip, value.edge, value.target - value.origin, duration, fps)); }
    else if (item.track.kind === 'video' && !item.clip.overlay) change(reorderVideo(tracks, item.clip.id, value.target, items));
    else patch(item, { at_seconds: Math.max(0, item.start + value.target - value.origin) / fps });
  };
  const ticks = Array.from({ length: 9 }, (_, index) => ({ id: index, left: index / 8 * 100, label: timecode(Math.round(total * index / 8), fps) }));
  return <section className={"editing-timeline" + (maxPreview ? " is-preview-max" : "")} aria-label="通用剪辑时间轴" onKeyDown={event => {
    if ((event.target as HTMLElement).closest('input,textarea,select,[role=combobox]')) return;
    if (event.code === 'Space' && (event.target as HTMLElement).closest('button') && !(event.target as HTMLElement).closest('.edit-clip')) return;
    if (event.code === 'Space') { event.preventDefault(); if (ready) setPlaying(value => !value); }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); seek(position + (event.key === 'ArrowLeft' ? -1 : 1)); }
    if (editable && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') { event.preventDefault(); restore(!event.shiftKey); }
  }}>
    {header}
    <div className="edit-workbench-top"><TimelineMediaBin assets={assets} disabled={!editable} onAdd={(asset,trackId,fraction)=>addAsset(asset,trackId,fraction===undefined?position:Math.round(total*fraction))} onImport={onImport} />
    <div className="edit-monitor-pane"><header className="edit-pane-head"><strong>预览</strong><span>{outputWidth ?? '—'} × {outputHeight ?? '—'} · {fps} fps</span><IconButton size="sm" variant="quiet" icon={maxPreview ? 'minimize' : 'maximize'} aria-label="最大化剪辑预览" onClick={() => setMaxPreview(value => !value)} /></header>
    <TimelinePreview rendered={renderedPreview && Boolean(renderedMaterialId)} items={previewItems} frame={position} fps={fps} playing={playing} onFrame={setFrame} onPlaying={setPlaying} width={outputWidth} height={outputHeight} selected={selected} onOverlayChange={editable && !(renderedPreview && renderedMaterialId) ? (item, overlay) => patch(item, { overlay }) : undefined} />
    <div className="edit-transport" aria-label="预览播放控制"><IconButton size="sm" variant="quiet" icon="skipBack" aria-label="首帧" disabled={!ready} onClick={() => seek(0)} /><IconButton size="sm" variant="quiet" icon="chevronLeft" aria-label="上一帧" disabled={!ready || position === 0} onClick={() => seek(position-1)} /><IconButton size="sm" variant="primary" icon={playing ? 'pause' : 'play'} aria-label={playing ? '暂停剪辑预览' : '播放剪辑预览'} disabled={!ready} onClick={() => { if (!playing && position >= end-1) setFrame(0); setPlaying(value => !value); }} /><IconButton size="sm" variant="quiet" icon="chevronRight" aria-label="下一帧" disabled={!ready || position >= end-1} onClick={() => seek(position+1)} /><IconButton size="sm" variant="quiet" icon="skipForward" aria-label="末帧" disabled={!ready} onClick={() => seek(end-1)} /><span className="edit-timecode" aria-label="当前时间码">{timecode(position,fps)} <small>/ {timecode(end,fps)}</small></span>{renderedMaterialId && <Button size="sm" variant="quiet" onClick={() => {setPlaying(false);setRenderedPreview(value=>!value);}}>{renderedPreview ? '源片预览' : '最终成片'}</Button>}</div>
    </div><aside className="edit-properties" aria-label="片段属性"><header className="edit-pane-head"><strong>属性</strong><span>{selectedItem ? KIND[selectedItem.track.kind] : '项目'}</span></header><div className="edit-properties-body">    {selectedItem && <div className="edit-inspector">
      <strong>{label(selectedItem)}</strong>
      {editable && <Field label="片段名称"><Input aria-label="片段名称" value={selectedItem.clip.name ?? label(selectedItem)} disabled={selectedItem.track.locked} onChange={event => patch(selectedItem, { name: event.target.value })} /></Field>}
      {selectedItem.track.kind === 'subtitle' && editable && <><Field label="字幕内容"><Input aria-label="字幕内容" value={selectedItem.clip.text ?? ''} disabled={selectedItem.track.locked} onChange={event => patch(selectedItem, {text:event.target.value})} /></Field><Field label="字幕时长（秒）"><Input aria-label="字幕时长" type="number" min={1/fps} step={1/fps} value={selectedItem.clip.duration_seconds ?? 2} onChange={event => patch(selectedItem,{duration_seconds:Number(event.target.value)})} /></Field></>}
      {onSelect && <Button size="sm" disabled={!editable || selectedItem.track.locked} onClick={() => onSelect(selectedItem.track.id, selectedItem.clip.id)}>选择片段素材</Button>}
      {editable && <fieldset disabled={selectedItem.track.locked}><Field label="源入点（帧）"><Input aria-label="所选片段入点" type="number" min={0} step={1} key={selectedItem.clip.id+':in:'+selectedItem.sourceStart} defaultValue={frameAt(selectedItem.sourceStart,fps)} onBlur={event => {patch(selectedItem, { trim_start_seconds: Number(event.target.value) / fps });event.currentTarget.value=String(frameAt(selectedItem.sourceStart,fps));}} /></Field>
        <Field label="源出点（帧）"><Input aria-label="所选片段出点" type="number" min={0} step={1} key={selectedItem.clip.id+':out:'+selectedItem.sourceEnd} defaultValue={selectedItem.known ? frameAt(selectedItem.sourceEnd,fps) : ''} onBlur={event => {patch(selectedItem, { trim_end_seconds: Number(event.target.value) / fps });event.currentTarget.value=String(frameAt(selectedItem.sourceEnd,fps));}} /></Field>
        {(selectedItem.track.kind !== 'video' || selectedItem.clip.overlay) && <Field label="时间轴位置（帧）"><Input aria-label="所选片段位置" type="number" min={0} step={1} value={selectedItem.start} onChange={event => patch(selectedItem, { at_seconds: Number(event.target.value) / fps })} /></Field>}
        {selectedItem.track.kind === 'audio' && <Field label="增益"><Input aria-label="音轨增益" type="number" min={0} max={4} step={.1} value={selectedItem.clip.gain ?? 1} onChange={event => patch(selectedItem, { gain: Number(event.target.value) })} /></Field>}
        {selectedItem.track.kind === 'video' && !selectedItem.clip.overlay && <>
          <Field label="与前片交叠（帧）"><Input aria-label="交叠叠化帧数" type="number" min={0} max={600} step={1} disabled={videos[0]?.clip.id === selectedItem.clip.id} value={selectedItem.clip.transition_frames ?? 0} onChange={event => patch(selectedItem, { transition_frames: Number(event.target.value) || undefined })} /></Field>
          <Button size="sm" onClick={() => { const id = crypto.randomUUID(); const clip = { ...selectedItem.clip, id, transition_frames: undefined, fade_in_frames: undefined, fade_out_frames: undefined, at_seconds: position / fps, trim_end_seconds: Math.min(selectedItem.sourceEnd, selectedItem.sourceStart + (end - position) / fps), overlay: { x: .65, y: .05, width: .3, height: .3 } }; change([...tracks, { id: 'pip-' + id, kind: 'video', clips: [clip] }]); setSelected(id); }}>复制为画中画</Button>
        </>}
        {selectedItem.clip.overlay && <>
          {(['x', 'y', 'width', 'height'] as const).map(key => <Field key={key} label={({ x: '画中画横坐标', y: '画中画纵坐标', width: '画中画宽度', height: '画中画高度' })[key] + '（%）'}><Input aria-label={'画中画' + key} type="number" min={key === 'width' || key === 'height' ? 1 : 0} max={100} step={1} value={Number((selectedItem.clip.overlay![key] * 100).toFixed(2))} onChange={event => { const rect = { ...selectedItem.clip.overlay!, [key]: Number(event.target.value) / 100 }; rect.width = Math.min(1 - rect.x, rect.width); rect.height = Math.min(1 - rect.y, rect.height); if (rect.width > 0 && rect.height > 0) patch(selectedItem, { overlay: rect }); }} /></Field>)}
          <Button size="sm" onClick={() => change(tracks.map(track => ({ ...track, clips: track.clips.filter(clip => clip.id !== selectedItem.clip.id) })))}>删除画中画</Button>
        </>}
        {selectedItem.track.kind === 'video' && <><Button size="sm" disabled={splitClip(tracks, selectedItem, position, fps, 'split-preview') === tracks} onClick={() => change(splitClip(tracks, selectedItem, position, fps, crypto.randomUUID()))}>在播放头处分割</Button>
          <Field label="淡入（帧）"><Input aria-label="淡入帧数" type="number" min={0} max={600} step={1} value={selectedItem.clip.fade_in_frames ?? 0} onChange={event => patch(selectedItem, { fade_in_frames: Number(event.target.value) || undefined })} /></Field>
          <Field label="淡出（帧）"><Input aria-label="淡出帧数" type="number" min={0} max={600} step={1} value={selectedItem.clip.fade_out_frames ?? 0} onChange={event => patch(selectedItem, { fade_out_frames: Number(event.target.value) || undefined })} /></Field></>}
        <Button size="sm" variant="quiet" icon="trash" onClick={() => edit([{op:'remove_clip',clip_id:selectedItem.clip.id}])}>删除片段</Button>
      </fieldset>}
    </div>}
{!selectedItem && <p className="ds-hint">选择时间轴中的片段，调整裁切、叠化和画中画。</p>}{settings}</div></aside></div>
    <div className="edit-toolbar"><IconButton size="sm" variant="quiet" icon="crosshair" aria-label="选择工具" aria-pressed={tool==='select'} onClick={() => setTool('select')} /><IconButton size="sm" variant="quiet" icon="scissors" aria-label="分割工具" aria-pressed={tool==='split'} disabled={!editable} onClick={() => setTool(value=>value==='split'?'select':'split')} /><IconButton size="sm" variant="quiet" icon="magnet" aria-label="吸附" aria-pressed={snap} onClick={() => setSnap(value=>!value)} /><span className="edit-toolbar-divider" /><IconButton size="sm" variant="quiet" icon="undo" aria-label="撤销" disabled={!editable || !history.current.past.length} onClick={() => restore(true)} /><IconButton size="sm" variant="quiet" icon="redo" aria-label="重做" disabled={!editable || !history.current.future.length} onClick={() => restore(false)} />{editable && <Button size="sm" variant="quiet" icon="type" onClick={() => edit([{op:'add_track',track:{id:crypto.randomUUID(),name:'字幕',kind:'subtitle',clips:[{id:crypto.randomUUID(),text:'输入字幕',at_seconds:position/fps,duration_seconds:2}]}}])}>字幕</Button>}<span className="edit-toolbar-spacer"/><span>{tracks.length} 轨 · {items.length} 片段</span><label className="edit-zoom">缩放 <input aria-label="时间轴缩放" type="range" min={.5} max={4} step={.5} value={zoom} onChange={event=>setZoom(Number(event.target.value))}/><span>{zoom}×</span></label><label className="edit-frame-jump">帧 <Input aria-label="目标帧" type="number" min={0} max={Math.max(0,end-1)} value={position} onChange={event=>seek(Number(event.target.value))}/></label></div>
    {editError && <Alert tone="danger">{editError}</Alert>}
    {error && <Alert tone="danger">{error}</Alert>}
    {compositionError && <Alert tone="danger">{compositionError}</Alert>}
    {!ready && videos.length > 0 && <p className="ds-hint">正在读取真实素材时长；缺少素材或读取失败时不能播放。</p>}
    <div className="edit-sequence"><div className="edit-track-headers"><div className="edit-track-header-ruler">轨道</div>{tracks.map((track,index) => <div className="edit-track-header" key={track.id}><UiIcon name={track.kind==='audio'?'music':track.kind==='subtitle'?'type':track.clips.some(clip=>clip.overlay)?'layers':'film'} size={16}/><strong>{track.name || (track.clips.some(clip=>clip.overlay)?'画中画':KIND[track.kind]) + ' ' + (index+1)}</strong><div className="edit-track-switches">{track.kind!=='audio' && <Button size="sm" variant="quiet" icon={track.hidden?'eyeOff':'eye'} aria-label={(track.hidden?'显示':'隐藏')+'轨道 '+track.id} aria-pressed={Boolean(track.hidden)} disabled={!editable} onClick={()=>edit([{op:'update_track',track_id:track.id,changes:{hidden:!track.hidden}}])}/>}<Button size="sm" variant="quiet" icon={track.locked?'lock':'unlock'} aria-label={(track.locked?'解锁':'锁定')+'轨道 '+track.id} disabled={!editable} onClick={()=>edit([{op:'update_track',track_id:track.id,changes:{locked:!track.locked}}])}/><IconButton size="sm" variant="quiet" icon="audio" aria-label={(track.muted?'取消静音':'静音')+'轨道 '+track.id} aria-pressed={Boolean(track.muted)} disabled={!editable} onClick={()=>edit([{op:'update_track',track_id:track.id,changes:{muted:!track.muted}}])}/></div></div>)}</div><Timeline label="剪辑轨道，可横向滚动" minUnits={Math.max(12, total / fps * zoom)}>
      <TrackRow className="edit-playhead-row"><input className="edit-playhead-input" aria-label="拖动播放头" type="range" min={0} max={Math.max(0, end - 1)} step={1} value={position} onChange={event => seek(Number(event.target.value))} />
        <TimelineRange className="edit-playhead" left={position / total * 100} width={0} aria-hidden="true" /></TrackRow>
      <TimelineRuler ticks={ticks} />
      {tracks.map(track => <React.Fragment key={track.id}>
        <TrackRow className="edit-timeline-row" data-timeline-track={track.id} aria-label={KIND[track.kind] + '轨道'} onClick={event => { if (event.target === event.currentTarget) seek(point(event.clientX, event.currentTarget.getBoundingClientRect())); }}>
          {items.filter(item => item.track.id === track.id).map(item => <TimelineRange key={item.clip.id} left={item.start / total * 100} width={(item.end - item.start) / total * 100} className={'edit-range is-' + track.kind + (selected === item.clip.id ? ' is-selected' : '') + (track.hidden ? ' is-hidden' : '') + (track.locked ? ' is-locked' : '')}>
            <button type="button" className="edit-clip" aria-label={KIND[track.kind] + '片段 ' + item.clip.id} aria-pressed={selected === item.clip.id} onPointerDown={event => dragStart(event, item)} onPointerMove={dragMove} onPointerUp={dragEnd} onPointerCancel={() => { drag.current = null; setDragFrame(null); }}
              onKeyDown={event => {
                if (!editable || track.locked || !event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
                event.preventDefault(); event.stopPropagation();
                const step = event.key === 'ArrowLeft' ? -1 : 1;
                if (track.kind === 'video' && !item.clip.overlay) { const ordered = items.filter(entry => entry.track.kind === 'video' && !entry.clip.overlay), index = ordered.findIndex(entry => entry.clip.id === item.clip.id), target = ordered[index + step]; if (target) change(reorderVideo(tracks, item.clip.id, step < 0 ? target.start : target.end, items)); }
                else patch(item, { at_seconds: Math.max(0, item.start + step) / fps });
              }} onClick={event => { setSelected(item.clip.id); if (tool==='split' && editable && !track.locked) { const cut=point(event.clientX,event.currentTarget.closest('.edit-timeline-row')!.getBoundingClientRect()); const known={...item.clip,trim_start_seconds:item.sourceStart,trim_end_seconds:item.sourceEnd}; try { const next=applyTimelineEdits(tracks,[{op:'update_clip',clip_id:item.clip.id,changes:known},{op:'split_clip',clip_id:item.clip.id,source_frame:Math.round((item.sourceStart+(cut-item.start)/fps)*fps),right_id:crypto.randomUUID()}],fps);change(next); } catch(cause){setEditError(String(cause));} } else seek(item.start); }} title={(item.clip.text || item.materialId || '未选择素材') + ' · ' + timecode(item.start, fps) + '–' + timecode(item.end, fps)}>
              {item.clip.transition_frames && <TimelineRange className="edit-dissolve" left={0} width={item.clip.transition_frames / Math.max(1,item.end-item.start)*100} aria-label={'交叠叠化 '+item.clip.transition_frames+' 帧'}><UiIcon name="layers" size={12}/></TimelineRange>}<TimelineClipVisual id={item.materialId} kind={track.kind} sourceStart={item.sourceStart} sourceEnd={item.sourceEnd}/><span className="edit-clip-name">{label(item)}</span><small>{item.known ? timecode(item.end - item.start, fps) : '时长未读出'}</small>
              {item.clip.transition_frames && <small>交叠叠化 {item.clip.transition_frames} 帧</small>}
              {item.clip.overlay && <small>画中画 · {Math.round(item.clip.overlay.width * 100)}% × {Math.round(item.clip.overlay.height * 100)}%</small>}
              {(item.clip.fade_in_frames || item.clip.fade_out_frames) && <small>淡入 {item.clip.fade_in_frames ?? 0} / 淡出 {item.clip.fade_out_frames ?? 0} 帧</small>}
            </button>
            {editable && !track.locked && item.known && track.kind !== 'subtitle' && (['start', 'end'] as const).map(edge => <button key={edge} type="button" className={'edit-trim is-' + edge} aria-label={(edge === 'start' ? '拖动入点 ' : '拖动出点 ') + item.clip.id} onPointerDown={event => dragStart(event, item, edge)} onPointerMove={dragMove} onPointerUp={dragEnd} onPointerCancel={() => { drag.current = null; setDragFrame(null); }} onKeyDown={event => { if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return; event.preventDefault(); event.stopPropagation(); const duration = item.materialId ? sources[item.materialId]?.duration : undefined; if (duration) patch(item, trimClip(item.clip, edge, event.key === 'ArrowLeft' ? -1 : 1, duration, fps)); }} />)}
          </TimelineRange>)}
          <TimelineRange className="edit-playhead" left={(dragFrame ?? position) / total * 100} width={0} aria-hidden="true" />
        </TrackRow>
      </React.Fragment>)}
    </Timeline></div>
    <p className="ds-hint">{locked ? '原曲帧区间已锁定，时间轴可定位和播放；裁切、排序与混音保留原规则。' : editable ? '拖动主视频重排；两端裁切；音轨、字幕与画中画可拖动定位。选择主片设置交叠或复制为画中画，预览框可拖动位置和右下角大小。方向键逐帧，空格播放，Ctrl+Z 撤销；片段 Alt+方向键移动，两端按钮方向键裁切。' : '冻结版本只读，可拖动播放头并预览；另存剪辑后编辑新版本。'}</p>
  </section>;
}
