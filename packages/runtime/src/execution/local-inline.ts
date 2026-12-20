import { createHash } from 'node:crypto';
import { PlatformError, type ExecutionTarget, type GraphNode, type WorkflowIOSchema } from '@acp/contract';
import { ComfyClient, COMFYUI_DEFAULT_BASE_URL } from '@acp/adapter-comfyui';
import { SiteCompileError, compileForSite, compilePlanSha256, loadSiteCatalog, type RunningHubWorkflowPrompt, type SiteCompilePlan, type SiteGraph, type SiteUploadInput } from '@acp/adapter-runninghub';
import { INLINE_PLAN_DRIFT, PENDING_QUALIFICATION, inlineCompilePrecheck, isInlineCapabilityKind, parseInlineGraphRef, siteCompileMessage, type InlineCatalogSource, type InlineGraphRef, type InlineGraphResolver } from './runninghub-inline.ts';
import { localGpuEnabled } from '../system/local-gpu.ts';
import { cloudWorkflowField } from './workflow-inputs.ts';
import { validatePublicVideoOutput } from '../features/video/workbench/video-public-output.ts';
import type { NodeOutputs } from './node-execution.ts';

/**
 * The platform's canonical graph on this machine's own ComfyUI (docs/plans/portable-runninghub-workflows-20261110.md, phase 3). A node with `inline_target: 'local'` and
 * `inline_graph_ref: { kind, binding_id }` runs the canonical graph of that binding compiled against the local node catalog; this module resolves and compiles it, the
 * `WorkflowRunner` uploads and submits it through `DirectComfyTasks`. The local counterpart of `compileInlineSubmission` for a RunningHub site.
 */

/** The ComfyUI the Runtime drives: the one the executor uses (`ACP_COMFYUI_URL`, else the machine's configured address). Read at call time, never cached. */
export function localComfyUrl(env: NodeJS.ProcessEnv = process.env): string { return env.ACP_COMFYUI_URL ?? COMFYUI_DEFAULT_BASE_URL; }
/** A read-only source of the local node catalog. The default one asks the Runtime's ComfyUI; tests and workspaces may pass their own. */
export type LocalCatalogSource = InlineCatalogSource & { siteCacheKey?(): object };
export function localCatalogSource(): LocalCatalogSource { return new ComfyClient(localComfyUrl()); }

/** Where an executable node says it runs: `local` for a local inline node, else its RunningHub site (undefined for neither). */
export function nodeTarget(params: Record<string, unknown>): ExecutionTarget | undefined {
  if (params.inline_target === 'local') return 'local';
  return params.runninghub_region === 'cn' || params.runninghub_region === 'international' ? params.runninghub_region : undefined;
}

/**
 * The graph inputs the binding's material ports fill with uploaded files, resolved to the node and field the executor writes (the same field `cloudWorkflowField` finds
 * for a site node). The compiler needs them for loaders whose catalog entry carries no upload flag.
 */
export function inlineUploadInputs(workflow: { doc: Record<string, unknown>; io_schema: WorkflowIOSchema }, graph: RunningHubWorkflowPrompt): SiteUploadInput[] {
  const slots: SiteUploadInput[] = [];
  for (const port of workflow.io_schema.inputs) {
    if (!port.type.startsWith('material.') || port.bind.kind !== 'widget') continue;
    slots.push({ node_id: String(port.bind.node_id), input: cloudWorkflowField(workflow, port, graph) });
  }
  return slots;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export interface LocalInlineCompilation { ref: InlineGraphRef; original: RunningHubWorkflowPrompt; compiled: RunningHubWorkflowPrompt; plan: SiteCompilePlan; uploads: SiteUploadInput[] }
/**
 * Resolve the canonical graph of a local inline node, check it is the version the node was prepared with (and that its binding still runs locally), and compile it for
 * the local node catalog. Nothing is uploaded or created here: every refusal is a known failure before any ComfyUI task. Reading the node catalog is the only call out.
 */
export async function compileLocalInlineSubmission(args: { source: LocalCatalogSource; node: GraphNode; workflow: { doc: Record<string, unknown>; io_schema: WorkflowIOSchema }; resolver: InlineGraphResolver | undefined }): Promise<LocalInlineCompilation> {
  const ref = parseInlineGraphRef(args.node.params.inline_graph_ref, 'inline_graph_ref');
  if (!args.resolver) throw new PlatformError('ADAPTER_UNAVAILABLE', '内联提交没有可用的原件图来源', '通过 Runtime 的图片或视频工作区执行；本次尚未上传或提交。', 503);
  const original = args.resolver(ref);
  if (!original) throw new PlatformError('GRAPH_CONFLICT', `平台没有找到原件图（${ref.kind} 绑定 ${ref.binding_id}），尚未上传或提交`, '核对绑定配置后重新准备；保留原任务，不静默更换后端。', 409);
  const current = args.resolver.bindingSite?.(ref);
  if (current && current.region !== 'local') throw new PlatformError('GRAPH_CONFLICT', '节点准备时的目标（本机）与绑定当前的不一致，尚未上传或提交', '用当前绑定重新准备该节点；旧节点不再提交。', 409);
  const expected = args.node.params.expected_provider_prompt_sha256;
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected) || sha256(JSON.stringify(original)) !== expected)
    throw new PlatformError('GRAPH_CONFLICT', '平台原件图与准备时的版本不一致，尚未上传或提交', '重新准备该候选；保留原任务，不静默更换后端。', 409);
  // A workbench binding declares its file inputs from its own workflow; a platform capability graph declares none (its loaders are recognised by the catalog), exactly as
  // its status compiles it, so a run and the qualification it is compared with share one compile plan.
  const uploads = isInlineCapabilityKind(ref.kind) ? [] : inlineUploadInputs(args.workflow, original);
  let catalog;
  try { catalog = await loadSiteCatalog(args.source, original as SiteGraph); }
  catch { throw new PlatformError('COMFY_UNAVAILABLE', '无法读取本机 ComfyUI 的节点目录，尚未上传或提交', '检查本机 ComfyUI 是否在运行后重试；本次没有提交，不自动换站。', 503); }
  try {
    const { graph, plan } = compileForSite({ graph: original as SiteGraph, target: 'local', catalog, uploadInputs: uploads });
    return { ref, original, compiled: graph as RunningHubWorkflowPrompt, plan, uploads };
  } catch (error) {
    if (!(error instanceof SiteCompileError)) throw error;
    throw new PlatformError('ADAPTER_UNAVAILABLE', `平台原件图无法在本机 ComfyUI 编译，尚未上传或提交：${siteCompileMessage(error)}`, '修正原件图或补齐本机的节点和模型后重试；本次没有提交，不自动换站。', 503);
  }
}

