import React from 'react';

/**
 * The shared usage line of a work (docs/product-spec.md 5.2): "已用 n/上限 · 累计 X 币", plus the estimate of the next paid step when the Runtime has one.
 * Image and video use it now; the song and MV pages can call the same component. Nothing here is read from the Runtime: callers pass what the view carries,
 * and every field the Runtime does not send yet (older Runtime) is simply left out instead of shown as a made-up zero.
 */
export interface UsageEstimate {
  /** Expected coins of the next paid step; null when the Runtime has no history to estimate from. */
  coins: number | null;
  /** Where the number comes from, e.g. "同一工作流最近 3 次成功任务的实际金币中位数"; shown after the number. */
  basis?: string | null;
  /** What is estimated, e.g. "下一张" or "成片"; defaults to "本次". */
  label?: string;
}
export interface UsageLineProps {
  used: number;
  /** The hard limit (12 images per work); omit for works without one (video), which then read "已用 n". */
  cap?: number | null;
  /** Runs still in flight; they count against the cap on the Runtime side too. */
  inFlight?: number | null;
  /** What the work cost so far; null/undefined hides the coins part. */
  coinsTotal?: number | null;
  /** Undefined/null: no estimate part at all. `{ coins: null }`: "暂无估算，花费以实际为准". */
  estimate?: UsageEstimate | null;
  /** A short breakdown after the count, e.g. "样片 3 / 成片 2" -> "已用 5（样片 3 / 成片 2）". */
  detail?: string;
  /** A short lead, e.g. "本轮" -> "本轮已用 2/3". */
  prefix?: string;
}

export const NO_ESTIMATE_TEXT = '暂无估算，花费以实际为准';

/** Coins as a short number ("12", "12.5"); "—" when unknown. */
export function formatUsageCoins(coins: number | null | undefined): string {
  return coins === null || coins === undefined || !Number.isFinite(coins) ? '—' : String(Math.round(coins * 100) / 100);
}

/** The estimate as a sentence, or null when the caller has none to show. A missing number is said so; it is never shown as 0. */
export function estimateText(estimate: UsageEstimate | null | undefined): string | null {
  if (!estimate) return null;
  if (estimate.coins === null || !Number.isFinite(estimate.coins)) return NO_ESTIMATE_TEXT;
  return `${estimate.label ?? '本次'}估算约 ${formatUsageCoins(estimate.coins)} 币${estimate.basis ? `（依据：${estimate.basis}；不是报价）` : '（估算，不是报价）'}`;
}

export function usageParts(props: UsageLineProps): { main: string; estimate: string | null } {
  const count = `${props.used}${props.cap === null || props.cap === undefined ? '' : `/${props.cap}`}`;
  const parts = [`${props.prefix ?? ''}已用 ${count}${props.inFlight ? `（在生成 ${props.inFlight}）` : ''}${props.detail ? `（${props.detail}）` : ''}`];
  if (props.coinsTotal !== undefined && props.coinsTotal !== null) parts.push(`累计 ${formatUsageCoins(props.coinsTotal)} 币`);
  return { main: parts.join(' · '), estimate: estimateText(props.estimate) };
}

export function usageLineText(props: UsageLineProps): string {
  const { main, estimate } = usageParts(props);
  return estimate ? `${main} · ${estimate}` : main;
}

export function UsageLine(props: UsageLineProps & { className?: string }): JSX.Element {
  const { main, estimate } = usageParts(props);
  return <p className={`usage-line${props.className ? ` ${props.className}` : ''}`} role="status" aria-label="用量">
    <span className="usage-line-main">{main}</span>
    {estimate && <span className="usage-line-estimate">{estimate}</span>}
  </p>;
}
