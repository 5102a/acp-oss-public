import { z } from 'zod';
import { EXECUTION_BINDINGS, WORKFLOW_IMPLEMENTATIONS, WorkspaceBindingRoute, resolveWorkspaceBindingAssociation } from './capability-routing.ts';

const id = z.string().min(1).max(200), hash = z.string().regex(/^[a-f0-9]{64}$/), count = z.number().int().nonnegative();

/** Where a binding row comes from. A contract binding id may equal a workspace id, so rows are identified by `${source}:${binding_id}`. */
export const ExecutionBindingSource = z.enum(['contract_static', 'workbench_image', 'workbench_video', 'workbench_music']);
export type ExecutionBindingSource = z.infer<typeof ExecutionBindingSource>;
export const ExecutionBindingRoute = z.enum(['static', ...WorkspaceBindingRoute.options]);
export type ExecutionBindingRoute = z.infer<typeof ExecutionBindingRoute>;
const ProviderState = z.enum(['submitting', 'submitted', 'succeeded', 'failed', 'canceled', 'unknown']);

/**
 * One source read. `error` is that source's own read failure (configuration, cloud read or wiring); its rows are then absent rather than
 * listed as empty or not ready. `note` explains an ok source with nothing configured.
 */
export const ExecutionBindingEvidenceSourceStatus = z.object({
  source: ExecutionBindingSource, state: z.enum(['ok', 'error', 'not_wired']), binding_count: count,
  error: z.object({ code: z.string().min(1), message: z.string() }).strict().nullable(), note: z.string().nullable(),
}).strict();
export type ExecutionBindingEvidenceSourceStatus = z.infer<typeof ExecutionBindingEvidenceSourceStatus>;

/** A real provider task attributed to the binding. Output ids and SHA are the named run outputs; this is history, not current health. */
export const ObservedProviderTask = z.object({
  external_task_id: id.nullable(), node_run_id: id, project_id: id, node_id: id, graph_revision: z.number().int().nonnegative(),
  provider_state: ProviderState, run_status: z.string().min(1), at: z.string(), run_finished_at: z.string().nullable(),
  outputs: z.array(z.object({ port: id, material_id: id, sha256: hash.nullable() }).strict()), error_code: z.string().nullable(),
}).strict();
export type ObservedProviderTask = z.infer<typeof ObservedProviderTask>;
const counts = { succeeded: count, failed: count, other: count };

/**
 * `exact`: tasks whose frozen node names this binding (identity param), its region and cloud workflow, and whose provider is the binding's backend.
 * `same_cloud_workflow_unattributed`: tasks of the same cloud workflow that cannot be proven to be this binding (another binding, the library
 * canvas, a different region or prompt digest); never counted as this binding's evidence. Static contract bindings are not recorded on nodes.
 */
export const ObservedInference = z.object({
  state: z.enum(['tracked', 'not_tracked']), reason: z.string(),
  exact: z.object({ ...counts, latest_success: ObservedProviderTask.nullable(), latest_failure: ObservedProviderTask.nullable() }).strict().nullable(),
  same_cloud_workflow_unattributed: z.object({ ...counts, latest_success_task_id: id.nullable(), latest_failure_task_id: id.nullable() }).strict().nullable(),
}).strict().superRefine((value, ctx) => {
  if ((value.state === 'tracked') !== (value.exact !== null) || (value.state === 'tracked') !== (value.same_cloud_workflow_unattributed !== null))
    ctx.addIssue({ code: 'custom', message: '只有已跟踪的绑定才有精确与同图未归属两组观测' });
});
export type ObservedInference = z.infer<typeof ObservedInference>;

/** The recorded qualification in the binding configuration, read as is; empty does not mean no real run (see `observed`). */
export const RecordedQualification = z.object({
  state: z.enum(['recorded', 'empty', 'not_in_config', 'not_applicable']), external_task_id: id.nullable(), observed_at: z.string().nullable(),
  /** Whether that task exists in this database's provider receipts, and its state there; null when there is no recorded task. */
  in_this_database: z.boolean().nullable(), provider_state: ProviderState.nullable(),
}).strict().superRefine((value, ctx) => {
  if ((value.state === 'recorded') !== (value.external_task_id !== null) || (value.external_task_id === null && value.in_this_database !== null)
    || (value.in_this_database !== true && value.provider_state !== null)) ctx.addIssue({ code: 'custom', message: '资格任务、数据库匹配与提供方状态不一致' });
});
export type RecordedQualification = z.infer<typeof RecordedQualification>;

