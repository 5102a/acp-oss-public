import React, { useEffect, useState } from 'react';
import type { AttentionDimension, AttentionEvaluation, AttentionList, AttentionRubric } from '@acp/contract/distribution';
import {materialDownloadUrl,materialPosterUrl} from '../../runtime-api.ts';
import {evaluationReportsApi} from './evaluation-reports-api.ts';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { ImagePreview } from '../../ImagePreview.tsx';
import { ContentCard, CardGrid, Inline, Alert, Button, Card, Dialog, DrawerSection, EmptyState, Loading, MediaFrame, Page, PageHeader, Pagination, ScoreMeter, StatusChip } from '../../design-system/index.ts';
import { useListPreferences } from '../../design-system/ListPreferences.tsx';
import './attention-reports.css';
import {ReleaseEvaluationReports} from './ReleaseEvaluationReports.tsx';

const dimensions:Record<AttentionDimension,string>={recognition:'一眼识别',relevance:'受众契合',motivation:'点击动机',readability:'缩图可读',complementarity:'图文互补',opening:'开场吸引',continuity:'追看期待',fulfillment:'内容兑现',title_craft:'名称质感'};
const platforms:Record<string,string>={douyin:'抖音',kuaishou:'快手',bilibili:'B站',xiaohongshu:'小红书',hongguo:'红果',qishui:'汽水音乐',tencent:'腾讯音乐',netease:'网易云音乐'};
const entries={card:'卡片入口',autoplay:'自动播放',series:'剧集入口'};
type Summary=AttentionList['items'][number];
function Verdict({ gate }: { gate:AttentionEvaluation['gate'] }) {
  return <StatusChip tone={gate.passed?'done':'fail'}>{gate.state==='failed'?'评分失败':gate.passed?'已评分 · 达标':'已评分 · 未达标'}</StatusChip>;
}
function Cover({ row }: { row:Summary }) {
  return <div className="attention-cover"><MediaFrame variant="print" ratio={row.snapshot.aspect_ratio==='16:9'?'wide':row.snapshot.aspect_ratio==='1:1'?'square':'tall'}>
    {row.cover_material_id?<img src={materialPosterUrl(row.cover_material_id)} alt={`${row.snapshot.work_title}的评测封面`} loading="lazy" decoding="async" />:<span className="ds-hint">封面未入库</span>}
  </MediaFrame><MediaInfoBadge materialId={row.cover_material_id} kind="image" /></div>;
}

