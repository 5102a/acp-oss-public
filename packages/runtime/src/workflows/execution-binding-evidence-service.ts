import { EXECUTION_BINDINGS, EXECUTION_BINDING_EVIDENCE_NOTICE, ExecutionBindingEvidenceList, PlatformError, WORKFLOW_IMPLEMENTATIONS, resolveWorkspaceBindingAssociation,
  type ExecutionBindingEvidence, type ExecutionBindingEvidenceSourceStatus, type ExecutionBindingRoute, type ExecutionBindingSource,
  type ImageExecutionBinding, type ObservedInference, type ObservedProviderTask, type RecordedQualification, type VideoExecutionBinding, type WorkspaceBindingRoute } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { ImageWorkspaceService } from '../features/image/workspace-service.ts';
import type { VideoWorkspaceService } from '../features/video/workbench/video-workspace-service.ts';
import type { MusicWorkspaceService } from '../workbench/music-workspace-service.ts';

/** The parts of each workspace service this projection reads; tests may supply a controlled catalog. */
export type ImageEvidenceSource = Pick<ImageWorkspaceService, 'catalog' | 'configuredBindings'>;
export type VideoEvidenceSource = Pick<VideoWorkspaceService, 'catalog' | 'configuredBindings'>;
export type MusicEvidenceSource = Pick<MusicWorkspaceService, 'catalog' | 'bindingIdentities'>;
export type ExecutionBindingEvidenceSources = { images?: ImageEvidenceSource; videos?: VideoEvidenceSource; music?: MusicEvidenceSource };

type Region = 'cn' | 'international' | 'local';
/** What must match on the frozen node (and the receipt when it records it) for a provider task to be this binding's evidence. */
type Identity = { key: string; binding_id: string; region: Region; cloud: string; prompt_sha256: string | null };
type Row = Omit<ExecutionBindingEvidence, 'observed'> & { identity: Identity | null };
type ProviderRow = { node_run_id: string; provider: string; external_task_id: string | null; state: ObservedProviderTask['provider_state']; updated_at: string;
  receipt_cloud: string | null; receipt_region: string | null; project_id: string; node_id: string; graph_revision: number; run_status: string;
  outputs_json: string; error_json: string | null; finished_at: string | null };
type Frozen = { cloud: string | null; region: unknown; prompt_sha256: unknown; identity: Record<string, unknown> } | null;

/**
 * A local inline binding has no cloud workflow: its receipts and frozen nodes are attributed through the binding's own canonical-graph reference, spelled
 * as a pseudo workflow id so the cloud matching below needs no second path.
 */
const localCloud = (kind: string, bindingId: string) => `local:inline:${kind}:${bindingId}`;
const IDENTITY_KEYS = { image: 'workbench_binding', video: 'workbench_video_binding', native: 'native_comfy_yue2_binding_id' } as const;
const NOT_TRACKED: ObservedInference = { state: 'not_tracked', reason: '契约静态绑定不在节点上记录绑定身份，无法把提供方任务精确归到这一行', exact: null, same_cloud_workflow_unattributed: null };
const UNIDENTIFIED: ObservedInference = { state: 'not_tracked', reason: '列表中有此绑定，但读不到它的配置身份（区域或云端工作流），无法关联提供方任务', exact: null, same_cloud_workflow_unattributed: null };
const MAX_TEXT = 300;
/** Literal values of credential-like environment variables, longest first, so a provider message echoing one is caught exactly. */
const secretValues = () => Object.entries(process.env)
  .filter((entry): entry is [string, string] => /api[_-]?key|token|secret|password|cookie|credential/i.test(entry[0]) && typeof entry[1] === 'string' && entry[1].length >= 8)
  .map(([, value]) => value).sort((a, b) => b.length - a.length);
/**
 * Diagnostic text for this projection only (the existing catalogs keep their wording): no credential value, URL query, local absolute path or long
 * opaque token, and bounded in length so an echoed request body or prompt cannot come through whole.
 */