/**
 * The checks a local inline run's outputs get after ComfyUI finished, the same for a run that waited for them and for one recovered after a Runtime restart (the
 * counterpart of what a recovered RunningHub inline receipt does): a registered public video must decode to its frozen size and have a real duration. The gate comes
 * from the output metadata the runner froze into the receipt.
 */
export function finishInlineOutputs(outputs: NodeOutputs): void {
  const gate = Object.values(outputs).map(output => output.metadata?.video_stage_gate).find(value => value !== undefined);
  validatePublicVideoOutput(outputs, gate);
}

/**
 * The video stage gate frozen with a run, and the digest it was frozen with: a RunningHub receipt keeps them at its top level, a local inline run keeps them in the
 * metadata of its output bindings (a direct receipt is `{ context }`). Null when the run has none. Readers use this one function so both receipts look alike.
 */
export function frozenVideoGate(receipt: unknown): { gate: Record<string, unknown>; sha256: unknown } | null {
  const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const top = record(receipt);
  if (!top) return null;
  const direct = record(top.video_stage_gate);
  if (direct) return { gate: direct, sha256: top.video_stage_gate_sha256 };
  const outputs = record(record(top.context)?.outputs);
  for (const binding of Object.values(outputs ?? {})) {
    const metadata = record(record(binding)?.metadata), gate = record(metadata?.video_stage_gate);
    if (gate) return { gate, sha256: metadata?.video_stage_gate_sha256 };
  }
  return null;
}

/** What a local binding's catalog entry says about its cost: a local generation spends no RunningHub coins and goes through no paid gate. */
export const LOCAL_FREE_BASIS = '本机 GPU 生成，不消耗 RH 币';
/** A qualified local binding listed while this machine's ComfyUI is not running: usable, ComfyUI is started (and the catalog checked again) when it is prepared. */
export const LOCAL_COMFY_DOWN = 'local_comfy_down' as const;
export const LOCAL_COMFY_DOWN_REASON = '本机 ComfyUI 当前未运行：选用时自动拉起，再按本机节点目录核验后提交';

/**
 * Whether a local inline binding is usable now, the local counterpart of the site qualification: this Runtime has the local GPU enabled, the binding carries its
 * canonical graph, the graph compiles against the local node catalog (every problem listed in the refusal), and its evidence is a real successful local run of this graph
 * with the same compile plan. Reads the catalog only; it never starts ComfyUI (a caller that is about to run passes `ensureReady`). `fail` throws the caller's own refusal,
 * so a workspace keeps its wording and error code.
 * `allowPending` is the inline-binding probe only: a binding still waiting for its first qualifying run may be prepared once so that run can happen.
 */
export async function qualifyLocalInlineBinding(binding: { doc: Record<string, unknown>; io_schema: WorkflowIOSchema; saved_api_graph?: RunningHubWorkflowPrompt | undefined; qualification: { external_task_id: string | null; compile_plan_sha256?: string | undefined } },
  options: { source: LocalCatalogSource; allowPending: boolean; ensureReady?: () => Promise<void>; fail: (message: string) => never }): Promise<void | typeof LOCAL_COMFY_DOWN> {
  if (!localGpuEnabled()) return options.fail('本机 GPU 未启用（ACP_LOCAL_GPU_ENABLED），本机绑定暂不可用');
  if (!binding.saved_api_graph) return options.fail('内联绑定必须带平台原件图 saved_api_graph');
  // A caller about to run starts ComfyUI when it is down and then checks the catalog for real.
  await options.ensureReady?.();
  let plan;
  try { plan = await inlineCompilePrecheck(options.source, 'local', binding.saved_api_graph, { uploadInputs: inlineUploadInputs(binding, binding.saved_api_graph) }); }
  catch (error) {
    // A listing only reads and never starts ComfyUI. A qualified binding whose only problem is that ComfyUI is not running stays usable (LOCAL_COMFY_DOWN): the prepare
    // that follows a pick starts ComfyUI and repeats this whole check (catalog, plan drift) before anything is uploaded or submitted.
    if (!options.ensureReady && !options.allowPending && error instanceof PlatformError && error.code === 'COMFY_UNAVAILABLE' && binding.qualification.external_task_id !== null) return LOCAL_COMFY_DOWN;
    throw error;
  }
  if (binding.qualification.external_task_id === null && !options.allowPending) options.fail(PENDING_QUALIFICATION);
  if (!options.allowPending && binding.qualification.compile_plan_sha256 !== undefined && compilePlanSha256(plan) !== binding.qualification.compile_plan_sha256) options.fail(INLINE_PLAN_DRIFT);
}
