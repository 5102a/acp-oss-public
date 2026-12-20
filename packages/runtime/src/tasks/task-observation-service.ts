import { PlatformError, WorkbenchTaskDetail, WorkbenchTaskList, WorkbenchTaskListQuery, type WorkbenchTaskAction,  type WorkbenchTaskObservation,
  type WorkbenchTaskMetrics, type WorkbenchTaskSourceKind, type WorkbenchTaskSummary } from '@acp/contract';
import { GenerationObservation } from './generation-observation.ts';
import { readExecutionProgress } from '../execution/execution-progress.ts';
import { createHash } from 'node:crypto';
import type { RuntimeService } from '../store.ts';

type Summary = WorkbenchTaskSummary;
type Row = Record<string, unknown>;
type Step = WorkbenchTaskDetail['steps'][number];
type Event = WorkbenchTaskDetail['events'][number];
type SongRef = Summary['related']['song_versions'][number];
type GraphMetrics = { events: Row[]; runIds: string[]; receipts: Row[] };
type Source = { summaries: Summary[]; report: WorkbenchTaskList['sources'][number]; generationRows?: Map<string, Row>; graphRows?: Map<string, Row> };

/** Newest records read per source per request; the response says when a source has more. */
const SCAN_CAP = 500;
const EVENT_CAP = 50;
const STEP_CAP = 100;
const IN_CHUNK = 400;
const KINDS: readonly WorkbenchTaskSourceKind[] = ['workitem', 'graph_job', 'generation'];
const TERMINAL = new Set(['succeeded', 'failed', 'canceled']);
const RECONCILE_PATH: Record<string, string> = { runninghub: 'reconcile-cloud' };
const SONG_NOTE = '歌曲版本的选版、听审与定稿由歌曲服务判断；这里只反映技术执行状态。';

const str = (value: unknown): string | null => typeof value === 'string' && value ? value : null;
const json = <T>(text: unknown, fallback: T): T => { try { return typeof text === 'string' ? JSON.parse(text) as T : fallback; } catch { return fallback; } };
const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
const values = (record: unknown): string[] => record && typeof record === 'object' && !Array.isArray(record) ? ids(Object.values(record)) : [];
const unique = (list: string[]) => [...new Set(list)];
const enc = encodeURIComponent;
const notFound = (): never => { throw new PlatformError('TASK_NOT_FOUND', '任务不存在或不属于该项目', '使用任务列表返回的 source_kind 与 source_id，并带上同一个 project_id。', 404); };
const errorOf = (code: unknown, message: unknown, fix: unknown) => str(message) ? { code: str(code), message: String(message), fix: str(fix) } : null;
function executionOf(backends: string[], basis: 'recorded' | 'planned'): NonNullable<Summary['execution']> {
  const locations = new Set(backends.map(backend => /^runninghub(?:[.:]|$)/.test(backend) ? 'cloud' : /^(comfyui|t8)(?:[.:]|$)/.test(backend) ? 'local' : 'unknown'));
  const location = !locations.size || locations.has('unknown') ? 'unknown' : locations.size > 1 ? 'mixed' : [...locations][0]!;
  return { location, basis: location === 'unknown' ? 'unknown' : basis, backend: backends.length ? unique(backends).join(' / ') : null };
}

function timestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : null;
}
function duration(from: string | null, to: string | null, state: 'complete' | 'elapsed', source: string, note: string): WorkbenchTaskMetrics['queue'] {
  const start = timestamp(from), end = timestamp(to), milliseconds = start !== null && end !== null && end >= start ? end - start : null;
  return { milliseconds, from, to, state: milliseconds === null ? 'unknown' : state, source,
    note: milliseconds === null ? '缺少有效且顺序一致的起止记录；不使用最后更新时间猜测。' : note };
}
/** Same six-decimal RH unit precision as the existing SOP ledger, without invoking its mutating reconciliation. */
function coinMicros(value: unknown): number | null {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^\d+(?:\.\d{1,6})?$/.test(String(value))) return null;
  const [whole, decimal = ''] = String(value).split('.'), amount = Number(whole) * 1e6 + Number(decimal.padEnd(6, '0'));
  return Number.isSafeInteger(amount) ? amount : null;
}

function receiptCosts(rows: Row[], expectedRuns: number): WorkbenchTaskMetrics['cost'] {
  const groups = new Map<string, { amount: number | null; region: 'cn' | 'international'; task: string; receipts: WorkbenchTaskMetrics['cost']['charges'][number]['receipts']; extraCash: boolean }>();
  let unknown = Math.max(0, expectedRuns - rows.length);
  for (const row of rows) {
    const receipt = json<Row | null>(row.receipt_json, null), site = receipt?.runninghub_site as Row | undefined, task = str(row.external_task_id);
    const region = site?.region, provider = String(row.provider);
    if (!receipt || !task || !['runninghub', 'runninghub.normal-yue2-v169'].includes(provider) || (region !== 'cn' && region !== 'international')) { unknown++; continue; }
    const terminal = receipt.terminal as Row | undefined;
    const files = provider === 'runninghub' ? receipt.output_files : terminal?.data;
    const field = provider === 'runninghub' ? 'output_files[].consumeCoins' : 'terminal.data[].consumeCoins';
    let amount: number | null = null, extraCash = false;
    if (Array.isArray(files) && files.length && files.length <= 1024) {
      const costs = files.map(file => {
        if (!file || typeof file !== 'object' || Array.isArray(file) || (file.taskId !== undefined && String(file.taskId) !== task)) return null;
        for (const key of ['consumeMoney', 'thirdPartyConsumeMoney']) if (file[key] !== undefined && file[key] !== null && coinMicros(file[key]) !== 0) extraCash = true;
        return coinMicros(file.consumeCoins);
      });
      if (costs.every(cost => cost !== null) && new Set(costs).size === 1) amount = costs[0]!;
    }
    const key = `${region}:${task}`, previous = groups.get(key);
    const ref = { node_run_id: String(row.node_run_id), provider, sha256: createHash('sha256').update(String(row.receipt_json)).digest('hex'), field };
    if (previous) {
      if (previous.amount !== amount) previous.amount = null;
      previous.extraCash ||= extraCash; previous.receipts.push(ref);
    } else groups.set(key, { amount, region, task, receipts: [ref], extraCash });
  }
  const charges: WorkbenchTaskMetrics['cost']['charges'] = [];
  for (const group of groups.values()) {
    if (group.amount === null) unknown++;
    else charges.push({ amount: group.amount / 1e6, currency: 'RH_COIN', region: group.region, external_task_id: group.task, receipts: group.receipts });
    if (group.extraCash) unknown++;
  }
  if (!expectedRuns && !rows.length) unknown = 1;
  return { state: charges.length ? unknown ? 'partial' : 'recorded' : 'unknown', charges, unknown_records: unknown,
    note: '仅列已保存回执中的 RH Coins，按区域和原外部任务去重；不是现金换算、报价或预算。缺失、冲突或未明确币种的额外现金费用保持未知，不因失败或无回执记为 0。' };
}

