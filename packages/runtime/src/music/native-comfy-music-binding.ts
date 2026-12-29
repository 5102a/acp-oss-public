/**
 * Workbench preparation for the already proven native Comfy YuE2 route (native-comfy-yue2-source-proof.ts): three artifacts (audio, ABC,
 * load observation), no recoverable plan package, not native17, licensing not assessed. A binding only names which pinned library revision
 * to use; the cloud workflow id and the doc/API/function digests are the source-proof pins and cannot be widened by configuration or request.
 * Preparation reads the cloud graph and node catalog only; it never uploads or submits.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { CatalogLogicalWorkflowId, PlatformError, portsForNodeConfig, type GraphNode, type WorkflowIOPort } from '@acp/contract';
import type { RunningHubWorkflowPrompt } from '@acp/adapter-runninghub';
import type { RuntimeService } from '../store.ts';
import type { Store } from '../db.ts';
import type { PortMaterial } from '../execution/node-execution.ts';
import { cloudWorkflowField } from '../execution/workflow-inputs.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { libraryDocSha256 } from '../workflows/workflow-service.ts';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../execution/runninghub-sites.ts';
import { assertZeroPaidAllowed } from '../execution/zero-paid-guard.ts';
import { libraryPins, NATIVE_COMFY_FUNC_SHA256, NATIVE_COMFY_PROMPT_SHA256 } from './native-comfy-yue2-source-proof.ts';
import { simpleMusicCandidateRequest } from './simple-candidate-input.ts';
import { runtimeConfigDir } from '../system/runtime-config-dir.ts';
import { OFFICIAL_YUE2_BINDING_ID, OFFICIAL_YUE2_PIN, OFFICIAL_YUE2_PROMPT_SHA256 } from './official-yue2.ts';

export type NativeComfyRegion = 'cn' | 'international';
/** `logical_workflow_id` is catalog metadata for the read model; preparation, the node and the source proof never read it. */
export interface NativeComfyMusicBinding { binding_id: string; region: NativeComfyRegion; library_workflow_id: string; library_revision: number; logical_workflow_id?: string }
export interface NativeComfyMusicPins { prompt_sha256: string; func_sha256: string | null; libraries: Readonly<Partial<Record<NativeComfyRegion, { readonly cloud: string; readonly doc: string }>>> }
/** The only pins the Runtime uses; services accept others solely so CPU tests can build a synthetic template. Read at call time: the source proof
 * imports the cloud runner, which imports this module, so a module-level copy could be taken before the proof's constants exist. */
export function nativeComfyMusicPins(): NativeComfyMusicPins { return { prompt_sha256: NATIVE_COMFY_PROMPT_SHA256, func_sha256: NATIVE_COMFY_FUNC_SHA256, libraries: libraryPins }; }
export function nativeComfyBindingPins(bindingId: string, fallback: NativeComfyMusicPins): NativeComfyMusicPins {
  return bindingId === OFFICIAL_YUE2_BINDING_ID ? { prompt_sha256: OFFICIAL_YUE2_PROMPT_SHA256, func_sha256: null, libraries: { cn: OFFICIAL_YUE2_PIN } } : fallback;
}
export const NATIVE_COMFY_MUSIC_CONFIG = 'workbench-native-yue2.json';
export const NATIVE_COMFY_MUSIC_REASON = '原生Comfy YuE2三产物路线（音频、ABC、加载观察）：没有可恢复计划包，不是native17，许可未评估；准备时核对云端图、节点与固定模板';

type Library = { workflow_id: string; revision: number; doc: Record<string, unknown>; io_schema: { inputs: WorkflowIOPort[]; outputs: WorkflowIOPort[] } };
type Role = 'style' | 'lyrics' | 'seed' | 'prefix' | 'fixed';
export type NativeComfyTemplatePort = { port: string; node_id: string; field: string; role: Role; template: string | number };

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
function refuse(message: string): never { throw new PlatformError('GRAPH_CONFLICT', message, '保持原生固定模板与绑定；只改风格、歌词和种子，未建立节点或提交任务。', 409); }
function invalid(message: string): never { throw new PlatformError('GRAPH_CONFLICT', `原生YuE2工作台配置无效：${message}`, '修正 config/workbench-native-yue2.json；云端ID与固定摘要来自源码，不在配置里。', 409); }

