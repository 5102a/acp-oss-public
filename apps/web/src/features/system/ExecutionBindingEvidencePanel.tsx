import { useEffect, useState } from 'react';
import type { ExecutionBindingEvidence, ExecutionBindingEvidenceList, ObservedProviderTask } from '@acp/contract/workflows';
import { getExecutionBindingEvidence } from '../../capabilities-api.ts';
import { materialDownloadUrl } from '../../runtime-api.ts';
import { Stack, DescriptionList, CardGrid, Alert, Button, Card, DetailDisclosure, Loading, Pagination, Section, usePagedItems } from '../../design-system/index.ts';

const sourceNames = { contract_static: '静态目录', workbench_image: '图片工作区', workbench_video: '视频工作区', workbench_music: '音乐工作区' };
const nodeNames = { verified: '已核对', not_verified: '未通过核验', not_checked: '尚未核对', not_applicable: '不适用' };
const staticNames = { ready: '目录已登记', requires_configuration: '目录待配置', unavailable: '目录不可用' };
const associationNames = { static: '静态目录关联', explicit: '已按配置关联逻辑目录', unmapped: '工作区已配置，尚未关联逻辑目录', rejected: '配置关联被拒绝' };

function ProviderEvidence({ label, task }: { label: string; task: ObservedProviderTask | null }) {
  if (!task) return <p className="ds-hint">{label}：无匹配记录</p>;
  return <DetailDisclosure label={`${label} · ${task.at}`}>
    <Stack >
    <p>云端任务 {task.external_task_id ?? '未返回编号'} · Runtime 状态 {task.run_status}</p>
    <p>运行 {task.node_run_id}{task.error_code ? ` · ${task.error_code}` : ''}</p>
    {task.outputs.map(output => <p key={output.port}>{output.port}：<a className="ds-chip is-neutral" href={materialDownloadUrl(output.material_id)}>下载 {output.material_id}</a><br /><span className="ds-hint ds-mono">SHA：{output.sha256 ?? '未找到登记摘要'}</span></p>)}
    </Stack>
  </DetailDisclosure>;
}

function BindingEvidenceCard({ row }: { row: ExecutionBindingEvidence }) {
  const qualification = row.qualification, observed = row.observed;
  return <Card as="article" variant="block" className="execution-binding-card"><Stack>
    <h3 className="ds-section-title is-h4">{row.title ?? row.binding_id}</h3><p className="ds-hint">{sourceNames[row.source]} · {row.backend_id}{row.region ? ` · ${row.region === 'cn' ? '国内站' : row.region === 'local' ? '本机' : '国际站'}` : ''}</p>
    <DescriptionList rows={[["目录状态", <>{row.static_catalog ? `${staticNames[row.static_catalog.status]}：${row.static_catalog.reason}` : associationNames[row.association.state]}</>], ["列表可准备", <>{row.listing ? `${row.listing.ready ? '可准备' : '暂不可准备'}：${row.listing.reason}` : '静态目录不检查当前准备条件'}</>], ["节点注册", <>{nodeNames[row.node_check.state]}：{row.node_check.detail}</>], ["收录资格", <>{qualification.state === 'recorded' ? `任务 ${qualification.external_task_id} · ${qualification.in_this_database ? `本库状态 ${qualification.provider_state}` : '本库无此回执'}`
        : qualification.state === 'empty' ? '配置未收录资格任务' : qualification.state === 'not_in_config' ? '此配置未提供资格任务字段' : '不适用'}</>], ["本绑定历史推理", <>{observed.exact ? `提供方成功 ${observed.exact.succeeded} 次，失败 ${observed.exact.failed} 次，其他状态 ${observed.exact.other} 次` : observed.reason}</>]]} />
    {observed.exact && <><ProviderEvidence label="最近提供方成功" task={observed.exact.latest_success} /><ProviderEvidence label="最近提供方失败" task={observed.exact.latest_failure} /></>}
    {observed.same_cloud_workflow_unattributed && <p className="routing-footnote ds-hint">另有同云工作流未归属记录：成功 {observed.same_cloud_workflow_unattributed.succeeded}，失败 {observed.same_cloud_workflow_unattributed.failed}，其他 {observed.same_cloud_workflow_unattributed.other}；未计入本绑定。</p>}
    {row.association.state === 'rejected' && <Alert tone="warn">声明：{row.association.declared_workflow_id}；{row.association.reason}</Alert>}
    <DetailDisclosure label="绑定身份与关联" title={`${row.title ?? row.binding_id} · 绑定身份与关联`}><Stack ><p className="ds-mono">{row.evidence_id}</p>
      <p>逻辑工作流：{row.association.workflow_id ?? '未关联'}<br />云工作流：{row.cloud_workflow_id ?? '无'}<br />定义 SHA：{row.definition_sha256 ?? '未提供'}</p>
      {row.association.capability_ids.length > 0 && <p>能力：{row.association.capability_ids.join('、')}</p>}
      {row.association.operation_ids.length > 0 && <p>受控操作：{row.association.operation_ids.join('、')}</p>}
      {qualification.observed_at && <p>收录时间：{qualification.observed_at}</p>}
    </Stack></DetailDisclosure>
  </Stack></Card>;
}

