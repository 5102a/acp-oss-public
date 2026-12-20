import { setTimeout as delay } from 'node:timers/promises';
import { RUNNINGHUB_SITE_CONCURRENCY } from '@acp/adapter-runninghub';
import type { Store } from '../db.ts';

type Region = 'cn' | 'international';
type Owner = 'node' | 'attempt' | 'task';
type Row = { execution_key: string; owner_kind: Owner; owner_id: string; state: string };
const queues = new WeakMap<Store, CloudExecutionQueue>();
export function cloudQueueFor(store: Store): CloudExecutionQueue {
  let queue = queues.get(store);
  if (!queue) { queue = new CloudExecutionQueue(store); queues.set(store, queue); }
  return queue;
}
export function cloudQueueRegion(site: unknown, origin?: string): Region {
  if (site === 'cn' || site === 'international') return site;
  return origin && new URL(origin).hostname.endsWith('.cn') ? 'cn' : 'international';
}

/** A provider intent holds capacity across restarts and uncertain create/cancel outcomes. */
export class CloudExecutionQueue {
  constructor(private readonly store: Store) {}

  private enqueue(owner: Owner, id: string, region: Region, state = 'queued'): string {
    const key = `${owner}:${id}`, at = new Date().toISOString();
    this.store.db.prepare('INSERT OR IGNORE INTO cloud_execution_queue VALUES (?,?,?,?,?,?,?)')
      .run(key, owner, id, region, state, at, at);
    return key;
  }

  private state(key: string, state: string): void {
    this.store.db.prepare('UPDATE cloud_execution_queue SET state=?,updated_at=? WHERE execution_key=? AND state<>?')
      .run(state, new Date().toISOString(), key, state);
  }

  observe(key: string, state: unknown): void {
    if (state === 'submitting' || state === 'submitted') this.state(key, 'active');
    else if (state === 'unknown') this.state(key, 'held');
    else if (state === 'succeeded' || state === 'failed' || state === 'canceled') this.state(key, 'done');
  }

  /** `not_created` is preparation progress, so only a finished caller may release it. */
  finish(key: string, state: unknown): void {
    if (state === undefined || state === 'not_created') this.state(key, 'done');
    else this.observe(key, state);
  }

  defer(key: string): void { this.state(key, 'queued'); }

