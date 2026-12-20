import React, { useEffect, useState } from 'react';
import type { RunningHubBalance } from '@acp/contract/system';
import { Button } from '../../design-system/index.ts';
import { runningHubApi } from '../../workbench-api.ts';
import { RunningHubUsageDrawer } from './RunningHubUsageDrawer.tsx';

export function BalanceReadout({ balance, error = false, onUsage }: { balance: RunningHubBalance | null; error?: boolean; onUsage?: () => void }): JSX.Element {
  const usable = balance?.sites.filter(site => !error && site.configured && site.ok && !site.stale
    && (site.remain_coins === null || site.remain_coins >= 0) && (site.remain_points === null || site.remain_points > 0)
    && ((site.remain_points ?? 0) > 0 || (site.remain_coins ?? 0) > 0 || Number(site.remain_money) > 0)) ?? [];
  const points = usable.reduce((sum, site) => sum + (site.remain_points ?? 0), 0), coins = usable.filter(site => site.remain_points === null).reduce((sum, site) => sum + (site.remain_coins ?? 0), 0);
  const unknown = balance?.sites.some(site => site.configured && (!site.ok || site.stale || site.remain_coins === null && site.remain_points === null && site.remain_money === null));
  return <div className="home-balance" aria-label="生成额度">
    <small>可用生成额度</small>
    {usable.length ? <span className="home-balance-site">
      {usable.some(site => site.remain_points !== null) && <strong>{points.toLocaleString('zh-CN')} 积分</strong>}
      {coins > 0 && <strong>{coins.toLocaleString('zh-CN')} 币</strong>}
      <small>自动调配</small>
    </span> : <span className="home-balance-note">{!balance ? error ? '额度暂不可用' : '正在读取…' : unknown || error ? '额度暂不可用' : !balance.sites.some(site => site.configured) ? '生成额度未配置' : '可用额度已耗尽'}</span>}
    {onUsage && <Button variant="quiet" size="sm" onClick={onUsage}>用量与档位</Button>}
  </div>;
}

export function BalancePill(): JSX.Element {
  const [balance, setBalance] = useState<RunningHubBalance | null>(null), [error, setError] = useState(false), [usageOpen, setUsageOpen] = useState(false);
  useEffect(() => {
    let alive = true, pending = false;
    const refresh = async () => {
      if (!alive || document.hidden || pending) return;
      pending = true;
      try { const next = await runningHubApi.getRunningHubBalance(); if (alive) { setBalance(next); setError(false); } }
      catch { if (alive) setError(true); }
      finally { pending = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 60_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => { alive = false; window.clearInterval(timer); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, []);
  return <>
    <BalanceReadout balance={balance} error={error} onUsage={() => setUsageOpen(true)} />
    <RunningHubUsageDrawer open={usageOpen} onClose={() => setUsageOpen(false)} />
  </>;
}