export function AttentionReports(props:{searchTerm?:string}):JSX.Element{const q=new URLSearchParams(window.location.search);return q.has('legacy')||q.get('report')?.startsWith('attention_')?<LegacyAttentionReports {...props}/>:<ReleaseEvaluationReports {...props}/>;}
function LegacyAttentionReports({ searchTerm='' }: { searchTerm?:string }):JSX.Element {
  const params=new URLSearchParams(window.location.search),work=params.get('work')??undefined;
  const [selected,setSelected]=useState<string|null>(params.get('report'));
  const [page,setPage]=useState(1),{pageSize}=useListPreferences();
  const [list,setList]=useState<AttentionList|null>(null),[rubric,setRubric]=useState<AttentionRubric|null>(null);
  const [detail,setDetail]=useState<AttentionEvaluation|null>(null),[error,setError]=useState(''),[detailError,setDetailError]=useState('');
  const [loading,setLoading]=useState(true),[revision,setRevision]=useState(0);
  useEffect(()=>{let live=true;void evaluationReportsApi.getAttentionRubric().then(r=>{if(live)setRubric(r);}).catch(()=>{});return()=>{live=false;};},[revision]);
  useEffect(()=>{setPage(1);},[work,pageSize]);
  useEffect(()=>{
    let live=true;setLoading(true);setError('');
    void evaluationReportsApi.listAttentionEvaluations({work_title:work,limit:pageSize,offset:(page-1)*pageSize}).then(r=>{if(live)setList(r);}).catch(e=>{if(live)setError(String(e.message??e));}).finally(()=>{if(live)setLoading(false);});
    return()=>{live=false;};
  },[work,page,pageSize,revision]);
  useEffect(()=>{
    let live=true;setDetail(null);setDetailError('');if(selected)void evaluationReportsApi.getAttentionEvaluation(selected).then(r=>{if(live)setDetail(r);}).catch(e=>{if(live)setDetailError(String(e.message??e));});
    return()=>{live=false;};
  },[selected,revision]);
  function select(id:string|null){setSelected(id);const url=new URL(window.location.href);if(id)url.searchParams.set('report',id);else url.searchParams.delete('report');window.history.replaceState(null,'',url);}
  const rows=list?.items.filter(r=>`${r.snapshot.work_title} ${r.snapshot.title} ${platforms[r.snapshot.platform]}`.includes(searchTerm.trim()))??[];
  const current=list?.items.find(r=>r.evaluation_id===selected);
  return <Page>
    <PageHeader title="历史入口评测" subtitle={work??(list?`${list.total} 个发布版本`:undefined)} actions={<Button size="sm" onClick={()=>setRevision(r=>r+1)}>刷新</Button>}>
      <p className="ds-hint">这些是旧入口评测记录，不能作为独立内容质量与入口双项准出凭证。完整历史结论保留。</p>
    </PageHeader>
    {error?<Alert tone="danger" title="评测读取失败">{error}<Button size="sm" onClick={()=>setRevision(r=>r+1)}>重试</Button></Alert>:loading?<Loading block label="正在读取评测…" />:<>
      {Boolean(list?.unreadable_count)&&<Alert tone="warn">有 {list!.unreadable_count} 条记录损坏，不能据此确认达标。</Alert>}
      {rows.length===0?<EmptyState title="暂无匹配的评测">发布前完成独立双审后，报告会自动出现在这里。</EmptyState>:<CardGrid>{rows.map(row=><ContentCard key={row.evaluation_id} className="attention-card" title={row.snapshot.work_title}
 media={<Cover row={row} />} badges={<Verdict gate={row.gate} />}
 actions={<Button onClick={()=>select(row.evaluation_id)} aria-label={'查看'+row.snapshot.work_title+'封面'+row.snapshot.cover_sha256.slice(0,6)+'评测'}>查看评测</Button>}>
 <strong className="attention-total">{row.gate.total??'—'}<small> / 100</small></strong>
 <p className="ds-hint">{platforms[row.snapshot.platform]} · {entries[row.snapshot.entry]}</p>
 <p className="ds-hint">{new Date(row.created_at).toLocaleDateString('zh-CN')}{row.snapshot.title!==row.snapshot.work_title&&<span title={row.snapshot.title}> · {row.snapshot.title}</span>}</p>
</ContentCard>)}</CardGrid>}
      {list&&<Pagination page={page} pages={Math.max(1,Math.ceil(list.total/pageSize))} setPage={setPage} pageSize={pageSize} total={list.total} label="评测分页" />}
      {searchTerm&&<p className="ds-hint">搜索当前页；按作品查看可从歌曲发行页进入。</p>}
    </>}
    <Dialog open={selected!==null} onClose={()=>select(null)} title={detail?`${detail.input.snapshot.work_title} · 发布评测`:'发布评测'} size="large" closeOnOverlay className="attention-dialog">
      {detailError?<Alert tone="danger" title="报告读取失败">{detailError}<Button size="sm" onClick={()=>setRevision(r=>r+1)}>重试</Button></Alert>:!detail?<Loading block label="正在读取报告…" />:<Report detail={detail} summary={current??{...detail,snapshot:detail.input.snapshot,cover_material_id:detail.cover_material_id??null}} rubric={rubric} />}
    </Dialog>
  </Page>;
}