// The only fields a preparation may change, exactly the source proof's variable set; everything else keeps the template value.
const VARIABLE: Readonly<Record<string, Exclude<Role, 'fixed'>>> = { '4:style': 'style', '4:lyrics': 'lyrics', '4:seed': 'seed', '5:style': 'style', '5:lyrics': 'lyrics', '5:seed': 'seed',
  '8:seed': 'seed', '10:filename_prefix': 'prefix', '11:filename_prefix': 'prefix', '13:filename_prefix': 'prefix' };
// The source proof's three outputs and the save node of each.
const OUTPUTS: Readonly<Record<string, string>> = { audio: '10', abc: '11', load_observation: '13' };
const KEYS = ['binding_id', 'region', 'library_workflow_id', 'library_revision'], OPTIONAL_KEYS = ['logical_workflow_id'];

/** `workbench-native-yue2.json` in the Runtime config folder (runtimeConfigDir), strictly parsed; absent means no native binding. Ids may not repeat. */
export function loadNativeComfyMusicBindings(runtime: RuntimeService): NativeComfyMusicBinding[] {
  const file = runtime.getStore().db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (typeof file !== 'string' || !file) return [];
  const path = join(runtimeConfigDir(file), NATIVE_COMFY_MUSIC_CONFIG);
  if (!existsSync(path)) return [];
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { return invalid('不是有效的JSON'); }
  if (!isRecord(raw) || Object.keys(raw).some(key => key !== 'schema' && key !== 'bindings') || (raw.schema !== undefined && raw.schema !== 'acp-workbench-native-yue2-v1')
    || !Array.isArray(raw.bindings) || raw.bindings.length === 0 || raw.bindings.length > 20) invalid('顶层只允许 schema（acp-workbench-native-yue2-v1）和1–20个 bindings');
  const bindings = (raw.bindings as unknown[]).map((item, index): NativeComfyMusicBinding => {
    if (!isRecord(item) || !KEYS.every(key => Object.hasOwn(item, key)) || Object.keys(item).some(key => !KEYS.includes(key) && !OPTIONAL_KEYS.includes(key)))
      invalid(`bindings[${index}] 只能且必须含 ${KEYS.join('、')}（可选 ${OPTIONAL_KEYS.join('、')}）`);
    const { binding_id: id, region, library_workflow_id: workflow, library_revision: revision } = item;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(id)) invalid(`bindings[${index}].binding_id 不合法`);
    if (region !== 'cn' && region !== 'international') invalid(`bindings[${index}].region 只能是 cn 或 international`);
    if (typeof workflow !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(workflow)) invalid(`bindings[${index}].library_workflow_id 不合法`);
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) invalid(`bindings[${index}].library_revision 必须是正整数`);
    const logical = Object.hasOwn(item, 'logical_workflow_id') ? CatalogLogicalWorkflowId.safeParse(item.logical_workflow_id) : null;
    if (logical && !logical.success) invalid(`bindings[${index}].logical_workflow_id 不合法`);
    return { binding_id: id, region, library_workflow_id: workflow, library_revision: revision, ...(logical?.success ? { logical_workflow_id: logical.data } : {}) };
  });
  if (new Set(bindings.map(b => b.binding_id)).size !== bindings.length) invalid('binding_id 重复');
  return bindings;
}

/** The fixed 34-port template, checked against the pinned cloud graph: every port a required scalar widget whose field both the generic runner and
 * the source proof locate identically, whose library default equals the cloud template, and only the source proof's variable fields are free. */