function statusText(observation: WorkbenchTaskObservation, sourceStatus: string, partial: boolean, unknown: boolean, pause: string | null): string {
  const text: Record<WorkbenchTaskObservation, string> = {
    queued: '排队中，尚未开始执行',
    running: '运行中',
    inspecting: '产物检查中',
    reconciling: '正在与外部后端对账；结果确认前不要重复提交',
    cancel_requested: '已请求取消，等待后端确认；确认前原任务可能仍在执行',
    outcome_unknown: '外部提交结果未知：可能已提交或已计费，只能对账原任务，不能直接重投',
    paused_for_human: `已暂停，等待人工处理${pause ? '：' + pause : ''}`,
    succeeded: '技术执行完成（不代表质量认可、选版或定稿）',
    failed: '执行失败',
    canceled: '已取消',
  };
  let line = text[observation];
  if (observation === 'outcome_unknown' && !['unknown', 'reconciling', 'running', 'queued'].includes(sourceStatus) && !unknown) line = `未识别的来源状态 ${sourceStatus}，按结果未知处理`;
  else if (unknown && observation !== 'outcome_unknown' && observation !== 'reconciling') line += '；其中有外部提交结果未知，不能直接重投';
  if (partial) line += '；已有部分产物';
  return line;
}

/** Read-only aggregation of the three existing task records into one observation model. Every query is a SELECT through the Runtime's own Store. */
export class WorkbenchTaskObservationService {
  constructor(private readonly runtime: RuntimeService) {}

