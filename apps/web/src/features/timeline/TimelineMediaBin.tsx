import { useMemo, useRef, useState } from 'react';
import { Button, Input, Tabs } from '../../design-system/index.ts';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { UiIcon } from '../../UiIcon.tsx';
import { materialPosterUrl } from '../../api.ts';
export interface TimelineAsset { id: string; name: string; kind: 'video' | 'audio' | 'subtitle' }
export function TimelineMediaBin({ assets, disabled, onAdd, onImport }: { assets: TimelineAsset[]; disabled?: boolean; onAdd: (asset: TimelineAsset, trackId?: string, position?: number) => void; onImport?: () => void }) {
  const [filter, setFilter] = useState('all'), [search, setSearch] = useState('');
  const drag = useRef<{asset:TimelineAsset;x:number;y:number;moved:boolean}|null>(null);
  const [dragging,setDragging] = useState<string|null>(null);
  const visible = useMemo(() => assets.filter(asset => (filter === 'all' || asset.kind === filter) && asset.name.toLowerCase().includes(search.toLowerCase())), [assets, filter, search]);
  return <aside className="edit-media-bin" aria-label="剪辑素材库"><header className="edit-pane-head"><strong>素材库</strong><span>{assets.length} 项</span>{onImport && <Button size="sm" variant="quiet" icon="upload" disabled={disabled} onClick={onImport}>导入</Button>}</header>
    <div className="edit-bin-tools"><Tabs aria-label="素材类型" value={filter} onChange={setFilter} items={[{value:'all',label:'全部'},{value:'video',label:'视频'},{value:'audio',label:'音频'},{value:'subtitle',label:'字幕'}]} /><Input aria-label="搜索剪辑素材" placeholder="搜索素材…" value={search} onChange={event => setSearch(event.target.value)} /></div>
    <div className="edit-asset-grid">{visible.map(asset => <button key={asset.id} type="button" className={'edit-asset'+(dragging===asset.id?' is-dragging':'')} disabled={disabled} onPointerDown={event=>{if(event.button!==0)return;drag.current={asset,x:event.clientX,y:event.clientY,moved:false};event.currentTarget.setPointerCapture(event.pointerId);}} onPointerMove={event=>{if(drag.current && Math.hypot(event.clientX-drag.current.x,event.clientY-drag.current.y)>6){drag.current.moved=true;setDragging(asset.id);}}} onPointerUp={event=>{const value=drag.current;drag.current=null;setDragging(null);if(!value)return;if(!value.moved){onAdd(asset);return;}const row=document.elementFromPoint(event.clientX,event.clientY)?.closest<HTMLElement>('[data-timeline-track]');if(row){const rect=row.getBoundingClientRect();onAdd(asset,row.dataset.timelineTrack,Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width)));}}} onPointerCancel={()=>{drag.current=null;setDragging(null);}} onClick={event=>{if(event.detail===0)onAdd(asset);}} aria-label={'添加素材 ' + asset.name} title="点击添加到时间轴，也可拖入轨道">
      <div className="edit-asset-image">{asset.kind === 'video' ? <img draggable={false} src={materialPosterUrl(asset.id)} alt="" loading="lazy" /> : <UiIcon name={asset.kind === 'audio' ? 'music' : 'type'} size={28} />}<span className="edit-asset-add"><UiIcon name="plus" size={14} /></span></div><span>{asset.name}</span>{asset.kind==='video' ? <MediaInfoBadge materialId={asset.id} kind="video" variant="compact"/> : <small>{asset.kind==='audio'?'音频素材':'字幕素材'}</small>}</button>)}</div>
    {!visible.length && <p className="ds-hint edit-bin-empty">{assets.length ? '没有匹配的素材。' : '导入素材，或连接画布中的视频和音轨。'}</p>}
    <p className="ds-hint edit-bin-foot">点击素材添加 · 拖入轨道定位</p>
  </aside>;
}
