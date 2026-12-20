import React from 'react';
import type { WorkbenchTaskMetrics } from '@acp/contract/tasks';
import { DescriptionList, Section } from '../../design-system/index.ts';

export function durationText(value: WorkbenchTaskMetrics['queue']): string {
  if (value.milliseconds === null) return '未知';
  const seconds = value.milliseconds / 1000, minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
  const text = hours ? `${hours}小时 ${minutes % 60}分` : minutes ? `${minutes}分 ${Math.floor(seconds % 60)}秒` : `${Number(seconds.toFixed(3))}秒`;
  return text + (value.state === 'elapsed' ? '（截至本次观察）' : '');
}

export function costText(cost: WorkbenchTaskMetrics['cost']): string {
  if (!cost.charges.length) return '未知（无可核验回执）';
  const values = cost.charges.map(charge => `${charge.amount.toLocaleString('zh-CN', { maximumFractionDigits: 6 })} RH Coins`).join(' + ');
  return `${values}${cost.state === 'partial' ? '；另有费用未知' : ''}`;
}

export function TaskMetrics({ metrics }: { metrics?: WorkbenchTaskMetrics }): JSX.Element {
  if (!metrics) return <p className="wt-note ds-hint">当前服务未提供耗时和费用事实；不将缺失值记为 0。</p>;
  return <Section level={4} title="耗时与费用" className="wt-metrics" aria-label="任务耗时与费用">
    <DescriptionList rows={[["最近一次排队", durationText(metrics.queue)], ["最近一次执行阶段", durationText(metrics.execution)], ["已记录扣费", costText(metrics.cost)]]} />
    <p className="wt-note ds-hint">观察时刻：{metrics.observed_at}。时间随任务事件或手动刷新更新。</p>
    <details className="ws-disclosure"><summary>计量依据与原回执</summary>
      {([['排队', metrics.queue], ['执行', metrics.execution]] as const).map(([label, item]) =>
        <p key={label}>{label}：{item.note}<br />{item.from ?? '起点未知'} → {item.to ?? '终点未知'}<br />来源：{item.source}</p>)}
      <p>{metrics.cost.note}</p>
      {metrics.cost.charges.map(charge => <div key={`${charge.region}:${charge.external_task_id}`}><p>{charge.amount} RH Coins · {charge.region === 'cn' ? '国内站' : '国际站'} · 原任务 {charge.external_task_id}</p>
        {charge.receipts.map(receipt => <p key={`${receipt.node_run_id}:${receipt.sha256}`}>{receipt.provider} · {receipt.node_run_id}<br />费用字段：{receipt.field}<br />回执 SHA-256：{receipt.sha256}</p>)}</div>)}
    </details>
  </Section>;
}
