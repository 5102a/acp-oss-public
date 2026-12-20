import { MaterialPreview, materialImagePreviews } from "../../ImagePreview.tsx";
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { AdvancedCreationOverview } from '@acp/contract/video';
import { sdk, formatApiError } from '../../api.ts';
import { Stack, Alert, Card, DetailDisclosure, EmptyState, Pagination, Section, usePagedItems } from '../../design-system/index.ts';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';

const kinds = { singing: '数字人演唱', reference_video: '参考片重构', mv: 'MV', drama: '漫剧与短剧' };
const decisions = { not_recorded: '未记录人工决定', required: '待人工决定', recorded_separately: '人工决定另有独立记录' };

export function AdvancedPlanningRecords({ view }: { view: AdvancedCreationOverview }): JSX.Element {
  const currentPage = usePagedItems(view.records.filter(record => record.kind !== 'drama'), view.project_id);
  const dramaPage = usePagedItems(view.records.filter(record => record.kind === 'drama'), view.project_id);
  const recordCard = (record: AdvancedCreationOverview['records'][number]) => <Card as="article" variant="block" className="planning-card" key={`${record.source_kind}:${record.source_id}`}><Stack>
      <h3 className="ds-section-title is-h4">{kinds[record.kind]} · {record.status}</h3>
      <p>{record.stage && `阶段：${record.stage} · `}{decisions[record.human_decision]} · {record.qualification === 'planning_validated' ? '仅计划与来源已核验' : '执行资格未评估'}</p>
      {record.blockers.map(blocker => <Alert key={blocker} tone="warn" role="note">{blocker}</Alert>)}
      <p className="ds-hint">记录：{record.source_id} · {record.updated_at}</p>
      {record.song_version && <p><a className="ds-btn is-quiet is-sm" href={`/music?song=${encodeURIComponent(record.song_version.song_id)}`}>查看对应歌曲 ↗</a> · 版本：{record.song_version.version_id}</p>}
      <DetailDisclosure label="来源与后续操作" title={`${kinds[record.kind]} · ${record.source_id} · 来源与后续操作`}><Stack >{record.source_refs.map(ref => <p key={`${ref.role}:${ref.material_id}`}>{ref.role} · <MaterialPreview id={ref.material_id} galleryLoader={() => materialImagePreviews(record.source_refs.map(ref => ({ id: ref.material_id, label: ref.role })))} /><br /><span className="ds-hint ds-mono">SHA-256 {ref.sha256}</span></p>)}
        {record.job_ids.map(id => <p key={id}>任务：{id}</p>)}
        {record.next_actions.map((action, index) => <p key={index}>{action.method === 'GET' ? <a className="ds-btn is-quiet is-sm" href={'/api' + action.path} target="_blank" rel="noreferrer">{action.label} ↗</a> : action.label} · {action.reason}</p>)}
      </Stack></DetailDisclosure>
    </Stack></Card>;
  const drama = view.records.filter(record => record.kind === 'drama');
  return <Stack className="planning-records">
    <Stack >{view.scenes.filter(scene => scene.kind !== 'drama').map(scene => <p key={scene.kind}><strong>{scene.title}</strong> · {scene.reason}</p>)}</Stack>
    {view.sources.filter(source => !source.available || source.truncated).map(source => <Alert key={source.source_kind} tone="info" role="note">{source.source_kind}：{source.reason ?? `只列出最近 ${source.returned} 条记录，较早版本请查看原入口。`}</Alert>)}
    {view.records.length === 0 && <EmptyState title="当前范围没有高级创作记录。" />}
    {currentPage.items.map(recordCard)}
    <Pagination {...currentPage} label="策划记录分页" />
    {drama.length > 0 && <details className="planning-paused ws-disclosure"><summary>漫剧与短剧（{drama.length} 条策划记录）</summary><Stack className="planning-records">{dramaPage.items.map(recordCard)}</Stack><Pagination {...dramaPage} label="历史策划记录分页" /></details>}
  </Stack>;
}

export function AdvancedPlanning({ projectId }: { projectId: string }): JSX.Element {
  const [view, setView] = useState<AdvancedCreationOverview | null>(null), [error, setError] = useState('');
  const alive = useRef(true), readSeq = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++readSeq.current;
    try { const next = await sdk.video.getAdvancedOverview(projectId); if (next.project_id !== projectId) throw new Error('高级策划记录不属于当前作品。'); if (seq === readSeq.current) { setView(next); setError(''); } }
    catch (failure) { if (seq === readSeq.current) setError(formatApiError(failure)); }
  }, [projectId]);
  useEffect(() => {
    alive.current = true;
    const dispose = subscribeRuntimeRefresh(refresh, { projectId, initialRead: true, focusTarget: window });
    return () => { alive.current = false; readSeq.current++; dispose(); };
  }, [projectId, refresh]);
  return <Section level={3} title="Agent 准备的高级计划（只读）" description="数字人演唱、参考片或 MV 的计划由 Agent 准备并保存；这里只读展示来源和阶段，不授予执行或发布权限。" className="planning-advanced" aria-label="Agent 准备的高级计划">
    {error && <Alert tone="danger">{error}</Alert>}
    {view && <AdvancedPlanningRecords view={view} />}
  </Section>;
}
