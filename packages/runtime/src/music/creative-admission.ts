import { machineConfig } from '../config/machine.ts';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PlatformError } from '@acp/contract';
import type { PortMaterial } from '../execution/node-execution.ts';
import type { GraphNode } from '@acp/contract';
import {inspectRevisionParentPlan} from './revision-parent-plan.ts';
import {expandRevisionDossier,isRevisionDossier,type DossierLineage} from './revision-dossier.ts';
import { simpleMusicCandidateRequest } from './simple-candidate-input.ts';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const VALIDATOR = fileURLToPath(new URL('../../../../scripts/music_creative_contract.py', import.meta.url));
const VALIDATOR_TIMEOUT_MS = 15000, VALIDATOR_MAX_BUFFER = 4 * 1024 * 1024;
type ValidatorRun = { failed: boolean; status: number | null; stdout: string };

/** The one reading of a validator run, blocking or not: an error, timeout, output overflow or exit outside 0/2 is unavailable, never a pass. */
function admissionOutcome(run: ValidatorRun): Record<string, any> {
  if (run.failed || ![0, 2].includes(run.status ?? -1)) throw new PlatformError('ADAPTER_UNAVAILABLE', '创作校验器不可用', '恢复本地Python与共享创作校验器；禁止跳过预检。', 503);
  let result: any;
  try { result = JSON.parse(run.stdout); } catch { throw new PlatformError('ADAPTER_UNAVAILABLE', '创作校验器未返回有效JSON', '保留失败回执，禁止跳过预检。', 503); }
  if (!result || result.schema !== 'music-creative-admission-v1' || typeof result.passed !== 'boolean' || !Array.isArray(result.errors)
    || !result.errors.every((error: unknown) => typeof error === 'string') || result.passed !== (run.status === 0)
    || (result.passed && result.errors.length !== 0) || (!result.passed && result.errors.length === 0))
    throw new PlatformError('ADAPTER_UNAVAILABLE', '创作校验器返回的结果与退出状态不一致', '恢复共享校验器的结果契约；禁止以非布尔pass或矛盾结果放行。', 503);
  if (!result.passed) throw new PlatformError('VALIDATION_FAILED', '完整创作预检未通过：' + result.errors.join('；'), '补齐八维审稿并绑定本次实际风格、歌词和修改曲谱。', 422);
  return result;
}

/** Blocks the event loop while Python runs; only for callers whose synchronous contract cannot await (graph snapshot/run claim). */
export function validateCreativeAdmission(input: Record<string, unknown>): Record<string, any> {
  const run = spawnSync(machineConfig().python, ['-X', 'utf8', VALIDATOR],
    { input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout: VALIDATOR_TIMEOUT_MS, maxBuffer: VALIDATOR_MAX_BUFFER });
  return admissionOutcome({ failed: Boolean(run.error), status: run.status, stdout: run.stdout });
}

/** The same validator, timeout and output cap without blocking the Runtime while Python runs. */
export async function validateCreativeAdmissionAsync(input: Record<string, unknown>): Promise<Record<string, any>> {
  return admissionOutcome(await new Promise<ValidatorRun>(resolve => {
    const child = spawn(machineConfig().python, ['-X', 'utf8', VALIDATOR], { windowsHide: true, timeout: VALIDATOR_TIMEOUT_MS });
    const stdout: Buffer[] = [];
    let failed = false, settled = false, stdoutBytes = 0, stderrBytes = 0;
    const settle = (status: number | null) => { if (!settled) { settled = true; resolve({ failed, status, stdout: Buffer.concat(stdout).toString('utf8') }); } };
    const overflow = () => { failed = true; child.kill(); };
    child.stdout.on('data', (chunk: Buffer) => { stdoutBytes += chunk.length; if (stdoutBytes > VALIDATOR_MAX_BUFFER) overflow(); else stdout.push(chunk); });
    child.stderr.on('data', (chunk: Buffer) => { stderrBytes += chunk.length; if (stderrBytes > VALIDATOR_MAX_BUFFER) overflow(); });
    child.stdin.on('error', () => { failed = true; });
    child.on('error', () => { failed = true; settle(null); });
    // A timeout or overflow kill ends with a signal and no exit status.
    child.on('close', (status, signal) => { if (signal) failed = true; settle(status); });
    child.stdin.end(JSON.stringify(input));
  }));
}

