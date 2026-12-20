import {useCallback,useEffect,useState} from 'react';
import type {AssetImageVersions as Versions} from '@acp/contract/assets';
import {sdk,materialDownloadUrl,materialPosterUrl} from '../../api.ts';
import {Alert,Button,Card,MediaFrame,Section,StatusChip,useConfirm} from '../../design-system/index.ts';
import {ImagePreview,type PreviewItem} from '../../ImagePreview.tsx';
import {MediaInfoBadge} from '../../MediaInfoBadge.tsx';
import {ImageRefineActions} from '../../ImageRefineActions.tsx';
import {useImageRefine} from '../../image-refine.ts';
const labels={original:'原图',enhanced:'增强／编辑',upscale:'超分',regenerated:'2K 重生成'};
export function AssetImageVersions({assetId,onChanged}:{assetId:string;onChanged:()=>void}) {
 const [view,setView]=useState<Versions|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[preview,setPreview]=useState<PreviewItem[]|null>(null);
 const ask=useConfirm(),{state:refine}=useImageRefine(view?.current_material_id);
 const outputs=refine.status==='ready'?refine.view.refinements.map(r=>r.output_material_id).filter(Boolean).join(','):'';
 const load=useCallback(async()=>{try{const result=await sdk.assets.getAssetImageVersions(assetId);setView(result);setError('');}catch(e){setError(String((e as Error).message??e));}},[assetId]);
 useEffect(()=>{let live=true;void sdk.assets.getAssetImageVersions(assetId).then(r=>{if(live){setView(r);setError('');}}).catch(e=>{if(live)setError(String(e.message??e));});return()=>{live=false;};},[assetId,outputs]);
 async function select(materialId:string){
  if(!view||busy)return;
  if(!await ask({title:'设为当前使用版本',message:'确认后，人物档案主图和新任务的默认参考将使用这张图。原图及其他版本保留，已冻结的任务不变。',confirmLabel:'确认使用这个版本',cancelLabel:'取消'}))return;
  setBusy(true);setError('');try{setView(await sdk.assets.selectAssetImageVersion(assetId,{material_id:materialId,expected_subject_version:view.subject_version}));onChanged();}catch(e){setError(String((e as Error).message??e));}finally{setBusy(false);}
 }
 return <Section level={3} className="sg-section" title="人物图片版本" description="原图、增强图和超分图集中保留。只有你确认后，才切换主图与后续默认参考。">
  <div><Button size="sm" disabled={busy} onClick={()=>void load()}>刷新版本</Button></div>
  {error&&<Alert tone="danger" title="图片版本读取或切换失败">{error}</Alert>}
  {!view&&!error&&<p className="ds-hint">正在读取图片版本…</p>}
  {view&&!view.versions.length&&<p className="ds-hint">选定人物形象后，这里会展示同一人物的图片版本。</p>}
  <ul className="sg-candidates">{view?.versions.map(v=><Card as="li" variant="block" selected={v.material_id===view.current_material_id} className="sg-candidate" key={v.material_id}>
   <Button variant="quiet" className="is-media sg-preview-button" disabled={!v.available} aria-label={'预览'+labels[v.kind]} onClick={()=>setPreview([{url:materialDownloadUrl(v.material_id),materialId:v.material_id,kind:'image',caption:labels[v.kind]}])}><MediaFrame variant="print" ratio="tall" className="sg-shot"><img src={materialPosterUrl(v.material_id)} alt={labels[v.kind]} loading="lazy"/></MediaFrame></Button>
   <div className="sg-candidate-foot"><strong>{labels[v.kind]}</strong>{v.material_id===view.current_material_id&&<StatusChip tone="done">当前使用</StatusChip>}</div>
   <MediaInfoBadge materialId={v.material_id} kind="image"/>
   {!v.available?<p className="ds-hint">文件已不可用，保留来源记录，不能切换。</p>:v.material_id!==view.current_material_id&&<Button size="sm" disabled={busy} onClick={()=>void select(v.material_id)}>设为当前使用版本</Button>}
  </Card>)}</ul>
  {view?.current_material_id&&<ImageRefineActions materialId={view.current_material_id} label="当前人物版本" onOpenResult={(id,caption)=>setPreview([{url:materialDownloadUrl(id),materialId:id,kind:'image',caption}])}/>}
  {preview&&<ImagePreview items={preview} onClose={()=>setPreview(null)}/>}
 </Section>;
}