export function nativeComfyTemplate(library: Library, prompt: RunningHubWorkflowPrompt): NativeComfyTemplatePort[] {
  if (library.doc.execution_mode === 'adoption_only') refuse('原生工作流修订只用于采纳，不能准备新生成');
  const inputs = library.io_schema.inputs, nodes = (library.doc.nodes ?? []) as Array<{ id: unknown; inputs?: Array<{ widget?: { name?: unknown } }> }>;
  const official = sha(JSON.stringify(prompt)) === OFFICIAL_YUE2_PROMPT_SHA256;
  const outputNodes = official ? { audio: '10', abc: '11' } : OUTPUTS;
  const inputCount = official ? 32 : 34;
  if (inputs.length !== inputCount) refuse(`原生固定模板必须是${inputCount}个具名输入（当前 ${inputs.length} 个）`);
  const seen = new Set<string>();
  const ports = inputs.map((port): NativeComfyTemplatePort => {
    if (port.bind.kind !== 'widget' || !port.required || port.advanced || (port.type !== 'scalar.text' && port.type !== 'scalar.number')) refuse(`输入 ${port.port} 不是必填的标量widget`);
    const bind = port.bind, field = cloudWorkflowField(library, port, prompt), nodeId = String(bind.node_id);
    const ui = nodes.find(node => String(node.id) === nodeId)?.inputs?.filter(entry => entry.widget)[bind.widget_index]?.widget?.name;
    if (ui !== field) refuse(`输入 ${port.port} 的字段定位在执行器与来源证明之间不一致`);
    const key = `${nodeId}:${field}`, template = prompt[nodeId]!.inputs[field];
    if (seen.has(key)) refuse(`字段 ${key} 被多个输入重复绑定`);
    seen.add(key);
    if (typeof template !== (port.type === 'scalar.number' ? 'number' : 'string') || port.default !== template) refuse(`输入 ${port.port} 的库默认值与固定云端模板不一致`);
    return { port: port.port, node_id: nodeId, field, role: VARIABLE[key] ?? 'fixed', template: template as string | number };
  });
  const missing = Object.keys(VARIABLE).filter(key => (!official || !key.startsWith('13:')) && !seen.has(key));
  if (missing.length) refuse(`固定模板缺少可替换字段：${missing.join('、')}`);
  const outputs = library.io_schema.outputs;
  if (outputs.length !== Object.keys(outputNodes).length || Object.entries(outputNodes).some(([role, node]) => !outputs.some(port => port.port === role && port.bind.kind === 'artifact'
    && port.type === (role === 'audio' ? 'material.audio' : role === 'abc' ? 'scalar.text' : 'material.report')
    && String(port.bind.node_id) === node && port.bind.file_index === 0 && port.required && !port.advanced))) refuse(official ? '原生模板必须恰好输出音频和ABC两个产物' : '原生模板必须恰好输出音频、ABC和加载观察三个产物');
  return ports;
}

/** All 34 values, written explicitly: the request's style/lyrics/seed, one safe unique file prefix per output, the template value everywhere else. */
export function nativeComfyOverrides(ports: NativeComfyTemplatePort[], values: { style: string; lyrics: string; seed: number; prefix: string }): Record<string, string | number> {
  const role = Object.fromEntries(Object.entries(OUTPUTS).map(([name, node]) => [node, name]));
  const overrides = Object.fromEntries(ports.map(port => [port.port, port.role === 'fixed' ? port.template : port.role === 'prefix' ? `${values.prefix}_${role[port.node_id]}` : values[port.role]]));
  const prefixes = ports.filter(port => port.role === 'prefix').map(port => overrides[port.port]);
  if (!Number.isSafeInteger(values.seed) || values.seed < 0 || prefixes.some(p => typeof p !== 'string' || !/^[A-Za-z0-9_-]{1,180}$/.test(p)) || new Set(prefixes).size !== prefixes.length)
    refuse('原生路线的种子或输出文件前缀不合法');
  return overrides;
}

/** The values a node actually carries, held to the template: exactly the 34 ports, every fixed value equal to the template, one style, one lyrics
 * and one seed shared by their fields, three distinct safe file prefixes. */
export function assertNativeComfyOverrides(ports: NativeComfyTemplatePort[], raw: unknown): { overrides: Record<string, string | number>; style: string; lyrics: string; seed: number } {
  if (!isRecord(raw) || Object.keys(raw).length !== ports.length || ports.some(port => !Object.hasOwn(raw, port.port))) refuse('原生节点必须恰好写入固定模板的34个输入');
  const overrides = raw as Record<string, string | number>, value = (role: Role) => [...new Set(ports.filter(port => port.role === role).map(port => overrides[port.port]))];
  const changed = ports.find(port => port.role === 'fixed' && overrides[port.port] !== port.template);
  if (changed) refuse(`原生节点改动了固定质量参数 ${changed.port}`);
  const [style, ...otherStyles] = value('style'), [lyrics, ...otherLyrics] = value('lyrics'), [seed, ...otherSeeds] = value('seed'), prefixes = value('prefix');
  if (otherStyles.length || otherLyrics.length || typeof style !== 'string' || !style.trim() || typeof lyrics !== 'string' || !lyrics.trim()) refuse('原生节点两处风格或歌词必须相同且非空');
  if (otherSeeds.length || typeof seed !== 'number' || !Number.isSafeInteger(seed) || seed < 0) refuse('原生节点三处种子必须是同一个非负整数');
  if (prefixes.length !== ports.filter(port => port.role === 'prefix').length || prefixes.some(p => typeof p !== 'string' || !/^[A-Za-z0-9_-]{1,180}$/.test(p))) refuse(`原生节点的${ports.filter(port => port.role === 'prefix').length === 2 ? '两' : '三'}个输出文件前缀必须安全且互不相同`);
  return { overrides, style, lyrics, seed };
}

