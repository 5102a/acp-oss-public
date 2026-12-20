import React, { useEffect, useState } from 'react';
import type { RunningHubUsage } from '@acp/contract/system';
import { Alert, Drawer, DrawerSection, Table, Tabs, Td, Th } from '../../design-system/index.ts';
import { runningHubApi } from '../../workbench-api.ts';

/**
 * RunningHub spend and tiers (docs/product-spec.md 5.4), opened from the balance pill: today's rates and the tiers by price, whether the newest receipts still match
 * the rates, what was spent (by site, purpose and tier, plus what the same tasks cost at today's prices), and per workflow the tiers in priority order. Read only.
 */
const SITE: Record<string, string> = { international: '国际站', cn: '国内站' };
const TIER: Record<string, string> = { lite: 'Lite', default: '标准 24G', plus: 'Plus 48G', ultra: 'Ultra 84G' };
const PURPOSE: Record<string, string> = { image: '图片', video: '视频与 MV', music: '歌曲', other: '其他' };
const WINDOWS = [{ value: '7', label: '最近 7 天' }, { value: '30', label: '最近 30 天' }, { value: '0', label: '全部' }] as const;
const num = (value: number | null | undefined, digits = 0): string => value === null || value === undefined ? '—' : value.toLocaleString('zh-CN', { maximumFractionDigits: digits });
const hours = (seconds: number): string => seconds >= 3600 ? `${(seconds / 3600).toFixed(1)} 小时` : `${Math.round(seconds / 60)} 分钟`;

export function UsageCells({ row }: { row: { tasks: number; run_seconds: number; coins: number; coins_at_current_rates: number | null; tasks_charged_elsewhere: number } }): JSX.Element {
  return <>
    <Td numeric>{num(row.tasks)}{row.tasks_charged_elsewhere ? `（${row.tasks_charged_elsewhere} 个扣积分）` : ''}</Td>
    <Td numeric>{hours(row.run_seconds)}</Td>
    <Td numeric>{num(row.coins)}</Td>
    <Td numeric>{num(row.coins_at_current_rates)}</Td>
  </>;
}
const UsageHead = ({ first }: { first: string }) => <thead><tr><Th>{first}</Th><Th numeric>任务</Th><Th numeric>运行时长</Th><Th numeric>实际花费（币）</Th><Th numeric>按现价（币）</Th></tr></thead>;

export function RunningHubUsageView({ usage }: { usage: RunningHubUsage }): JSX.Element {
  const check = usage.rate_check;
  return <>
    <DrawerSection title="档位与现行费率" aside={usage.rate_card.current.effective_from ? `${usage.rate_card.current.effective_from.slice(0, 10)} 起` : undefined}>
      <Alert tone={check.status === 'drift' ? 'warn' : check.status === 'matches' ? 'ok' : 'info'}>{check.note}</Alert>
      <Table aria-label="档位单价">
        <thead><tr><Th numeric>优先级</Th><Th>档位</Th><Th numeric>币/秒</Th><Th numeric>币/小时</Th><Th numeric>相对标准</Th><Th numeric>调价前</Th><Th>怎么用</Th></tr></thead>
        <tbody>{usage.tiers.map(tier => <tr key={tier.tier}>
          <Td numeric>{tier.priority}</Td><Td>{tier.label}</Td><Td numeric>{num(tier.coins_per_second, 2)}</Td><Td numeric>{num(tier.coins_per_hour)}</Td>
          <Td numeric>{tier.relative_to_default === null ? '—' : `${tier.relative_to_default}×`}</Td><Td numeric>{num(tier.previous_coins_per_second, 2)}</Td><Td>{tier.note}</Td>
        </tr>)}</tbody>
      </Table>
    </DrawerSection>
    <DrawerSection title="消耗">
      {usage.coverage && <Alert tone={usage.coverage.missing_cost_receipts ? "warn" : "info"}>成功任务 {usage.coverage.successful_tasks} 个，可读 RH 币回执 {usage.coverage.cost_receipts} 个，缺费用 {usage.coverage.missing_cost_receipts} 个。缺明细不代表免费；积分、钱包及失败任务费用另行核对。</Alert>}
      <Table aria-label="按站点">
        <UsageHead first="站点" />
        <tbody>{usage.totals.map(row => <tr key={row.site}><Td>{SITE[row.site]}</Td><UsageCells row={row} /></tr>)}</tbody>
      </Table>
      <Table aria-label="按用途">
        <UsageHead first="用途" />
        <tbody>{usage.by_purpose.map(row => <tr key={row.purpose}><Td>{row.label}</Td><UsageCells row={row} /></tr>)}</tbody>
      </Table>
      <Table aria-label="按站点和档位">
        <UsageHead first="站点 · 档位" />
        <tbody>{usage.by_tier.map(row => <tr key={`${row.site}-${row.tier}`}><Td>{SITE[row.site]} · {TIER[row.tier]}</Td><UsageCells row={row} /></tr>)}</tbody>
      </Table>
    </DrawerSection>
    <DrawerSection title="各工作流的档位优先级" aside={`效率优先：只比运行时长相差 ${Math.round(usage.efficiency_tolerance * 100)}% 以内的档位，再选现价最低的`}>
      <Table aria-label="工作流档位优先级">
        <thead><tr><Th>站点 · 用途</Th><Th>工作流</Th><Th>推荐</Th><Th>档位（按优先级）</Th></tr></thead>
        <tbody>{usage.workloads.slice(0, 15).map(work => <tr key={`${work.site}-${work.workflow_id}`}>
          <Td>{SITE[work.site]} · {PURPOSE[work.purpose]}</Td><Td>{work.workflow_id}</Td><Td>{work.recommended_tier ? TIER[work.recommended_tier] : '—'}</Td>
          <Td>{work.tiers.map(tier => `${tier.priority}. ${TIER[tier.tier]}：约 ${num(tier.median_seconds)} 秒、现价约 ${num(tier.coins_per_task_now)} 币（${tier.verdict}）`).join('；')}</Td>
        </tr>)}</tbody>
      </Table>
    </DrawerSection>
    <DrawerSection title="说明"><ul className="rh-usage-notes">{usage.notes.map(note => <li key={note}>{note}</li>)}</ul></DrawerSection>
  </>;
}

export function RunningHubUsageDrawer({ open, onClose }: { open: boolean; onClose: () => void }): JSX.Element | null {
  const [days, setDays] = useState<string>('30'), [usage, setUsage] = useState<RunningHubUsage | null>(null), [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError(null);
    runningHubApi.getRunningHubUsage({ days: Number(days) }).then(next => { if (alive) setUsage(next); }, (err: unknown) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    return () => { alive = false; };
  }, [open, days]);
  return <Drawer open={open} onClose={onClose} title="RunningHub 用量与档位" className="rh-usage-drawer" aria-label="RunningHub 用量与档位">
    <Tabs aria-label="统计范围" items={WINDOWS} value={days} onChange={setDays} />
    {error ? <Alert tone="danger">用量暂时读不到：{error}</Alert> : !usage ? <p className="home-balance-note">正在读取…</p> : <RunningHubUsageView usage={usage} />}
  </Drawer>;
}