  private get db() { return this.runtime.getStore().db; }
  private hasTable(name: string): boolean { return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); }
  private all(sql: string, ...params: Array<string | number>): Row[] { return this.db.prepare(sql).all(...params) as Row[]; }
  /** `sql` holds one `(?)` placeholder list, filled in chunks. */
  private allIn(sql: string, list: string[]): Row[] {
    const rows: Row[] = [];
    for (let i = 0; i < list.length; i += IN_CHUNK) {
      const part = list.slice(i, i + IN_CHUNK);
      rows.push(...this.all(sql.replace('(?)', `(${part.map(() => '?').join(',')})`), ...part));
    }
    return rows;
  }
  private assertProject(projectId: string | undefined): void {
    if (projectId !== undefined && !this.runtime.getStore().getProject(projectId)) notFound();
  }

  /** Exact song-version links through the materials the song service recorded; nothing is matched by title. */
  private songVersions(materialIds: string[]): Map<string, SongRef[]> {
    const links = new Map<string, SongRef[]>();
    if (!materialIds.length || !this.hasTable('song_version_materials') || !this.hasTable('song_versions')) return links;
    for (const row of this.allIn('SELECT DISTINCT m.material_id,v.song_id,v.version_id,v.version FROM song_version_materials m JOIN song_versions v ON v.version_id=m.version_id WHERE m.material_id IN (?)', unique(materialIds))) {
      const ref = { song_id: String(row.song_id), version_id: String(row.version_id), version: Number(row.version), material_id: String(row.material_id) };
      links.set(ref.material_id, [...(links.get(ref.material_id) ?? []), ref]);
    }
    return links;
  }
  private refsFor(links: Map<string, SongRef[]>, materialIds: string[]): SongRef[] {
    return materialIds.flatMap(id => links.get(id) ?? []);
  }

  // ---- WorkItem ------------------------------------------------------------------------------------------------------------

  private workItemRows(projectId?: string, sourceId?: string, activeOnly = false): { rows: Row[]; total: number } {
    let where = sourceId !== undefined ? 'WHERE workitem_id=?' : projectId !== undefined ? 'WHERE project_id=?' : '';
    if (activeOnly) where += `${where ? ' AND' : 'WHERE'} status NOT IN ('succeeded','failed','canceled')`;
    const args = sourceId !== undefined ? [sourceId] : projectId !== undefined ? [projectId] : [];
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM workitems ${where}`).get(...args) as Row).n);
    return { rows: this.all(`SELECT workitem_id,project_id,status,pipeline_id,recipe_id,intent,created_at,updated_at FROM workitems ${where} ORDER BY updated_at DESC, workitem_id DESC LIMIT ${SCAN_CAP}`, ...args), total };
  }
  private workItemSummaries(rows: Row[]): Summary[] {
    const attempts = new Map<string, Row[]>();
    for (const a of this.allIn(`SELECT workitem_id,attempt_number,status,error_code,error_message,error_fix,
      COALESCE((SELECT adapter_id FROM resolutions r WHERE r.run_id=attempts.run_id),
        CASE WHEN json_valid(resolution_snapshot_json) THEN json_extract(resolution_snapshot_json,'$.adapter') END) AS adapter,
      output_material_ids,finished_at FROM attempts WHERE workitem_id IN (?) ORDER BY attempt_number`, rows.map(r => String(r.workitem_id))))
      attempts.set(String(a.workitem_id), [...(attempts.get(String(a.workitem_id)) ?? []), a]);
    const outputsOf = (id: string) => unique((attempts.get(id) ?? []).flatMap(a => ids(json(a.output_material_ids, []))));
    const links = this.songVersions(rows.flatMap(r => outputsOf(String(r.workitem_id))));
    const waiting = this.hasTable('cloud_execution_queue') ? new Set(this.allIn("SELECT a.workitem_id FROM attempts a JOIN cloud_execution_queue q ON q.execution_key='attempt:'||a.attempt_id WHERE q.state='queued' AND a.workitem_id IN (?)", rows.filter(row => row.status === 'running').map(row => String(row.workitem_id))).map(row => String(row.workitem_id))) : new Set<string>();
    return rows.map(row => {
      const id = String(row.workitem_id), status = String(row.status), list = attempts.get(id) ?? [], latest = list.at(-1), outputs = outputsOf(id);
      const observation: WorkbenchTaskObservation = ['queued', 'running', 'inspecting', 'reconciling', 'succeeded', 'failed', 'canceled'].includes(status)
        ? status === 'running' && waiting.has(id) ? 'queued' : status as WorkbenchTaskObservation : 'outcome_unknown';
      const unknown = status === 'unknown' || status === 'reconciling', partial = status !== 'succeeded' && outputs.length > 0;
      const pipeline = str(row.pipeline_id), recipe = str(row.recipe_id);
      const backend = str(latest?.adapter);
      return {
        task_id: `workitem:${id}`, source_kind: 'workitem', source_id: id, project_id: str(row.project_id),
        title: recipe ? `配方任务 · ${recipe}` : `生成任务 · ${pipeline ?? String(row.intent)}`,
        source_status: status, observation, status_text: statusText(observation, status, partial, unknown, null),
        external_outcome_unknown: unknown, partial_outputs: partial, progress: null, pause_reason: null,
        error: latest ? errorOf(latest.error_code, latest.error_message, latest.error_fix) : null,
        related: { node_id: null, pipeline_id: pipeline, recipe_id: recipe, material_ids: outputs, song_versions: this.refsFor(links, outputs), delivery_version: null },
        created_at: String(row.created_at), updated_at: String(row.updated_at), finished_at: TERMINAL.has(status) ? str(latest?.finished_at) : null,
        execution: executionOf(backend ? [backend] : [], 'recorded'),
      } satisfies Summary;
    });
  }

  // ---- GraphJob ------------------------------------------------------------------------------------------------------------

  private graphJobRows(projectId?: string, sourceId?: string, activeOnly = false): { rows: Row[]; total: number } {
    let where = sourceId !== undefined ? 'WHERE job_id=?' : projectId !== undefined ? 'WHERE project_id=?' : '';
    if (activeOnly) where += `${where ? ' AND' : 'WHERE'} (status NOT IN ('succeeded','failed','canceled') OR error_json LIKE '%"PROVIDER_OBSERVATION_EXHAUSTED"%')`;
    const args = sourceId !== undefined ? [sourceId] : projectId !== undefined ? [projectId] : [];
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM graph_jobs ${where}`).get(...args) as Row).n);
    return { rows: this.all(`SELECT job_id,project_id,node_id,status,run_ids_json,outputs_json,error_json,created_at,updated_at,finished_at,
      CASE WHEN json_valid(snapshot_json) THEN json_object('graph_revision',snapshot_json -> '$.graph_revision',
        'expected_run_count',snapshot_json -> '$.expected_run_count',
        'execution_placement',json_object('backend',snapshot_json -> '$.execution_placement.backend')) ELSE '{}' END AS snapshot_json
      FROM graph_jobs ${where} ORDER BY updated_at DESC, job_id DESC LIMIT ${SCAN_CAP}`, ...args), total };
  }
  /** Node runs, provider tasks and linked provider WorkItems of the given jobs, keyed by node_run_id. */
  private graphRunFacts(rows: Row[]) {
    const runIds = unique(rows.flatMap(r => ids(json(r.run_ids_json, []))));
    const runs = new Map(this.allIn('SELECT node_run_id,status,outputs_json,error_json,created_at,finished_at FROM graph_node_runs WHERE node_run_id IN (?)', runIds).map(r => [String(r.node_run_id), r]));
    const providers = this.hasTable('graph_provider_tasks')
      ? new Map(this.allIn('SELECT node_run_id,provider,state,external_task_id FROM graph_provider_tasks WHERE node_run_id IN (?)', runIds).map(r => [String(r.node_run_id), r])) : new Map<string, Row>();
    // A graph run that went through the provider queue keeps the WorkItem keyed `graph_<node_run_id>`.
    const workitems = new Map(this.allIn('SELECT idempotency_key,status FROM workitems WHERE idempotency_key IN (?)', runIds.map(id => 'graph_' + id)).map(r => [String(r.idempotency_key).slice(6), String(r.status)]));
    const cancelRequested = new Set(this.allIn("SELECT DISTINCT job_id FROM graph_job_events WHERE type='cancel_requested' AND job_id IN (?)", rows.map(r => String(r.job_id))).map(r => String(r.job_id)));
    // Only running source rows can become queued; retain all their run IDs, even terminal ones.
    const runningRunIds = unique(rows.filter(row => row.status === 'running').flatMap(row => ids(json(row.run_ids_json, []))));
    const waiting = this.hasTable('cloud_execution_queue') ? new Set(this.allIn("SELECT node_run_id FROM graph_node_runs r WHERE node_run_id IN (?) AND (EXISTS(SELECT 1 FROM cloud_execution_queue q WHERE q.execution_key='node:'||r.node_run_id AND q.state='queued') OR EXISTS(SELECT 1 FROM workitems w JOIN attempts a ON a.run_id=w.current_run_id JOIN cloud_execution_queue q ON q.execution_key='attempt:'||a.attempt_id WHERE w.idempotency_key='graph_'||r.node_run_id AND q.state='queued'))", runningRunIds).map(row => String(row.node_run_id))) : new Set<string>();
    return { runs, providers, workitems, cancelRequested, waiting };
  }
  private nodeTitles = new Map<string, Map<string, string>>();
  /** The node title in the frozen graph revision the job ran, not the editable current canvas. */
  private nodeTitle(projectId: string, revision: unknown, nodeId: string): string | null {
    if (!Number.isSafeInteger(revision)) return null;
    const key = `${projectId}\u0000${revision}`;
    let titles = this.nodeTitles.get(key);
    if (!titles) {
      const graph = json<{ nodes?: Array<{ id?: unknown; title?: unknown }> }>(this.runtime.getStore().getGraphRevision(projectId, Number(revision))?.graph_json, {});
      titles = new Map((graph.nodes ?? []).flatMap(n => typeof n.id === 'string' && typeof n.title === 'string' && n.title ? [[n.id, n.title] as [string, string]] : []));
      this.nodeTitles.set(key, titles);
    }
    return titles.get(nodeId) ?? null;
  }
  private graphJobSummaries(rows: Row[], includeTitles = true): { summaries: Summary[]; facts: ReturnType<WorkbenchTaskObservationService['graphRunFacts']> } {
    const facts = this.graphRunFacts(rows);
    const outputsOf = (row: Row) => unique([...values(json(row.outputs_json, {})), ...ids(json(row.run_ids_json, [])).flatMap(id => values(json(facts.runs.get(id)?.outputs_json, {})))]);
    const outputsByRow = new Map(rows.map(row => [row, outputsOf(row)]));
    const links = this.songVersions(rows.flatMap(row => outputsByRow.get(row)!));
    this.nodeTitles.clear();
    const summaries = rows.map(row => {
      const id = String(row.job_id), status = String(row.status), runIds = ids(json(row.run_ids_json, [])), outputs = outputsByRow.get(row)!;
      const snapshot = json<{ graph_revision?: unknown; expected_run_count?: unknown; execution_placement?: { backend?: string } }>(row.snapshot_json, {});
      const providers = runIds.flatMap(runId => str(facts.providers.get(runId)?.provider) ?? []);
      const planned = snapshot.execution_placement?.backend;
      // A failed job whose automatic observation budget ran out (PROVIDER_OBSERVATION_EXHAUSTED) kept its original cloud task, which was never confirmed
      // finished or failed: the outcome is unknown and only a read-only reconcile of that task is allowed, never a new run.
      const observationExhausted = status === 'failed' && json<Row | null>(row.error_json, null)?.code === 'PROVIDER_OBSERVATION_EXHAUSTED';
      const unknown = observationExhausted || runIds.some(runId => {
        const provider = facts.providers.get(runId), workitem = facts.workitems.get(runId);
        return provider?.state === 'unknown' || workitem === 'unknown' || workitem === 'reconciling' ||
          (provider?.state === 'submitting' && !str(provider.external_task_id) && !['queued', 'running'].includes(status));
      });
      const observation: WorkbenchTaskObservation = TERMINAL.has(status) ? status as WorkbenchTaskObservation
        : facts.cancelRequested.has(id) ? 'cancel_requested' : unknown ? 'outcome_unknown'
        : status === 'running' && runIds.length > 0 && runIds.filter(id => !TERMINAL.has(String(facts.runs.get(id)?.status))).every(id => facts.waiting.has(id)) && runIds.some(id => facts.waiting.has(id)) ? 'queued'
        : ['queued', 'running', 'reconciling'].includes(status) ? status as WorkbenchTaskObservation : 'outcome_unknown';
      const partial = status !== 'succeeded' && outputs.length > 0, error = json<Row | null>(row.error_json, null);
      const expected = Number(snapshot.expected_run_count ?? runIds.length) || runIds.length;
      const nodeId = String(row.node_id), projectId = String(row.project_id), title = includeTitles ? this.nodeTitle(projectId, snapshot.graph_revision, nodeId) : null;
      return {
        task_id: `graph_job:${id}`, source_kind: 'graph_job', source_id: id, project_id: projectId,
        title: `画布节点 · ${title ?? nodeId}`, source_status: status, observation, status_text: statusText(observation, status, partial, unknown, null),
        external_outcome_unknown: unknown, partial_outputs: partial,
        progress: { completed: runIds.filter(runId => facts.runs.get(runId)?.status === 'succeeded').length, total: Math.max(expected, runIds.length) },
        pause_reason: null, error: error ? errorOf(error.code, error.message, error.fix) : null,
        related: { node_id: nodeId, pipeline_id: null, recipe_id: null, material_ids: outputs, song_versions: this.refsFor(links, outputs), delivery_version: null },
        created_at: String(row.created_at), updated_at: String(row.updated_at), finished_at: str(row.finished_at),
        execution: executionOf(providers.length ? providers : planned ? [planned] : [], providers.length ? 'recorded' : 'planned'),
      } satisfies Summary;
    });
    return { summaries, facts };
  }

  // ---- Sources -------------------------------------------------------------------------------------------------------------

  private async source(kind: WorkbenchTaskSourceKind, projectId?: string, activeOnly = false): Promise<Source> {
    const report = (available: boolean, total: number | null, scanned: number, reason: string | null) =>
      ({ source_kind: kind, available, total, scanned, truncated: total !== null && total > scanned, reason });
    if (kind === 'generation') {
      const service = new GenerationObservation(this.runtime.getStore()), { rows, total } = service.rows(projectId, undefined, activeOnly);
      return { summaries: service.summaries(rows), report: report(true, total, rows.length, null), generationRows: new Map(rows.map(row => [String(row.source_id), row])) };
    }
    if (kind === 'workitem') {
      if (!this.hasTable('workitems')) return { summaries: [], report: report(false, null, 0, '当前存储没有 WorkItem 表') };
      const { rows, total } = this.workItemRows(projectId, undefined, activeOnly);
      return { summaries: this.workItemSummaries(rows), report: report(true, total, rows.length, null) };
    }
    if (!this.hasTable('graph_jobs')) return { summaries: [], report: report(false, null, 0, '当前存储没有持久图任务表') };
    const { rows, total } = this.graphJobRows(projectId, undefined, activeOnly);
    return { summaries: this.graphJobSummaries(rows, false).summaries, report: report(true, total, rows.length, null), graphRows: new Map(rows.map(row => [String(row.job_id), row])) };
  }

  async list(query: WorkbenchTaskListQuery, includeMetrics = false, includeProgress = false): Promise<WorkbenchTaskList> {
    this.assertProject(query.project_id);
    if (query.cursor && query.offset) throw new PlatformError('VALIDATION_FAILED', '分页游标与页码偏移不可混用', '使用 cursor 或 offset 中的一种分页方式。', 400);
    const activeOnly = Boolean(query.active_only || query.execution_view);
    let after: { u: string; t: string } | null = null;
    if (query.cursor) {
      after = json<{ u?: unknown; t?: unknown } | null>(Buffer.from(query.cursor, 'base64url').toString('utf8'), null) as { u: string; t: string } | null;
      if (!after || typeof after.u !== 'string' || typeof after.t !== 'string') throw new PlatformError('VALIDATION_FAILED', '分页游标无效', '使用上一页返回的 next_cursor，或去掉 cursor 从第一页开始。', 400);
    }
    const sources = await Promise.all(KINDS.filter(kind => !query.source_kind || query.source_kind === kind).map(kind => this.source(kind, query.project_id, activeOnly)));
    let scanned = sources.flatMap(s => s.summaries);
    if (activeOnly && !query.source_kind && this.hasTable('graph_jobs')) {
      const childWorkitems = new Set(this.all(`SELECT w.workitem_id FROM workitems w WHERE w.idempotency_key IN
        (SELECT 'graph_'||r.value FROM graph_jobs j, json_each(CASE WHEN json_valid(j.run_ids_json) THEN j.run_ids_json ELSE '[]' END) r
          WHERE j.status IN ('queued','running','reconciling'))`).map(row => String(row.workitem_id)));
      scanned = scanned.filter(task => task.source_kind !== 'workitem' || !childWorkitems.has(task.source_id));
    }
    if (query.execution_view) scanned = scanned.filter(task => {
      const unresolved = task.external_outcome_unknown || task.observation === 'outcome_unknown';
      return query.execution_view === 'unresolved' ? unresolved : !unresolved && !TERMINAL.has(task.observation);
    });
    const byObservation: Partial<Record<WorkbenchTaskObservation, number>> = {};
    for (const task of scanned) byObservation[task.observation] = (byObservation[task.observation] ?? 0) + 1;
    const ordered = scanned.filter(task => !query.observation || task.observation === query.observation)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.task_id.localeCompare(b.task_id))
      .filter(task => !after || task.updated_at < after.u || (task.updated_at === after.u && task.task_id > after.t));
    // Counts and status filters use every row; only the returned page needs frozen canvas titles.
    const graphRows = sources.find(source => source.graphRows)?.graphRows;
    const offset = query.offset ?? 0, page = ordered.slice(offset, offset + query.limit).map(task => {
      if (task.source_kind !== 'graph_job') return task;
      const row = graphRows!.get(task.source_id)!, snapshot = json<{ graph_revision?: unknown }>(row.snapshot_json, {});
      const title = this.nodeTitle(String(row.project_id), snapshot.graph_revision, String(row.node_id));
      return { ...task, title: `画布节点 · ${title ?? String(row.node_id)}` };
    }), last = page.at(-1);
    const observedAt = new Date().toISOString(), generationRows = sources.find(source => source.generationRows)?.generationRows;
    const graphMetrics = includeMetrics ? this.graphMetrics(page) : undefined;
    return WorkbenchTaskList.parse({
      schema: 'acp-workbench-task-list-v1', project_id: query.project_id ?? null, tasks: includeProgress ? this.withActivity(includeMetrics ? page.map(task => this.withMetrics(task, observedAt, generationRows?.get(task.source_id), graphMetrics?.get(task.source_id))) : page) : includeMetrics ? page.map(task=>this.withMetrics(task, observedAt, generationRows?.get(task.source_id), graphMetrics?.get(task.source_id))) : page,
      next_cursor: ordered.length > offset + page.length && last ? Buffer.from(JSON.stringify({ u: last.updated_at, t: last.task_id })).toString('base64url') : null,
      counts: {
        total: scanned.length,
        by_source: Object.fromEntries(KINDS.map(kind => [kind, scanned.filter(task => task.source_kind === kind).length])),
        by_observation: byObservation,
        external_outcome_unknown: scanned.filter(t => t.external_outcome_unknown).length,
        partial_outputs: scanned.filter(t => t.partial_outputs).length,
        ...(activeOnly ? { by_execution: Object.fromEntries(['cloud','local','api','mixed','unknown'].map(location => {
          const tasks = scanned.filter(task => (task.execution?.location ?? 'unknown') === location);
          return [location, { running: tasks.filter(task => ['running','inspecting','reconciling'].includes(task.observation) && !task.external_outcome_unknown).length,
            queued: tasks.filter(task => task.observation === 'queued').length,
            attention: tasks.filter(task => !['queued','running','inspecting','reconciling'].includes(task.observation) || task.external_outcome_unknown).length }];
        })) } : {}),
      },
      sources: sources.map(s => s.report),
    });
  }

  // ---- Detail --------------------------------------------------------------------------------------------------------------

  async detail(kind: WorkbenchTaskSourceKind, sourceId: string, projectId?: string, includeMetrics = false, includeProgress = false): Promise<WorkbenchTaskDetail> {
    this.assertProject(projectId);
    const owned = (task: Summary | undefined) => task && (projectId === undefined || task.project_id === projectId) ? includeMetrics ? this.withMetrics(task, new Date().toISOString()) : task : notFound();
    if (kind === 'generation') {
      const service = new GenerationObservation(this.runtime.getStore()), row = service.rows(undefined, sourceId).rows[0];
      if (!row || projectId !== undefined && row.project_id !== projectId) notFound();
      const detail = service.detail(row!);
      if (includeMetrics) detail.task = this.withMetrics(detail.task, new Date().toISOString(), row);
      return WorkbenchTaskDetail.parse(detail);
    }
    if (kind === 'workitem') {
      if (!this.hasTable('workitems')) notFound();
      const task = owned(this.workItemSummaries(this.workItemRows(undefined, sourceId).rows)[0]);
      const latestAttempt=this.db.prepare('SELECT MAX(attempt_number) n FROM attempts WHERE workitem_id=?').get(sourceId)?.n;
      const steps = this.all(`SELECT * FROM attempts WHERE workitem_id=? ORDER BY attempt_number LIMIT ${STEP_CAP}`, sourceId).map((a): Step => {
        const snapshot = json<Row | null>(a.resolution_snapshot_json, null);
        return { ...(includeProgress?{activity:a.attempt_number===latestAttempt?readExecutionProgress(this.runtime.getStore(),`workitem:${sourceId}`):null}:{}), step_id: String(a.attempt_id), kind: 'attempt', label: `第 ${Number(a.attempt_number)} 次尝试`, status: String(a.status), provider_state: null,
          external_task_recorded: Boolean(str(snapshot?.external_task_id)), output_material_ids: ids(json(a.output_material_ids, [])),
          error: errorOf(a.error_code, a.error_message, a.error_fix), created_at: str(a.created_at), finished_at: str(a.finished_at) };
      });
      const { events, truncated } = this.events('SELECT seq,type,payload_json,at FROM events WHERE task_handle=?', sourceId);
      return this.detailOf(task, steps, events, truncated, this.workItemActions(task, steps));
    }
    if (kind === 'graph_job') {
      if (!this.hasTable('graph_jobs')) notFound();
      const rows = this.graphJobRows(undefined, sourceId).rows, { summaries, facts } = this.graphJobSummaries(rows);
      const task = owned(summaries[0]), runIds = ids(json(rows[0]!.run_ids_json, []));
      const steps = runIds.slice(0, STEP_CAP).map((runId): Step => {
        const run = facts.runs.get(runId), provider = facts.providers.get(runId), error = json<Row | null>(run?.error_json, null);
        return { ...(includeProgress?{activity:readExecutionProgress(this.runtime.getStore(),`node:${runId}`)}:{}), step_id: runId, kind: 'node_run', label: null, status: run ? String(run.status) : 'missing', provider_state: str(provider?.state),
          external_task_recorded: Boolean(str(provider?.external_task_id)), output_material_ids: values(json(run?.outputs_json, {})),
          error: error ? errorOf(error.code, error.message, error.fix) : null, created_at: str(run?.created_at), finished_at: str(run?.finished_at) };
      });
      const { events, truncated } = this.events('SELECT seq,type,payload_json,at FROM graph_job_events WHERE job_id=?', sourceId);
      return this.detailOf(task, steps, events, truncated, this.graphJobActions(task, runIds, facts), task.related.song_versions.length ? SONG_NOTE : null);
    }
    return notFound();
  }

  private graphMetrics(tasks: Summary[]): Map<string, GraphMetrics> {
    const metrics = new Map(tasks.filter(task => task.source_kind === 'graph_job').map(task => [task.source_id, { events: [], runIds: [], receipts: [] } as GraphMetrics]));
    if (!metrics.size) return metrics;
    const jobIds = [...metrics.keys()];
    for (const row of this.allIn('SELECT job_id,run_ids_json FROM graph_jobs WHERE job_id IN (?)', jobIds)) metrics.get(String(row.job_id))!.runIds = unique(ids(json(row.run_ids_json, [])));
    for (const event of this.allIn("SELECT job_id,seq,type,at FROM graph_job_events WHERE job_id IN (?) AND type IN ('queued','started','succeeded','failed','canceled') ORDER BY seq", jobIds)) metrics.get(String(event.job_id))!.events.push(event);
    if (this.hasTable('graph_provider_tasks')) {
      const byRun = new Map<string, Row[]>();
      const runIds = unique([...metrics.values()].flatMap(metric => metric.runIds));
      for (const receipt of this.allIn('SELECT p.*,n.project_id FROM graph_provider_tasks p JOIN graph_node_runs n ON n.node_run_id=p.node_run_id WHERE p.node_run_id IN (?)', runIds)) {
        const id = String(receipt.node_run_id), rows = byRun.get(id) ?? [];
        rows.push(receipt); byRun.set(id, rows);
      }
      // Match the detail query's primary-key order within each IN chunk.
      for (const metric of metrics.values()) for (let i = 0; i < metric.runIds.length; i += IN_CHUNK) {
        const chunk = metric.runIds.slice(i, i + IN_CHUNK).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
        metric.receipts.push(...chunk.flatMap(id => byRun.get(id) ?? []));
      }
    }
    return metrics;
  }

  private withMetrics(task: Summary, observedAt: string, generationRow?: Row, graphMetrics?: GraphMetrics): Summary {
    let queue = duration(null, null, 'complete', 'unavailable', ''), execution = duration(null, null, 'complete', 'unavailable', '');
    let cost = receiptCosts([], 0);
    if (task.source_kind === 'graph_job') {
      const events = graphMetrics?.events ?? this.all("SELECT seq,type,at FROM graph_job_events WHERE job_id=? AND type IN ('queued','started','succeeded','failed','canceled') ORDER BY seq", task.source_id);
      const queued = events.filter(event => event.type === 'queued').at(-1), started = events.filter(event => event.type === 'started').at(-1);
      const terminal = events.filter(event => ['succeeded','failed','canceled'].includes(String(event.type))).at(-1);
      const waiting = task.source_status === 'queued', from = str(queued?.at) ?? task.created_at;
      queue = duration(from, waiting ? observedAt : str(started?.at), waiting ? 'elapsed' : 'complete', `${queued ? 'graph_job_events:queued' : 'graph_jobs.created_at'} / ${waiting ? 'observed_at' : 'graph_job_events:started'}`, waiting ? '本次排队截至观察时刻。' : '最近一次排队至开始；不计为执行耗时。');
      const active = ['running','reconciling'].includes(task.source_status), finish = str(terminal?.at) ?? task.finished_at;
      execution = duration(str(started?.at), active ? observedAt : finish, active ? 'elapsed' : 'complete', `graph_job_events:started / ${active ? 'observed_at' : terminal ? 'graph_job_events:terminal' : 'graph_jobs.finished_at'}`, '最近一次执行阶段墙钟历时，含后端等待、收集或对账；不是 GPU 计算时间。');
      const runIds = graphMetrics?.runIds ?? unique(ids(json(this.db.prepare('SELECT run_ids_json FROM graph_jobs WHERE job_id=?').get(task.source_id)?.run_ids_json, [])));
      const receipts = graphMetrics ? graphMetrics.receipts.filter(receipt => receipt.project_id === task.project_id) : this.hasTable('graph_provider_tasks') ? this.allIn('SELECT p.*,n.project_id FROM graph_provider_tasks p JOIN graph_node_runs n ON n.node_run_id=p.node_run_id WHERE p.node_run_id IN (?)', runIds).filter(receipt => receipt.project_id === task.project_id) : [];
      cost = receiptCosts(receipts, runIds.length);
    } else if (task.source_kind === 'workitem') {
      const latest = this.all('SELECT run_id,status,started_at,finished_at FROM runs WHERE workitem_id=? ORDER BY attempt_number DESC LIMIT 1', task.source_id)[0];
      const queued = this.all("SELECT at FROM events WHERE task_handle=? AND type='run.queued' ORDER BY seq DESC LIMIT 1", task.source_id)[0];
      const waiting = task.source_status === 'queued';
      queue = duration(str(queued?.at) ?? task.created_at, waiting ? observedAt : str(latest?.started_at), waiting ? 'elapsed' : 'complete', `${queued ? 'events:run.queued' : 'workitems.created_at'} / ${waiting ? 'observed_at' : 'runs.started_at'}`, '最近一次排队时间，与历史尝试的执行时间分开。');
      const active = latest?.status === 'running' && ['running','unknown','reconciling','inspecting'].includes(task.source_status);
      execution = duration(str(latest?.started_at), active ? observedAt : str(latest?.finished_at), active ? 'elapsed' : 'complete', `runs:${str(latest?.run_id) ?? 'unavailable'}`, '最近一次尝试的执行阶段墙钟历时，含后端等待或对账；不是 GPU 计算时间。');
      cost.note = 'WorkItem 的适配器快照未保存可核验的金额/币种回执；实际费用未知，不按任务名或用户请求键借用其他任务的账单。';
    } else if (task.source_kind === 'generation') {
      const row = generationRow ?? new GenerationObservation(this.runtime.getStore()).rows(undefined, task.source_id).rows[0];
      const active = ['queued','running'].includes(task.source_status);
      queue = duration(task.created_at, task.source_status === 'queued' ? observedAt : str(row?.started_at), task.source_status === 'queued' ? 'elapsed' : 'complete', 'generation_queue', '排队至实际开始。');
      execution = duration(str(row?.started_at), active && task.source_status !== 'queued' ? observedAt : task.finished_at, active ? 'elapsed' : 'complete', 'generation_queue', '生成调用的实际墙钟历时。');
    }
    return { ...task, metrics: { observed_at: observedAt, queue, execution, cost } };
  }

  private withActivity(tasks:Summary[]): Summary[] {
    if(!this.hasTable('execution_progress'))return tasks;
    const jobs=new Map(this.allIn('SELECT job_id,run_ids_json FROM graph_jobs WHERE job_id IN (?)',tasks.filter(task=>task.source_kind==='graph_job').map(task=>task.source_id)).map(row=>[String(row.job_id),ids(json(row.run_ids_json,[]))]));
    const keys=(task:Summary)=>task.source_kind==='workitem'?[`workitem:${task.source_id}`]:(jobs.get(task.source_id)??[]).map(id=>`node:${id}`);
    const rows=new Map(this.allIn('SELECT execution_key,snapshot_json FROM execution_progress WHERE execution_key IN (?)',tasks.flatMap(keys)).map(row=>[String(row.execution_key),json<{current?:Summary['activity']}>(row.snapshot_json,{})]));
    return tasks.map(task=>{const activity=keys(task).flatMap(key=>rows.get(key)?.current??[]).sort((a,b)=>b!.at.localeCompare(a!.at))[0];return activity?{...task,activity}:task;});
  }
  async progress(query: import('@acp/contract/tasks').ExecutionProgressQuery) {
    if (query.project_id) {
      const list=await this.list(WorkbenchTaskListQuery.parse({project_id:query.project_id,offset:query.offset,limit:query.limit}),false,true);
      return {tasks:list.tasks,total:list.counts.total,offset:query.offset,limit:query.limit};
    }
    const batches=['asset_candidate_generations','singer_candidate_generations'].filter(table=>this.hasTable(table));
    const batch=batches.map(table=>this.db.prepare(`SELECT project_id,plan_json,
      CASE WHEN typeof(plan_json)='text' AND json_valid(plan_json) THEN json_type(plan_json)='array'
        AND NOT EXISTS(SELECT 1 FROM json_each(plan_json) slot WHERE slot.type<>'object') ELSE 0 END AS plan_keys_valid
      FROM ${table} WHERE generation_id=?`).get(query.generation_id!)).find(Boolean);
    if (!batch) return notFound();
    // Legacy non-object slots keep the original correlated short-circuit errors.
    const from=batch.plan_keys_valid
      ? `FROM graph_jobs j WHERE (j.project_id,j.node_id) IN (SELECT COALESCE(json_extract(slot.value,'$.project_id'),?),json_extract(slot.value,'$.node_id') FROM json_each(?) slot)`
      : `FROM graph_jobs j WHERE EXISTS(SELECT 1 FROM json_each(?) slot WHERE j.project_id=COALESCE(json_extract(slot.value,'$.project_id'),?) AND j.node_id=json_extract(slot.value,'$.node_id'))`;
    const args=batch.plan_keys_valid ? [String(batch.project_id??''),String(batch.plan_json)] : [String(batch.plan_json),String(batch.project_id??'')];
    const total=Number(this.db.prepare(`SELECT count(*) n ${from}`).get(...args)!.n);
    const jobs=this.all(`SELECT j.* ${from} ORDER BY j.updated_at DESC,j.job_id DESC LIMIT ? OFFSET ?`,...args,query.limit,query.offset);
    return {tasks:this.withActivity(this.graphJobSummaries(jobs).summaries),total,offset:query.offset,limit:query.limit};
  }
  private events(sql: string, sourceId: string): { events: Event[]; truncated: boolean } {
    const rows = this.all(`${sql} ORDER BY seq DESC LIMIT ${EVENT_CAP + 1}`, sourceId);
    return { events: rows.slice(0, EVENT_CAP).reverse().map(r => ({ seq: Number(r.seq), type: String(r.type), at: String(r.at), payload: json<Record<string, unknown>>(r.payload_json, {}) })), truncated: rows.length > EVENT_CAP };
  }
  private detailOf(task: Summary, steps: Step[], events: Event[], truncated: boolean, actions: WorkbenchTaskAction[], note: string | null = null): WorkbenchTaskDetail {
    const project = task.project_id ? this.runtime.getStore().getProject(task.project_id) : undefined;
    const inputs = task.source_kind === 'workitem' ? json<Row>(this.db.prepare('SELECT inputs_json FROM workitems WHERE workitem_id=?').get(task.source_id)?.inputs_json, {}) : {};
    const context = { project_name: project?.name ?? null, request_summary: str(inputs.text)?.slice(0, 2000) ?? null };
    const songs = unique(task.related.song_versions.map(v => `${v.song_id}\u0000${v.version_id}`)).map(key => key.split('\u0000') as [string, string]);
    for (const [song, version] of songs) actions.push(
      { action: 'inspect_song_version', method: 'GET', path: `/songs/${enc(song)}/versions/${enc(version)}`, submits_new_work: false, note: '该产物所属的确切歌曲版本' },
      { action: 'inspect_song_pipeline', method: 'GET', path: `/music/pipeline/songs/${enc(song)}`, submits_new_work: false, note: '试听、听审与定稿在歌曲流水线中判断' });
    return WorkbenchTaskDetail.parse({ schema: 'acp-workbench-task-v1', task, steps, events, events_truncated: truncated, actions, context, domain_note: note ?? (songs.length ? SONG_NOTE : null) });
  }

  // ---- Existing entry points -----------------------------------------------------------------------------------------------

  private workItemActions(task: Summary, steps: Step[]): WorkbenchTaskAction[] {
    const base = `/workitems/${enc(task.source_id)}`, status = task.source_status;
    const actions: WorkbenchTaskAction[] = [
      { action: 'inspect', method: 'GET', path: base, submits_new_work: false, note: '原工作项' },
      { action: 'events', method: 'GET', path: `${base}/events`, submits_new_work: false, note: '原事件，按 seq 续读' },
      { action: 'steps', method: 'GET', path: `${base}/attempts`, submits_new_work: false, note: '全部尝试及其产物' },
    ];
    if (['queued', 'running', 'inspecting'].includes(status)) actions.push({ action: 'cancel', method: 'POST', path: `${base}/cancel`, submits_new_work: false, note: '取消排队或执行中的工作项' });
    if ((status === 'unknown' || status === 'reconciling') && steps.at(-1)?.status === 'running' && steps.at(-1)?.external_task_recorded)
      actions.push({ action: 'reconcile_original', method: 'POST', path: `${base}/reconcile`, submits_new_work: false, note: '只查询并取回原外部任务的结果，不重新提交；后端不支持对账时 Runtime 会拒绝' });
    if (status === 'failed' || status === 'canceled')
      actions.push({ action: 'retry_new_attempt', method: 'POST', path: `${base}/retry`, submits_new_work: true, note: '新建一次尝试并重新提交生成，可能产生费用；原尝试与产物保留' });
    return actions;
  }

  private graphJobActions(task: Summary, runIds: string[], facts: ReturnType<WorkbenchTaskObservationService['graphRunFacts']>): WorkbenchTaskAction[] {
    const base = `/graph/jobs/${enc(task.source_id)}`, status = task.source_status;
    const actions: WorkbenchTaskAction[] = [
      { action: 'inspect', method: 'GET', path: base, submits_new_work: false, note: '原图任务' },
      { action: 'events', method: 'GET', path: `${base}/events`, submits_new_work: false, note: '原事件，按 seq 续读' },
      { action: 'provider_tasks', method: 'GET', path: `${base}/provider-tasks`, submits_new_work: false, note: '每次节点运行的外部任务身份；对账需要的原任务编号在这里' },
    ];
    if ((status === 'queued' || status === 'running') && task.observation !== 'cancel_requested')
      actions.push({ action: 'cancel', method: 'POST', path: `${base}/cancel`, submits_new_work: false, note: '取消图任务；外部任务正在对账时 Runtime 会拒绝' });
    const providers = runIds.map(runId => facts.providers.get(runId)), provider = str(providers[0]?.provider);
    if (status === 'failed' && runIds.length && provider && RECONCILE_PATH[provider] && providers.every(p => p && p.provider === provider && str(p.external_task_id)))
      actions.push({ action: 'reconcile_original', method: 'POST', path: `${base}/${RECONCILE_PATH[provider]}`, submits_new_work: false,
        note: '只对账原外部任务、不重新推理；需逐项提交原 node_run_id、外部任务编号与请求摘要，图或输入已变化时 Runtime 会拒绝' });
    return actions;
  }

}