export const ExecutionBindingEvidence = z.object({
  evidence_id: id, source: ExecutionBindingSource, binding_id: id, route: ExecutionBindingRoute, title: z.string().nullable(),
  backend_id: z.enum(['comfyui', 'runninghub', 'system']), region: z.enum(['cn', 'international', 'local']).nullable(),
  cloud_workflow_id: z.string().nullable(), definition_sha256: hash.nullable(),
  /**
   * Static rows keep the contract's logical workflow. A workspace row is `explicit` only when its configuration names a known, route-compatible
   * logical workflow (`declared_workflow_id`, written as is); `rejected` keeps what was written and why; `unmapped` when nothing was written.
   * `capability_ids` and `operation_ids` are derived for discovery and provenance: they do not select a backend or prove it available.
   */
  association: z.object({ state: z.enum(['static', 'explicit', 'unmapped', 'rejected']), workflow_id: id.nullable(), capability_ids: z.array(id),
    declared_workflow_id: id.nullable().default(null), operation_ids: z.array(id).default([]), reason: z.string().nullable().default(null) }).strict(),
  static_catalog: z.object({ configured: z.boolean(), status: z.enum(['ready', 'requires_configuration', 'unavailable']), reason: z.string() }).strict().nullable(),
  /** The workspace catalog's current answer (image/video `ready`, music `preparation_ready`), unchanged. */
  listing: z.object({ ready: z.boolean(), reason: z.string() }).strict().nullable(),
  node_check: z.object({ state: z.enum(['verified', 'not_verified', 'not_checked', 'not_applicable']), detail: z.string() }).strict(),
  qualification: RecordedQualification,
  observed: ObservedInference,
}).strict().superRefine((value, ctx) => {
  if (value.evidence_id !== `${value.source}:${value.binding_id}`) ctx.addIssue({ code: 'custom', message: 'evidence_id 必须是 source:binding_id' });
  const isStatic = value.source === 'contract_static', association = value.association;
  if (association.state === 'unmapped' && (association.workflow_id !== null || association.capability_ids.length))
    ctx.addIssue({ code: 'custom', message: '未关联的工作区绑定不能声明逻辑工作流或能力关联' });
  if (isStatic !== (value.route === 'static') || isStatic !== (value.static_catalog !== null) || isStatic === (value.listing !== null)
    || isStatic !== (association.state === 'static'))
    ctx.addIssue({ code: 'custom', message: '静态目录行与工作区行的字段不能混用' });
  // The association is never asserted by the row: a workspace row must be exactly what its route and written id resolve to, a static row its catalog entry.
  const route = WorkspaceBindingRoute.safeParse(value.route);
  if (route.success && !sameFields(association, resolveWorkspaceBindingAssociation(route.data, association.declared_workflow_id)))
    ctx.addIssue({ code: 'custom', message: '工作区绑定的目录关联与其路线和配置的逻辑ID解析结果不一致' });
  if (isStatic) {
    const binding = EXECUTION_BINDINGS.find(b => b.binding_id === value.binding_id), workflow = binding?.workflow_id ?? null;
    const expected = { state: 'static', workflow_id: workflow, capability_ids: WORKFLOW_IMPLEMENTATIONS.find(i => i.workflow_id === workflow)?.capability_ids ?? [],
      declared_workflow_id: null, operation_ids: [], reason: null };
    if (!binding || !sameFields(association, expected)) ctx.addIssue({ code: 'custom', message: '静态绑定的目录关联必须与静态目录一致' });
  }
});
function sameFields(a: Record<string, unknown>, b: Record<string, unknown>) {
  const keys = Object.keys(a).sort();
  return JSON.stringify(keys) === JSON.stringify(Object.keys(b).sort()) && JSON.stringify(a, keys) === JSON.stringify(b, keys);
}
export type ExecutionBindingEvidence = z.infer<typeof ExecutionBindingEvidence>;

export const EXECUTION_BINDING_EVIDENCE_NOTICE = '只读投影：静态目录、当前列表可准备、节点核对、收录资格与实际推理分开记；实际推理是本库历史记录，不代表当前进程健康或本次一定可执行。';

export const ExecutionBindingEvidenceList = z.object({
  schema: z.literal('acp-execution-binding-evidence-v1'), read_at: z.string().datetime(), notice: z.string(),
  sources: z.array(ExecutionBindingEvidenceSourceStatus), bindings: z.array(ExecutionBindingEvidence),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.bindings.map(b => b.evidence_id)).size !== value.bindings.length) ctx.addIssue({ code: 'custom', message: '证据行身份重复' });
  if (new Set(value.sources.map(s => s.source)).size !== value.sources.length) ctx.addIssue({ code: 'custom', message: '来源重复' });
  for (const source of value.sources) {
    const rows = value.bindings.filter(b => b.source === source.source).length;
    if (rows !== source.binding_count || (source.state !== 'ok' && rows !== 0) || (source.state === 'ok') !== (source.error === null))
      ctx.addIssue({ code: 'custom', message: `来源 ${source.source} 的状态与行数不一致` });
  }
  if (value.bindings.some(b => !value.sources.some(s => s.source === b.source))) ctx.addIssue({ code: 'custom', message: '证据行的来源没有状态' });
});
export type ExecutionBindingEvidenceList = z.infer<typeof ExecutionBindingEvidenceList>;