/** The fixed native route, recognized by any of its fingerprints, so removing workbench markers cannot take the same route around the checks. */
export function isNativeComfyRoute(pins: NativeComfyMusicPins, node: GraphNode, workflowDoc: Record<string, unknown>, cloudId: string, prompt: RunningHubWorkflowPrompt): boolean {
  const libraries = Object.values(pins.libraries), doc = libraryDocSha256(workflowDoc);
  return (Boolean(OFFICIAL_YUE2_PIN.cloud) && cloudId === OFFICIAL_YUE2_PIN.cloud) || sha(JSON.stringify(prompt)) === OFFICIAL_YUE2_PROMPT_SHA256 || node.params.native_comfy_yue2_binding_id !== undefined || node.params.expected_provider_prompt_sha256 === pins.prompt_sha256
    || libraries.some(library => library.cloud === cloudId || library.doc === doc) || sha(JSON.stringify(prompt)) === pins.prompt_sha256;
}

/**
 * Before any upload or provider task: the node's effective native parameters as the source proof will check them after generation. Region, cloud
 * workflow, library digest and IO, the pinned graph and function, plus, the 34 values; the dossier input (identity, bytes, title, style, lyrics) and
 * the project's only Song, which must be the node's paid_target (and workbench_song_id when present).
 */
export function authorizeNativeComfySubmission(store: Store, pins: NativeComfyMusicPins, o: { project_id: string; node: GraphNode; workflow: Library; cloud_id: string;
  prompt: RunningHubWorkflowPrompt; inputs: Record<string, PortMaterial> }) {
  const { node, workflow, prompt, inputs } = o, params = node.params, region = params.runninghub_region;
  if (region !== 'cn' && region !== 'international') return refuse('原生路线只能固定在cn或international区域');
  const pin = pins.libraries[region];
  if (!pin) refuse('该原生协议未配置此区域');
  if (o.cloud_id !== pin.cloud || params.runninghub_workflow_id !== pin.cloud) refuse('原生节点的云端工作流不是该区域的固定原生图');
  if (libraryDocSha256(workflow.doc) !== pin.doc || snapshotHash(params.io_schema) !== snapshotHash(workflow.io_schema)) refuse('原生节点的库修订或IO与固定摘要不一致');
  if (sha(JSON.stringify(prompt)) !== pins.prompt_sha256 || pins.func_sha256 !== null && sha(String(prompt['2']?.inputs?.FUNC ?? '')) !== pins.func_sha256) refuse('原生云端图与固定协议摘要不一致');
  if (params.runninghub_instance_type !== 'plus') refuse('原生路线只能使用plus实例');
  const ports = nativeComfyTemplate(workflow, prompt), actual = assertNativeComfyOverrides(ports, params.instance_overrides);
  const candidate = simpleMusicCandidateRequest(node, inputs, actual.style, actual.lyrics);
  const dossierId = params.creative_dossier_material_id, dossier = inputs.creative_dossier;
  const source = candidate ? inputs.music_candidate_input : dossier;
  if (Object.keys(inputs).length !== 1 || !source || (!candidate && (typeof dossierId !== 'string' || source.material_id !== dossierId))) refuse('原生节点只能有对应的创作档案或普通候选请求这一个输入');
  const material = store.db.prepare('SELECT sha256, project_id FROM materials_v2 WHERE material_id=?').get(source.material_id) as { sha256: string; project_id: string | null } | undefined;
  if (!material || (candidate ? material.project_id !== o.project_id : material.project_id !== null && material.project_id !== o.project_id) || createHash('sha256').update(source.bytes).digest('hex') !== material.sha256)
    refuse('创作档案的归属或实际字节与登记不一致');
  const songs = store.db.prepare('SELECT song_id, brief_json FROM songs WHERE project_id=? ORDER BY rowid').all(o.project_id) as Array<{ song_id: string; brief_json: string }>;
  const target = isRecord(params.paid_target) ? params.paid_target.song_id : undefined;
  if (songs.length !== 1 || songs[0]!.song_id !== target || (params.workbench_song_id !== undefined && params.workbench_song_id !== target))
    refuse('原生路线要求项目内只有一首歌，且它就是节点的付费目标');
  if (candidate) {
    if (candidate.project_id !== o.project_id || candidate.input.seed !== actual.seed) refuse('普通候选请求与项目或原生实际种子不匹配');
    return { ports, overrides: actual.overrides };
  }
  let doc: { title?: unknown; generation_input?: { style?: unknown; lyrics?: unknown } } | null = null;
  try { doc = JSON.parse(source.bytes.toString('utf8')); } catch { /* refused below */ }
  const brief = JSON.parse(songs[0]!.brief_json) as { title?: unknown; style?: unknown };
  if (doc?.title !== brief.title || doc?.generation_input?.style !== actual.style || brief.style !== actual.style || doc?.generation_input?.lyrics !== actual.lyrics)
    refuse('创作档案的标题、风格或歌词与目标歌曲和实际提交值不一致');
  return { ports, overrides: actual.overrides };
}