type AdmissionOptions = { render?: boolean; edited?: boolean; reference?: PortMaterial; lineage?: DossierLineage };
/** Everything around the validator run, shared by the blocking and non-blocking admission so the dossier and lineage rules exist once. */
function admission(inputs: Record<string, PortMaterial>, style: string, lyrics: string, options: AdmissionOptions) {
  const source = inputs.creative_dossier;
  if (!source || !source.mime_type.includes('json')) throw new PlatformError('PAUSE_MISSING_MATERIAL', '所有新音乐任务必须提供完整创作档案', '连接creative_dossier或设置creative_dossier_material_id；不能仅提供手写pass报告。', 422);
  if (source.bytes.length > 2 * 1024 * 1024) throw new PlatformError('VALIDATION_FAILED', '创作档案过大', '提供有效的创作JSON。', 422);
  let parentAbcSha: string | undefined;
  if (options.render) {
    const bundle = inputs.plan_bundle;
    if (!bundle) throw new PlatformError('PAUSE_MISSING_MATERIAL', '渲染缺少真实父计划', '绑定完整plan_bundle。', 422);
    const members = inspectRevisionParentPlan(bundle.bytes).members;
    const parent = JSON.parse(members.get('plan.json')!.toString('utf8')).request;
    parentAbcSha = members.get('score.abc') ? hash(members.get('score.abc')!) : undefined;
    style = style || parent.style; lyrics = lyrics || parent.lyrics;
  }
  let dossier: unknown;
  try { dossier = JSON.parse(source.bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new PlatformError('VALIDATION_FAILED', '创作档案不是有效JSON', '登记实际完整档案。', 422); }
  if (isRevisionDossier(dossier) && !options.edited) throw new PlatformError('VALIDATION_FAILED', '返修档案只能用于局部改谱渲染', '新生成提交完整创作档案。', 422);
  // A revision dossier inherits its parent's admitted dossier instead of copying it.
  const expanded = expandRevisionDossier(dossier, options.lineage, { style, lyrics });
  return {
    request: { dossier: expanded.dossier, style, lyrics,
      ...(options.edited ? { edited_abc_sha256: inputs.edited_abc ? hash(inputs.edited_abc.bytes) : 'missing',
        parent_plan_bundle_sha256: inputs.plan_bundle ? hash(inputs.plan_bundle.bytes) : 'missing', parent_abc_sha256: parentAbcSha } : {}),
      ...(options.reference ? { reference_audio_sha256: hash(options.reference.bytes) } : {}) },
    finish: (result: Record<string, any>) =>
      ({ ...result, dossier_material_id: source.material_id, dossier_sha256: hash(source.bytes), ...(expanded.lineage ? { revision_lineage: expanded.lineage } : {}) }),
  };
}

/** No provider access. Validate supplied CAS bytes again immediately before create. Blocks the event loop: prefer the async form. */
export function requireMusicCreativeInput(inputs: Record<string, PortMaterial>, style: string, lyrics: string, options: AdmissionOptions = {}) {
  const run = admission(inputs, style, lyrics, options);
  return run.finish(validateCreativeAdmission(run.request));
}

export async function requireMusicCreativeInputAsync(inputs: Record<string, PortMaterial>, style: string, lyrics: string, options: AdmissionOptions = {}) {
  const run = admission(inputs, style, lyrics, options);
  return run.finish(await validateCreativeAdmissionAsync(run.request));
}

export function isMusicCreationNode(node: GraphNode, workflow?: any): boolean {
  const id = workflow?.doc?.extra?.acp?.builtin_workflow_id ?? node.params.workflow_id;
  return node.params.mode === 'music' || node.params.normal_yue2_cloud_v169_binding_id !== undefined ||
    /^(yue2(?:_.*)?|mulacover)$/.test(String(id)) ||
    (workflow?.doc?.nodes ?? []).some((n: any) => /yue|mulacover/i.test(String(n.type ?? n.class_type ?? '')));
}

/** The admission arguments of a music creation node; null for any other node. */
function nodeAdmission(node: GraphNode, inputs: Record<string, PortMaterial>, workflow?: any, lineage?: DossierLineage): [Record<string, PortMaterial>, string, string, AdmissionOptions] | null {
  if (!isMusicCreationNode(node, workflow)) return null;
  if ((node.params.native_comfy_yue2_binding_id !== undefined || node.params.instrumental_yue2_binding_id !== undefined) && simpleMusicCandidateRequest(node, inputs)) return null;
  const instance = node.params.instance_overrides as Record<string, unknown> | undefined;
  const value = (key: string) => inputs[key]?.bytes.toString('utf8') ?? instance?.[key] ?? node.params[key] ??
    workflow?.io_schema?.inputs?.find((p: any) => p.port === key)?.default ?? '';
  const style = String(inputs.style ? value('style') : inputs.text ? value('text') : instance?.style ?? node.params.style ?? node.params.text ?? value('style'));
  if (simpleMusicCandidateRequest(node, inputs, style, String(value('lyrics')))) return null;
  const id = String(workflow?.doc?.extra?.acp?.builtin_workflow_id ?? node.params.workflow_id ?? '');
  return [inputs, style, String(value('lyrics')), {
    render: id.startsWith('yue2_render_')||node.params.normal_yue2_mode==='edited_abc_render', edited: id === 'yue2_render_edited' || Boolean(inputs.edited_abc),
    reference: inputs.reference_audio ?? inputs.audio_reference, lineage,
  }];
}

export function requireMusicNodeCreative(node: GraphNode, inputs: Record<string, PortMaterial>, workflow?: any, lineage?: DossierLineage) {
  const args = nodeAdmission(node, inputs, workflow, lineage);
  return args ? requireMusicCreativeInput(...args) : undefined;
}

export async function requireMusicNodeCreativeAsync(node: GraphNode, inputs: Record<string, PortMaterial>, workflow?: any, lineage?: DossierLineage) {
  const args = nodeAdmission(node, inputs, workflow, lineage);
  return args ? requireMusicCreativeInputAsync(...args) : undefined;
}