function Report({detail,summary,rubric}:{detail:AttentionEvaluation;summary?:Summary;rubric:AttentionRubric|null}) {
  const [preview,setPreview]=useState(false);
  const {snapshot,reviews,evidence}=detail.input,gate=summary?.gate??detail.gate;
  const changes=gate.scores.flatMap(d=>reviews.flatMap((r,i)=>r.scores.filter(s=>s.dimension===d.dimension&&s.score<3).map(s=>({dimension:d.dimension,reason:s.reason,reviewer:i+1}))));
  return <><div className="attention-report-layout">
    <DrawerSection className="attention-overview"><div className="attention-report-head">
      {summary?<Cover row={summary} />:<div className="ds-hint">封面见评测列表</div>}
      <div><Verdict gate={gate} /><p className="attention-total">{gate.total??'—'}<small> / 100</small></p><p>{snapshot.title}</p><p className="ds-hint">{platforms[snapshot.platform]} · {entries[snapshot.entry]} · {snapshot.aspect_ratio}</p>{summary?.cover_material_id&&<Button size="sm" onClick={()=>setPreview(true)}>放大封面</Button>}</div>
    </div><p className="ds-hint">这是当前包装的评审分，尚无真实点击率校准。达标也需完成发行预检及本人授权。</p></DrawerSection>
    <DrawerSection title="结论与待改项" className="attention-verdict">
      {detail.rubric_version!==rubric?.version&&<Alert tone="warn">历史评分仅供回看，发布前须按当前标准复审。</Alert>}
      {changes.length?<ul className="attention-reasons">{changes.map((c,i)=><li key={i}><strong>{dimensions[c.dimension]} · 评审 {c.reviewer}</strong><p>{c.reason}</p></li>)}</ul>:gate.passed?<p>本报告各项达标；发布时仍核对当前版本的最新评测。</p>:<Alert tone="warn">{gate.findings.join('；')}</Alert>}
      <p>{detail.input.discussion.summary}</p>
    </DrawerSection>
    <DrawerSection title="维度评分" aside="双审均值 · 满分 4" className="attention-scores">
      <div className="attention-dimensions">{gate.scores.map(d=>{
        const scores=reviews.map(r=>r.scores.find(s=>s.dimension===d.dimension)),warning=scores.some(s=>!s||s.score<3);
        return <div className="attention-dimension" key={d.dimension}><Inline  justify="between"><strong>{dimensions[d.dimension]}</strong><span className="ds-hint">权重 {d.weight}%</span></Inline>{d.score===null?<StatusChip>{scores.every(Boolean)?'证据不足':'未评'}</StatusChip>:<ScoreMeter value={d.score} label={dimensions[d.dimension]} warning={warning} />}<span className="ds-hint">主审 {scores[0]?.score??'未评'} · 复核 {scores[1]?.score??'未评'}{warning?' · 未达标':''}</span></div>;
      })}</div>
    </DrawerSection>
    <DrawerSection title="目标受众" className="attention-audience"><p>{snapshot.audience.interests}</p><p className="ds-hint">{snapshot.audience.motivation} · {({new:'新受众',familiar:'熟悉账号的受众',mixed:'新老受众'})[snapshot.audience.familiarity]}</p></DrawerSection>
    <DrawerSection className="attention-evidence"><details><summary>评分依据与证据</summary>
      <p>{detail.input.content_summary}</p>
      {gate.scores.map(d=><section key={d.dimension}><h4>{dimensions[d.dimension]}</h4><p className="ds-hint">{rubric?.profiles[snapshot.entry]?.find(p=>p.dimension===d.dimension)?.criteria}</p>{reviews.map((r,i)=>{const s=r.scores.find(s=>s.dimension===d.dimension);return <div key={r.reviewer_id}><p>评审 {i+1} · {s?.score??'未评'} 分：{s?.reason}<span className="ds-hint"> [{s?.evidence_ids.join('、')}]</span></p>{s?.checks?.map(c=><p key={c.id}>{c.passed?'✓ 满足':'× 未满足'} {c.id} · {rubric?.checklists[d.dimension]?.[c.id]}：{c.observation} [{c.evidence_ids.join('、')}]</p>)}</div>;})}</section>)}
      {evidence.map(e=><div key={e.id}><strong>{e.id}</strong><p>{e.observation}</p><p className="ds-hint">{e.locator} · {e.source}</p></div>)}
      <p>交叉讨论：{detail.input.discussion.summary}</p>
    </details></DrawerSection>
    <DrawerSection className="attention-technical"><details><summary>标准、版本与原始记录</summary><p>{rubric?.policy_note??'标准暂未读取，请刷新重试。'}</p>{rubric?.anchors.map(a=><p key={a}>{a}</p>)}<p>{rubric?.platform_notes[snapshot.platform]}</p><p>规则：{detail.rubric_version} · {new Date(detail.created_at).toLocaleString('zh-CN')}</p><p>媒体版本：{snapshot.media_sha256}</p><p>封面版本：{snapshot.cover_sha256}</p><p>报告：{detail.evaluation_id}</p>{reviews.map((r,i)=><details key={r.reviewer_id}><summary>评审 {i+1} 原文</summary><p>{r.reviewer_id} · {r.session_id}</p><pre>{r.raw_response}</pre></details>)}</details></DrawerSection></div>
    {preview&&summary?.cover_material_id&&<ImagePreview items={[{url:materialDownloadUrl(summary.cover_material_id),kind:'image',materialId:summary.cover_material_id,caption:snapshot.work_title}]} onClose={()=>setPreview(false)} />}
  </>;
}
