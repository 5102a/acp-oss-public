import type { MusicCloudRenderHistory } from '@acp/contract';
import type { Store } from '../db.ts';

function amount(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Original successful receipts only; repeated task identities never multiply the estimate. */
export function musicCloudRenderHistory(store: Store, site: MusicCloudRenderHistory['site']): MusicCloudRenderHistory {
  const rows = store.db.prepare("SELECT external_task_id,receipt_json FROM graph_provider_tasks WHERE provider='runninghub.normal-yue2-v169' AND state='succeeded' ORDER BY rowid DESC LIMIT 40")
    .all() as Array<{ external_task_id: string | null; receipt_json: string }>;
  const samples = new Map<string, MusicCloudRenderHistory['samples'][number] | null>();
  for (const row of rows) {
    if (!row.external_task_id?.trim()) continue;
    let receipt: any; try { receipt = JSON.parse(row.receipt_json); } catch { continue; }
    if ((receipt?.contract?.implementation?.site ?? receipt?.runninghub_site?.region ?? receipt?.site?.region) !== site) continue;
    const terminal = receipt?.terminal?.data?.[0], coins = amount(terminal?.consumeCoins), seconds = amount(terminal?.taskCostTime);
    const sample = coins === null || seconds === null || terminal?.taskId !== undefined && String(terminal.taskId) !== row.external_task_id ? null : { coins, seconds }, previous = samples.get(row.external_task_id);
    samples.set(row.external_task_id, samples.has(row.external_task_id) && JSON.stringify(previous) !== JSON.stringify(sample) ? null : sample);
  }
  return { schema: 'acp-music-cloud-render-history-v1', site, samples: [...samples.values()].filter((sample): sample is MusicCloudRenderHistory['samples'][number] => sample !== null) };
}
