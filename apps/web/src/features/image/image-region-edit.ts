import { GraphJob, type InlineCapabilityCatalog } from '@acp/contract';
import { type WorkbenchTaskSummary } from '@acp/contract/tasks';
import { PrepareImageRegionEditInput, PreparedImageCandidate, type ImageRegionEditBindingCatalog, type ImageWorkspaceView } from '@acp/contract/image';
import type { ReferenceList } from './image-reference.ts';
import { sourceProblem } from './image-compare.ts';

export type RegionBinding = ImageRegionEditBindingCatalog['bindings'][number];
/**
 * One choice of the region select: a site's saved-workflow case (a catalog row as it is) or, only while it is ready, this machine's inline entry (`region: 'local'`,
 * docs/portable-workflows-inline-capabilities.md section 1). The case catalog stays the sites'; the local choices come from the capability list.
 */
export type RegionChoice = Pick<RegionBinding, 'binding_id' | 'title' | 'replacement_count' | 'ready' | 'reason' | 'missing_nodes'> & { region: PrepareImageRegionEditInput['region'] };
export const regionSiteLabel = (region: RegionChoice['region']): string => region === 'local' ? '本机' : region === 'cn' ? '国内站' : '国际站';
/** The sites' cases, then this machine's ready entries (a local entry that is not ready is never offered, and nothing chooses it automatically either). */
export function regionChoices(catalog: ImageRegionEditBindingCatalog | null, local: InlineCapabilityCatalog | null): RegionChoice[] {
  const entries = (local?.capabilities ?? []).flatMap((entry): RegionChoice[] => {
    const count = Number(/(\d)ref$/.exec(entry.binding_id)?.[1]);
    return entry.kind === 'region_edit' && entry.site === 'local' && entry.ready && (count === 1 || count === 2)
      ? [{ binding_id: `qwen21-native-high-local-${count}ref`, title: entry.title, replacement_count: count, ready: true, reason: entry.reason, missing_nodes: [], region: 'local' }] : [];
  }).sort((a, b) => a.replacement_count - b.replacement_count);
  return [...(catalog?.bindings ?? []), ...entries];
}
type PreparedRegion = ReturnType<typeof PreparedImageCandidate.parse>;
export type RegionFields = { source: string | null; mask: string | null; replacements: [string | null, string | null]; prompt: string; seed: string; crop: string };
export type RegionDraft = { binding_id: string; request: PrepareImageRegionEditInput; prepared: PreparedRegion | null; submit_attempted: boolean; job_id: string | null };
export function regionRequestRefused(error: unknown): boolean {
  const status = (error as { httpStatus?: number } | null)?.httpStatus;
  return typeof status === 'number' && status >= 400 && status < 500;
}

export function regionEditRequest(view: ImageWorkspaceView, references: ReferenceList | null, binding: RegionChoice | undefined, fields: RegionFields, key: string): PrepareImageRegionEditInput {
  if (!binding?.ready) throw new Error(binding?.reason || '请明确选择当前已通过资格核验的区域编辑方案。');
  const identity = (id: string | null, label: string, png: boolean) => {
    if (!id) throw new Error(`请选择${label}。`);
    const problem = sourceProblem(view, view.project_id, id, references);
    if (problem) throw new Error(`${label}：${problem}`);
    const candidate = view.candidates.find(item => item.material_id === id), registered = references?.project_id === view.project_id ? references.images.find(item => item.material_id === id) : undefined;
    if (png && registered && registered.mime_type !== 'image/png') throw new Error(`${label}必须为 PNG，不会自动转换。`);
    const sha256 = candidate?.sha256 ?? registered?.sha256;
    if (!sha256) throw new Error(`${label}缺少已登记的内容 SHA，请刷新素材。`);
    return { material_id: id, sha256 };
  };
  if (!fields.seed.trim() || !fields.crop.trim()) throw new Error('请明确填写固定种子与裁剪尺寸。');
  return PrepareImageRegionEditInput.parse({ source: identity(fields.source, '底图', true), mask: identity(fields.mask, '蒙版', true),
    replacement_refs: fields.replacements.slice(0, binding.replacement_count).map((id, index) => identity(id, `替换参考 ${index + 1}`, false)),
    region: binding.region, prompt: fields.prompt, seed: Number(fields.seed), crop_size: Number(fields.crop), idempotency_key: key });
}

export function regionPrepared(value: unknown, projectId: string, draft: Pick<RegionDraft, 'binding_id' | 'request'>): PreparedRegion {
  const result = PreparedImageCandidate.parse(value);
  if (result.project_id !== projectId || result.binding_id !== draft.binding_id || result.region !== draft.request.region)
    throw new Error('返回的准备结果与作品、方案或区域不符；保留原请求，只能核对或重放原准备。');
  return result;
}

export function restoreRegionDraft(saved: string | null, projectId: string): RegionDraft | null {
  if (!saved) return null;
  const value = JSON.parse(saved);
  if (!value || typeof value.binding_id !== 'string' || !value.binding_id || typeof value.submit_attempted !== 'boolean')
    throw new Error('已保存的区域编辑请求不完整，请在任务或高级画布核对原候选；不会另建请求。');
  const request = PrepareImageRegionEditInput.parse(value.request), draft = { binding_id: value.binding_id, request };
  const prepared = value.prepared === null ? null : regionPrepared(value.prepared, projectId, draft);
  const job_id = value.job_id === null ? null : GraphJob.shape.job_id.parse(value.job_id);
  if (value.submit_attempted && !prepared) throw new Error('原提交缺少候选身份，请先核对任务。');
  if (job_id && !value.submit_attempted) throw new Error('已保存的提交状态与任务身份不符，请先核对任务。');
  return { ...draft, prepared, submit_attempted: value.submit_attempted, job_id };
}

/** Only the shared task's explicit outcome can release a submitted draft; a missing/unknown result stays held. */
export function regionDraftCanChange(draft: RegionDraft, task: WorkbenchTaskSummary | null): boolean {
  if (!draft.prepared) return false;
  if (!draft.submit_attempted) return true;
  return Boolean(task && task.source_kind === 'graph_job' && task.source_id === draft.job_id && task.related.node_id === draft.prepared.node_id && task.project_id === draft.prepared.project_id
    && !task.external_outcome_unknown && ['succeeded', 'failed', 'canceled'].includes(task.observation));
}