export function BindingEvidenceView({ value }: { value: ExecutionBindingEvidenceList }) {
  const workspaces = value.bindings.filter(row => row.source !== 'contract_static'), catalog = value.bindings.filter(row => row.source === 'contract_static');
  const workspacePage = usePagedItems(workspaces, 'workspaces'), catalogPage = usePagedItems(catalog, 'catalog');
  return <Stack className="binding-evidence-view"><p className="routing-footnote ds-hint">{value.notice}</p><p className="routing-footnote ds-hint">读取时间：{value.read_at}</p>
    {value.sources.filter(source => source.state !== 'ok').map(source => <Alert tone="warn" key={source.source}>{sourceNames[source.source]}：{source.error?.message}（{source.error?.code}）</Alert>)}
    {value.sources.filter(source => source.state === 'ok' && source.binding_count === 0).map(source => <p className="routing-footnote ds-hint" key={source.source}>{sourceNames[source.source]}：{source.note ?? '没有配置绑定'}</p>)}
    <CardGrid className="execution-binding-grid">{workspacePage.items.map(row => <BindingEvidenceCard key={row.evidence_id} row={row} />)}</CardGrid>
    <Pagination {...workspacePage} label="执行绑定分页" />
    <details className="routing-config-section ws-disclosure"><summary>静态目录 · {catalog.length} 条（不代表当前后端可用）</summary><CardGrid className="execution-binding-grid">{catalogPage.items.map(row => <BindingEvidenceCard key={row.evidence_id} row={row} />)}</CardGrid><Pagination {...catalogPage} label="工作流目录分页" /></details>
  </Stack>;
}

/** Refresh only reads evidence; unmounted or superseded requests cannot publish stale readiness. */
export function ExecutionBindingEvidencePanel() {
  const [value, setValue] = useState<ExecutionBindingEvidenceList | null>(null), [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0), [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    setLoading(true); setValue(null); setError('');
    void getExecutionBindingEvidence().then(result => { if (active) setValue(result); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : '执行证据读取失败'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [refresh]);
  return <Section title="执行绑定证据" className="capability-catalog binding-evidence-panel" aria-label="执行绑定证据" aria-busy={loading} actions={<Button disabled={loading} onClick={() => setRefresh(value => value + 1)}>刷新证据</Button>}>
    {loading && <Loading label="正在读取配置与执行记录…" />}
    {error && <Alert tone="danger">{error}；可重试读取。</Alert>}
    {value && <BindingEvidenceView value={value} />}
  </Section>;
}