/** Immediately before the provider task: the fields the runner will send are exactly the 34 template fields with the node's values, in template order. */
export function assertNativeComfyFields(native: { ports: NativeComfyTemplatePort[]; overrides: Record<string, string | number> }, fields: ReadonlyArray<{ nodeId: string; fieldName: string; fieldValue: unknown }>): void {
  const expected = native.ports.map(port => ({ nodeId: port.node_id, fieldName: port.field, fieldValue: native.overrides[port.port] }));
  if (fields.length !== expected.length || fields.some((field, index) => field.nodeId !== expected[index]!.nodeId || field.fieldName !== expected[index]!.fieldName
    || field.fieldValue !== expected[index]!.fieldValue)) refuse('原生路线的实际提交字段偏离固定模板，尚未创建任务');
}

/** Fresh read of the pinned cloud graph and its node catalog; no upload, no task. */
export async function qualifyNativeComfyCloud(binding: NativeComfyMusicBinding, pins: NativeComfyMusicPins, clients: RunningHubClientResolver = defaultRunningHubClient): Promise<RunningHubWorkflowPrompt> {
  assertZeroPaidAllowed('non_commercial_music_generation', `qualifyNativeComfyCloud(${binding.binding_id})`);
  const pin = pins.libraries[binding.region];
  if (!pin) return refuse('该原生协议未配置此区域');
  const cloud = pin.cloud, client = clients(binding.region);
  try { client.assertWorkflowOwnership({ workflowId: cloud }); } catch { return refuse('RunningHub本地所有权未通过原生云端图，未建立节点'); }
  try {
    const prompt = await client.getWorkflowPrompt(cloud);
    if (sha(JSON.stringify(prompt)) !== pins.prompt_sha256 || pins.func_sha256 !== null && sha(String(prompt['2']?.inputs?.FUNC ?? '')) !== pins.func_sha256) refuse('原生云端图与固定协议摘要不一致，未建立节点');
    const missing = await client.missingWorkflowNodeTypes(prompt);
    if (missing.length) throw new PlatformError('ADAPTER_UNAVAILABLE', `原生云端当前缺少节点：${missing.join('、')}`, '等待云端恢复节点后重新准备；本次未建立节点或提交任务。', 503);
    return prompt;
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw new PlatformError('ADAPTER_UNAVAILABLE', '无法读取原生云端图或节点目录，未建立节点', '稍后重试；准备不会提交生成。', 503);
  }
}

/** The node as the source proof expects it: the library IO, all 34 overrides, the dossier input, plus, the pinned cloud id and prompt digest. */
export function buildNativeComfyMusicNode(o: { node_id: string; title: string; binding: NativeComfyMusicBinding; pins: NativeComfyMusicPins; library: Library;
  overrides: Record<string, string | number>; dossier_material_id?: string; candidate_input?: { material_id: string; sha256: string }; song_id: string }) {
  const config: Record<string, unknown> = { workflow_id: o.library.workflow_id, workflow_revision: o.library.revision, runninghub_workflow_id: o.pins.libraries[o.binding.region]!.cloud,
    runninghub_region: o.binding.region, runninghub_instance_type: 'plus', io_schema: o.library.io_schema, backend_id: 'runninghub', instance_overrides: o.overrides,
    ...(o.dossier_material_id ? { creative_dossier_material_id: o.dossier_material_id } : {}) };
  return { id: o.node_id, kind: 'workflow', title: o.title, type_id: 'workflow.new', config_version: 1, config,
    params: { type_id: 'workflow.new', ...config, backend: 'cloud', paid_target: { song_id: o.song_id }, expected_provider_prompt_sha256: o.pins.prompt_sha256,
      native_comfy_yue2_binding_id: o.binding.binding_id, ...(o.candidate_input ? { workbench_music_candidate_input: o.candidate_input } : {}) }, ports: portsForNodeConfig('workflow.new', config) };
}