export function evidenceText(text: string): string {
  let value = text;
  for (const secret of secretValues()) value = value.split(secret).join('<redacted>');
  value = value
    .replace(/\bfile:\/\/\S+/gi, '<path>')
    .replace(/(https?:\/\/[^\s?#'"]+)[?#][^\s'"]*/gi, '$1?<redacted>')
    .replace(/\\\\[^\s\\]+\\[^\s'"，。；：）)]*/g, '<path>')
    .replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s'"，。；：）)]*/g, '<path>')
    .replace(/(?<![\w:/])\/(?:[\w.-]+\/)+[\w.-]*/g, '<path>')
    .replace(/\b(bearer)\s+\S+/gi, '$1 <redacted>')
    .replace(/\b(api[_-]?key|apikey|access[_-]?key|token|secret|password|passwd|authorization|cookie)(\s*["']?\s*[:=]\s*["']?)[^\s"',;，；]+/gi, '$1$2<redacted>')
    // Opaque keys mix letters and digits without separators; a sha256 digest and an UPPER_SNAKE error code stay readable.
    .replace(/(?<![A-Za-z0-9])(?![a-f0-9]{64}(?![A-Za-z0-9]))(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{32,}(?![A-Za-z0-9])/g, '<redacted>');
  return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
}
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Read-only evidence ladder per execution binding: static catalog, the workspace catalogs' current answer, node-registration check, the recorded
 * qualification, and real provider tasks attributed by the frozen node's binding identity. Composes existing catalogs and receipts; no new table,
 * state machine, qualification or submission.
 */
export class ExecutionBindingEvidenceService {
  constructor(private readonly runtime: RuntimeService, private readonly sources: ExecutionBindingEvidenceSources) {}

  async list(): Promise<ExecutionBindingEvidenceList> {
    const statuses: ExecutionBindingEvidenceSourceStatus[] = [];
    const rows: Row[] = [...this.staticRows()];
    statuses.push(status('contract_static', rows.length, null));
    for (const [source, read] of [['workbench_image', () => this.imageRows()], ['workbench_video', () => this.videoRows()], ['workbench_music', () => this.musicRows()]] as const) {
      try {
        const result = await read();
        if (!result) { statuses.push({ source, state: 'not_wired', binding_count: 0, error: { code: 'SOURCE_NOT_WIRED', message: '该工作区服务没有接入本证据入口' }, note: null }); continue; }
        rows.push(...result.rows); statuses.push(status(source, result.rows.length, result.note));
      } catch (error) {
        const code = error instanceof PlatformError && ERROR_CODE.test(error.code) ? error.code : 'SOURCE_READ_FAILED';
        const message = error instanceof PlatformError ? evidenceText(error.message) : '读取该来源的配置或云端目录失败';
        statuses.push({ source, state: 'error', binding_count: 0, error: { code, message }, note: null });
      }
    }
    const tasks = this.providerRows(), observed = this.attribute(rows, tasks);
    const bindings = rows.map(({ identity, ...row }) => ({ ...row, qualification: this.located(row.qualification, tasks), observed: observed.get(row.evidence_id) ?? (row.source === 'contract_static' ? NOT_TRACKED : UNIDENTIFIED) }));
    return ExecutionBindingEvidenceList.parse({ schema: 'acp-execution-binding-evidence-v1', read_at: new Date().toISOString(), notice: EXECUTION_BINDING_EVIDENCE_NOTICE, sources: statuses, bindings });
  }

  private staticRows(): Row[] {
    return EXECUTION_BINDINGS.map(binding => ({
      ...base('contract_static', binding.binding_id, 'static', null), backend_id: binding.backend_id,
      association: { state: 'static' as const, workflow_id: binding.workflow_id, capability_ids: WORKFLOW_IMPLEMENTATIONS.find(i => i.workflow_id === binding.workflow_id)?.capability_ids ?? [],
        declared_workflow_id: null, operation_ids: [], reason: null },
      static_catalog: { configured: binding.configured, status: binding.status, reason: binding.reason }, listing: null,
      node_check: { state: 'not_applicable' as const, detail: '静态目录不核对云端节点' },
      qualification: { state: 'not_applicable' as const, external_task_id: null, observed_at: null, in_this_database: null, provider_state: null }, identity: null,
    }));
  }

  private async imageRows() {
    if (!this.sources.images) return null;
    const configured = byId(this.sources.images.configuredBindings()), catalog = await this.sources.images.catalog();
    const rows = catalog.bindings.map(entry => {
      const binding = configured.get(entry.binding_id);
      return workspaceRow('workbench_image', entry.binding_id, entry.mode === 'upscale' ? 'image_upscale' : entry.mode === 'local_edit' ? 'image_local_edit' : entry.mode === 'edit' ? 'image_edit' : 'image_generate', entry.title, entry.region, binding,
        { ready: entry.ready, reason: evidenceText(entry.reason) }, { state: 'not_checked', detail: '图片列表只核对所有权与云端图摘要，不核对节点注册' },
        recorded(binding?.qualification.external_task_id ?? null, binding?.qualification.observed_at ?? null), binding ? identity(IDENTITY_KEYS.image, binding) : null);
    });
    return { rows, note: rows.length ? null : '没有已配置的图片绑定（配置文件不存在或为空）' };
  }

  private async videoRows() {
    if (!this.sources.videos) return null;
    const configured = byId(this.sources.videos.configuredBindings()), catalog = await this.sources.videos.catalog();
    const rows = catalog.bindings.map(entry => {
      const binding = configured.get(entry.binding_id);
      // The video catalog's qualification ends with the node-registration check, so ready proves it; not ready leaves the stage unknown.
      return workspaceRow('workbench_video', entry.binding_id, entry.input_mode === 'text' ? 'video_text' : 'video_first_frame', entry.title, entry.region, binding,
        { ready: entry.ready, reason: evidenceText(entry.reason) },
        entry.ready ? { state: 'verified', detail: '列表核验已通过云端节点注册检查' } : { state: 'not_verified', detail: `列表核验未通过：${evidenceText(entry.reason)}` },
        recorded(binding?.qualification.external_task_id ?? null, binding?.qualification.observed_at ?? null), binding ? identity(IDENTITY_KEYS.video, binding) : null);
    });
    return { rows, note: rows.length ? null : '没有已配置的视频绑定（配置文件不存在或为空）' };
  }

  private async musicRows() {
    if (!this.sources.music) return null;
    const catalog = await this.sources.music.catalog(), identities = new Map(this.sources.music.bindingIdentities().map(i => [i.binding_id, i]));
    const rows = catalog.bindings.map(entry => {
      const known = identities.get(entry.binding_id);
      return workspaceRow('workbench_music', entry.binding_id, 'music_native_comfy_yue2', null, entry.region,
        known ? { cloud_workflow_id: known.cloud_workflow_id, definition_sha256: null, ...(known.logical_workflow_id ? { logical_workflow_id: known.logical_workflow_id } : {}) } : undefined,
        { ready: entry.preparation_ready, reason: evidenceText(entry.reason) },
        { state: 'not_checked', detail: '列表只核对库内修订；云端图与节点在准备和提交前核对' },
        { state: 'not_in_config', external_task_id: null, observed_at: null, in_this_database: null, provider_state: null },
        known ? { key: IDENTITY_KEYS.native, binding_id: known.binding_id, region: known.region, cloud: known.cloud_workflow_id, prompt_sha256: known.prompt_sha256 } : null);
    });
    return { rows, note: rows.length ? null : catalog.unavailable_reason ? evidenceText(catalog.unavailable_reason) : '没有已配置的音乐绑定' };
  }

  /** RunningHub receipts (and the direct receipts of local inline runs) with their runs; only the receipt's cloud workflow (or local binding) and site region are read, never its body. */
  private providerRows(): ProviderRow[] {
    return this.runtime.getStore().db.prepare(`SELECT p.node_run_id, p.provider, p.external_task_id, p.state, p.updated_at,
        CASE WHEN json_valid(p.receipt_json) THEN COALESCE(json_extract(p.receipt_json, '$.runninghub_workflow_id'),
          CASE WHEN json_extract(p.receipt_json, '$.context.inline.target') = 'local' THEN 'local:inline:' || json_extract(p.receipt_json, '$.context.inline.inline_graph_ref.kind') || ':' || json_extract(p.receipt_json, '$.context.inline.inline_graph_ref.binding_id') END) END AS receipt_cloud,
        CASE WHEN json_valid(p.receipt_json) THEN COALESCE(json_extract(p.receipt_json, '$.runninghub_site.region'), CASE WHEN json_extract(p.receipt_json, '$.context.inline.target') = 'local' THEN 'local' END) END AS receipt_region,
        r.project_id, r.node_id, r.graph_revision, r.status AS run_status, r.outputs_json, r.error_json, r.finished_at
      FROM graph_provider_tasks p JOIN graph_node_runs r ON r.node_run_id = p.node_run_id
      WHERE p.provider = 'runninghub' OR p.provider LIKE 'runninghub.%' OR (p.provider = 'comfyui.direct' AND json_valid(p.receipt_json) AND json_extract(p.receipt_json, '$.context.inline.target') = 'local') ORDER BY p.updated_at, p.node_run_id`).all() as unknown as ProviderRow[];
  }

  private attribute(rows: Row[], tasks: ProviderRow[]): Map<string, ObservedInference> {
    const tracked = rows.filter((row): row is Row & { identity: Identity } => row.identity !== null), clouds = new Set(tracked.map(row => row.identity.cloud));
    const revisions = new Map<string, unknown>(), frozenOf = (task: ProviderRow): Frozen => {
      const key = `${task.project_id}\u0000${task.graph_revision}`;
      if (!revisions.has(key)) {
        const revision = this.runtime.getStore().getGraphRevision(task.project_id, Number(task.graph_revision));
        revisions.set(key, revision ? JSON.parse(revision.graph_json) : null);
      }
      const graph = revisions.get(key) as { nodes?: Array<{ id: string; params?: Record<string, unknown> }> } | null;
      const params = graph?.nodes?.find(node => node.id === task.node_id)?.params;
      if (!params) return null;
      const ref = params.inline_target === 'local' ? params.inline_graph_ref as { kind?: unknown; binding_id?: unknown } | undefined : undefined;
      if (ref) return { cloud: typeof ref.kind === 'string' && typeof ref.binding_id === 'string' ? localCloud(ref.kind, ref.binding_id) : null, region: 'local', prompt_sha256: params.expected_provider_prompt_sha256, identity: Object.fromEntries(Object.values(IDENTITY_KEYS).map(k => [k, params[k]])) };
      return { cloud: typeof params.runninghub_workflow_id === 'string' ? params.runninghub_workflow_id : null, region: params.runninghub_region,
        prompt_sha256: params.expected_provider_prompt_sha256, identity: Object.fromEntries(Object.values(IDENTITY_KEYS).map(k => [k, params[k]])) };
    };
    // Only tasks whose cloud workflow (receipt first, else the frozen node) is one of the bindings' can be evidence of any of them.
    const candidates = tasks.flatMap(task => {
      if (task.receipt_cloud !== null && !clouds.has(String(task.receipt_cloud))) return [];
      const frozen = frozenOf(task), cloud = task.receipt_cloud !== null ? String(task.receipt_cloud) : frozen?.cloud ?? null;
      return cloud !== null && clouds.has(cloud) ? [{ task, frozen, cloud }] : [];
    });
    const result = new Map<string, ObservedInference>();
    for (const row of tracked) {
      const id = row.identity, same = candidates.filter(c => c.cloud === id.cloud);
      const exact = same.filter(({ task, frozen }) => frozen !== null && frozen.identity[id.key] === id.binding_id && frozen.region === id.region
        && (frozen.cloud === null || frozen.cloud === id.cloud) && (task.receipt_region === null || task.receipt_region === id.region)
        // A binding with a pinned prompt digest is matched only by a node that froze the same digest; a node without one is unattributed.
        && (id.prompt_sha256 === null || frozen.prompt_sha256 === id.prompt_sha256));
      const other = same.filter(c => !exact.includes(c)).map(c => c.task), mine = exact.map(c => c.task);
      result.set(row.evidence_id, { state: 'tracked',
        reason: '按冻结节点上的绑定身份、区域、云端工作流（以及固定的提示图摘要）与 RunningHub 回执精确关联；只同图的任务单列，不计入本绑定',
        exact: { ...tally(mine), latest_success: this.task(last(mine, 'succeeded')), latest_failure: this.task(last(mine, 'failed')) },
        same_cloud_workflow_unattributed: { ...tally(other), latest_success_task_id: last(other, 'succeeded')?.external_task_id ?? null, latest_failure_task_id: last(other, 'failed')?.external_task_id ?? null } });
    }
    return result;
  }

  private task(row: ProviderRow | undefined): ObservedProviderTask | null {
    if (!row) return null;
    let outputs: Record<string, unknown> = {};
    try { outputs = JSON.parse(row.outputs_json) as Record<string, unknown>; } catch { /* no named outputs */ }
    let error: string | null = null;
    try { const parsed = row.error_json ? JSON.parse(row.error_json) as { code?: unknown } : null; error = typeof parsed?.code === 'string' && ERROR_CODE.test(parsed.code) ? parsed.code : null; } catch { /* code unknown */ }
    const sha = this.runtime.getStore().db.prepare('SELECT sha256 FROM materials_v2 WHERE material_id = ?');
    return { external_task_id: row.external_task_id, node_run_id: row.node_run_id, project_id: row.project_id, node_id: row.node_id, graph_revision: Number(row.graph_revision),
      provider_state: row.state, run_status: row.run_status, at: row.updated_at, run_finished_at: row.finished_at,
      outputs: Object.entries(outputs).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        .map(([port, material_id]) => ({ port, material_id, sha256: (sha.get(material_id) as { sha256?: string } | undefined)?.sha256 ?? null })),
      error_code: row.state === 'succeeded' ? null : error };
  }

  /** Whether the recorded qualification task is one of this database's receipts, read separately from the observed tasks. */
  private located(qualification: RecordedQualification, tasks: ProviderRow[]): RecordedQualification {
    if (qualification.external_task_id === null) return qualification;
    const hit = tasks.find(task => task.external_task_id === qualification.external_task_id)
      ?? this.runtime.getStore().db.prepare('SELECT state FROM graph_provider_tasks WHERE external_task_id = ? LIMIT 1').get(qualification.external_task_id) as { state: ProviderRow['state'] } | undefined;
    return { ...qualification, in_this_database: Boolean(hit), provider_state: hit?.state ?? null };
  }
}

function status(source: ExecutionBindingSource, count: number, note: string | null): ExecutionBindingEvidenceSourceStatus {
  return { source, state: 'ok', binding_count: count, error: null, note };
}
function base(source: ExecutionBindingSource, bindingId: string, route: ExecutionBindingRoute, title: string | null) {
  return { evidence_id: `${source}:${bindingId}`, source, binding_id: bindingId, route, title, region: null, cloud_workflow_id: null, definition_sha256: null };
}
/** The association comes only from the configuration's explicit `logical_workflow_id`, resolved against this row's route. */
function workspaceRow(source: ExecutionBindingSource, bindingId: string, route: WorkspaceBindingRoute, title: string | null, region: Region,
  binding: { cloud_workflow_id?: string | undefined; definition_sha256: string | null; logical_workflow_id?: string } | undefined, listing: Row['listing'], node: Row['node_check'],
  qualification: RecordedQualification, identity: Identity | null): Row {
  return { ...base(source, bindingId, route, title), backend_id: region === 'local' ? 'comfyui' as const : 'runninghub' as const, region, cloud_workflow_id: binding?.cloud_workflow_id ?? null,
    definition_sha256: binding?.definition_sha256 ?? null, association: resolveWorkspaceBindingAssociation(route, binding?.logical_workflow_id ?? null),
    static_catalog: null, listing, node_check: node, qualification, identity };
}
function identity(key: string, binding: ImageExecutionBinding | VideoExecutionBinding): Identity {
  const cloud = binding.region === 'local' ? localCloud(key === IDENTITY_KEYS.image ? 'image' : 'video', binding.binding_id) : binding.cloud_workflow_id!;
  return { key, binding_id: binding.binding_id, region: binding.region, cloud, prompt_sha256: binding.qualification.provider_prompt_sha256 };
}
function recorded(taskId: string | null, observedAt: string | null): RecordedQualification {
  return { state: taskId ? 'recorded' : 'empty', external_task_id: taskId, observed_at: observedAt, in_this_database: null, provider_state: null };
}
function byId<T extends { binding_id: string }>(bindings: readonly T[]) { return new Map(bindings.map(b => [b.binding_id, b])); }
function tally(tasks: ProviderRow[]) {
  const succeeded = tasks.filter(t => t.state === 'succeeded').length, failed = tasks.filter(t => t.state === 'failed').length;
  return { succeeded, failed, other: tasks.length - succeeded - failed };
}
function last(tasks: ProviderRow[], state: 'succeeded' | 'failed') { return tasks.filter(t => t.state === state).at(-1); }
