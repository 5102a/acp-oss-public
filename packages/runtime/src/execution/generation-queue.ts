import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { PlatformError } from '@acp/contract';
import type { AgentAdapter } from '@acp/sdk';
import type { Store } from '../db.ts';
import { beginProjectWork } from '../projects/write-guard.ts';

export type GenerationInput = { task_id?: string; project_id?: string | null; title: string; location: 'api' | 'local' | 'unknown'; backend?: string; model?: string; source?: Record<string, string> };
const queues = new WeakMap<Store, GenerationQueue>();
const wrapped = new WeakSet<AgentAdapter>();
export function generationQueueFor(store: Store): GenerationQueue {
  let queue = queues.get(store); if (!queue) { queue = new GenerationQueue(store); queues.set(store, queue); } return queue;
}
/** Inline model work shares this queue; durable media jobs retain their existing resource scheduler and receipts. */
export class GenerationQueue {
  private readonly context = new AsyncLocalStorage<string>();
  private readonly waiting: Array<{ input: GenerationInput; start: () => void }> = [];
  private readonly active = new Map<string, number>();
  private readonly pending = new Map<string, { fingerprint: string; promise: Promise<unknown> }>();
  async idle(): Promise<void> { while (this.pending.size) await Promise.allSettled([...this.pending.values()].map(task => task.promise)); }
  constructor(private readonly store: Store, private readonly limits = { api: 4, local: 1, unknown: 4 }) {}
  current(): string | undefined { return this.context.getStore(); }
  annotate(input: Pick<GenerationInput, 'location' | 'backend' | 'model'>): void {
    const id = this.current(); if (!id || !this.store.hasTable('generation_tasks')) return;
    this.store.db.prepare('UPDATE generation_tasks SET backend=COALESCE(?,backend),model=COALESCE(?,model) WHERE task_id=?').run(input.backend ?? null, input.model ?? null, id);
  }
  run<T>(input: GenerationInput, work: () => Promise<T>): Promise<T> {
    if (!this.store.hasTable('generation_tasks')) return work();
    if (this.current()) { this.annotate(input); return work(); }
    const id = input.task_id ?? 'generation_' + randomUUID();
    const fingerprint = JSON.stringify(input);
    const prior = this.pending.get(id);
    if (prior) return prior.fingerprint === fingerprint ? prior.promise as Promise<T> : Promise.reject(new PlatformError('IDEMPOTENCY_CONFLICT', '相同任务编号对应不同生成请求', '使用原请求读取原任务，修改输入时使用新编号。', 409));
    if (this.store.db.prepare('SELECT 1 FROM generation_tasks WHERE task_id=?').get(id))
      return Promise.reject(new PlatformError('TASK_NOT_RUNNABLE', '该生成调用已有记录', '读取原任务与原业务回执，不重新提交可能已计费的调用。', 409));
    const project = input.project_id && this.store.getProject(input.project_id) ? input.project_id : null;
    this.store.db.prepare('INSERT INTO generation_tasks VALUES (?,?,?,?,?,?,?, ?,?,?,?,?)').run(id, project, input.title, input.location, input.backend ?? null, input.model ?? null, 'queued', JSON.stringify(input.source ?? {}), new Date().toISOString(), null, null, null);
    const promise = new Promise<T>((resolve, reject) => {
      this.waiting.push({ input, start: () => {
        const lane = input.location;
        this.active.set(lane, (this.active.get(lane) ?? 0) + 1);
        this.store.db.prepare("UPDATE generation_tasks SET state='running',started_at=? WHERE task_id=? AND state='queued'").run(new Date().toISOString(), id);
        void this.context.run(id, async () => {
          let finishProjectWork: (() => void) | undefined;
          try {
            if (project) finishProjectWork = beginProjectWork(this.store, project);
            const value = await work();
            this.store.db.prepare("UPDATE generation_tasks SET state='succeeded',finished_at=? WHERE task_id=?").run(new Date().toISOString(), id);
            resolve(value);
          } catch (cause) {
            const failure = cause instanceof Error ? cause as Partial<PlatformError> : {};
            const error = { code: failure.code ?? 'GENERATION_FAILED', message: failure.message ?? String(cause), fix: failure.fix ?? '保留原请求与回执，先核对来源任务后再决定重试。' };
            this.store.db.prepare("UPDATE generation_tasks SET state='failed',finished_at=?,error_json=? WHERE task_id=?").run(new Date().toISOString(), JSON.stringify(error), id);
            reject(cause);
          } finally { finishProjectWork?.(); this.active.set(lane, (this.active.get(lane) ?? 1) - 1); this.pending.delete(id); this.drain(); }
        });
      } });
    });
    this.pending.set(id, { fingerprint, promise }); this.drain(); return promise;
  }
  private drain(): void {
    for (let index = 0; index < this.waiting.length;) {
      const task = this.waiting[index]!, lane = task.input.location;
      if ((this.active.get(lane) ?? 0) >= this.limits[lane]) { index++; continue; }
      this.waiting.splice(index, 1); task.start();
    }
  }
  /** A callback lost with its host is a failed execution, never permission to call a provider again. */
  recoverInterrupted(): number {
    if (!this.store.hasTable('generation_tasks')) return 0;
    const error = JSON.stringify({ code: 'GENERATION_HOST_INTERRUPTED', message: '生成进程在完成回执前中断', fix: '保留原来源记录；执行中的外部调用先只读核对，不能盲目重投。' });
    return this.store.transaction(() => {
      if (this.store.hasTable('asr_transcriptions')) this.store.db.prepare("UPDATE asr_transcriptions SET status='failed',finished_at=?,error_json=? WHERE status='running'").run(new Date().toISOString(), JSON.stringify({ code: 'ASR_HOST_INTERRUPTED', message: '转写所属 Runtime 在保存结果前中断', fix: '原请求与记录已保留；需要转写时使用新请求，不自动重跑。' }));
      if (this.store.hasTable('prompt_enhancements')) this.store.db.prepare("UPDATE prompt_enhancements SET state='failed',error_json=? WHERE state='running'").run(error);
      return Number(this.store.db.prepare("UPDATE generation_tasks SET state='failed',finished_at=?,error_json=? WHERE state IN ('queued','running')").run(new Date().toISOString(), error).changes);
    });
  }
}
/** All calls of a provider-backed adapter use the same per-store queue; nested enhancement wrappers do not double count. */
export function queueAgentAdapter<T extends AgentAdapter>(adapter: T, store: Store, location: GenerationInput['location'] = 'api'): T {
  if (wrapped.has(adapter)) return adapter; wrapped.add(adapter);
  const step = adapter.step.bind(adapter), queue = generationQueueFor(store);
  adapter.step = ctx => queue.run({ project_id: ctx.projectId, title: location === 'local' ? '本地文本生成' : 'API文本生成', location, backend: adapter.id,
    source: { session_id: ctx.sessionId, original_prompt: ctx.input.text } }, async () => {
    return step(ctx);
  });
  return adapter;
}