  refresh(): void {
    // Adopt only live historical graph executions; immutable abandoned ledgers are not new execution claims.
    const providers = this.store.hasTable('graph_provider_tasks') && this.store.hasTable('graph_jobs') ? this.store.db.prepare("SELECT p.* FROM graph_provider_tasks p WHERE (p.provider='runninghub' OR p.provider LIKE 'runninghub.%') AND p.state IN ('submitting','submitted','unknown') AND (EXISTS(SELECT 1 FROM graph_node_runs r WHERE r.node_run_id=p.node_run_id AND r.status IN ('queued','running')) OR EXISTS(SELECT 1 FROM graph_jobs j,json_each(j.run_ids_json) ids WHERE ids.value=p.node_run_id AND j.status IN ('queued','running','reconciling')))").all() : [];
    for (const p of providers) {
      const receipt = JSON.parse(String(p.receipt_json));
      this.enqueue('node', String(p.node_run_id), cloudQueueRegion(receipt.runninghub_site?.region ?? receipt.contract?.implementation?.site ?? receipt.site?.region, receipt.runninghub_site?.origin ?? receipt.site?.origin), p.state === 'unknown' ? 'held' : 'active');
    }
    for (const a of this.store.hasTable('attempts') ? this.store.db.prepare("SELECT attempt_id,resolution_snapshot_json FROM attempts WHERE status='running' AND json_valid(resolution_snapshot_json) AND json_extract(resolution_snapshot_json,'$.adapter')='runninghub'").all() : []) {
      const snapshot = JSON.parse(String(a.resolution_snapshot_json));
      if (['submitting','submitted','unknown'].includes(snapshot.runninghub_submit_state)) this.enqueue('attempt', String(a.attempt_id), cloudQueueRegion(snapshot.runninghub_region), snapshot.runninghub_submit_state === 'unknown' ? 'held' : 'active');
    }
    for (const task of this.store.hasTable('tasks') && this.store.hasTable('resolutions') ? this.store.db.prepare("SELECT t.task_handle FROM tasks t JOIN resolutions r ON r.run_id=t.run_id WHERE r.adapter_id='runninghub' AND (t.status='running' OR t.error_code='PAID_SAFETY_STOP')").all() : []) {
      const event = this.store.db.prepare("SELECT payload_json FROM events WHERE task_handle=? AND type='progress' AND json_valid(payload_json) AND json_extract(payload_json,'$.runninghub_submit_state') IS NOT NULL ORDER BY seq DESC LIMIT 1").get(String(task.task_handle));
      const saved = event ? JSON.parse(String(event.payload_json)) : {};
      const state = saved.runninghub_submit_state;
      if (['submitting','submitted','unknown'].includes(state)) this.enqueue('task', String(task.task_handle), cloudQueueRegion(saved.runninghub_region), state === 'unknown' ? 'held' : 'active');
    }
    for (const row of this.store.db.prepare("SELECT * FROM cloud_execution_queue WHERE state<>'done'").all() as unknown as Row[]) {
      if (row.owner_kind === 'node') {
        const receipt = this.store.hasTable('graph_provider_tasks') ? this.store.db.prepare('SELECT state FROM graph_provider_tasks WHERE node_run_id=?').get(row.owner_id) : undefined;
        if (receipt) this.observe(row.execution_key, receipt.state);
        else {
          const run = this.store.hasTable('graph_node_runs') ? this.store.db.prepare('SELECT status FROM graph_node_runs WHERE node_run_id=?').get(row.owner_id) : undefined;
          if (run && ['failed','canceled','succeeded'].includes(String(run.status))) this.finish(row.execution_key, undefined);
        }
      } else if (row.owner_kind === 'attempt') {
        const attempt = this.store.db.prepare('SELECT status,resolution_snapshot_json FROM attempts WHERE attempt_id=?').get(row.owner_id);
        if (attempt?.resolution_snapshot_json) {
          const snapshot = JSON.parse(String(attempt.resolution_snapshot_json));
          if (attempt.status === 'running') this.observe(row.execution_key, snapshot.runninghub_submit_state);
          else this.finish(row.execution_key, snapshot.runninghub_submit_state);
        }
      } else {
        const task = this.store.getTaskByHandle(row.owner_id);
        const event = this.store.db.prepare("SELECT payload_json FROM events WHERE task_handle=? AND type='progress' AND json_valid(payload_json) AND json_extract(payload_json,'$.runninghub_submit_state') IS NOT NULL ORDER BY seq DESC LIMIT 1").get(row.owner_id);
        const state = event ? JSON.parse(String(event.payload_json)).runninghub_submit_state : undefined;
        if (task?.status === 'running') this.observe(row.execution_key, state);
        else if (task) this.finish(row.execution_key, state);
      }
    }
  }

  async acquire(owner: Owner, id: string, region: Region, assertActive: () => void, signal?: AbortSignal): Promise<void> {
    const key = this.enqueue(owner, id, region);
    if (this.store.db.prepare('SELECT region FROM cloud_execution_queue WHERE execution_key=?').get(key)!.region !== region) throw new Error('Original cloud execution region cannot change');
    try {
      for (;;) {
        signal?.throwIfAborted(); assertActive();
        const claimed = this.store.transaction(() => {
          this.refresh();
          const own = this.store.db.prepare('SELECT state FROM cloud_execution_queue WHERE execution_key=?').get(key);
          if (own?.state !== 'queued') throw new Error('Original cloud execution requires reconciliation, not another create');
          const occupied = Number(this.store.db.prepare("SELECT count(*) n FROM cloud_execution_queue WHERE region=? AND state IN ('active','held')").get(region)!.n);
          const head = this.store.db.prepare("SELECT execution_key FROM cloud_execution_queue WHERE region=? AND state='queued' ORDER BY created_at,rowid LIMIT 1").get(region);
          if (occupied >= RUNNINGHUB_SITE_CONCURRENCY || head?.execution_key !== key) return false;
          this.state(key, 'active'); return true;
        });
        if (claimed) return;
        await delay(250, undefined, { signal });
      }
    } catch (error) {
      this.store.db.prepare("UPDATE cloud_execution_queue SET state='done',updated_at=? WHERE execution_key=? AND state='queued'").run(new Date().toISOString(), key);
      throw error;
    }
  }
}
