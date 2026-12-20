import { portsForNodeConfig, type InlineCapabilityEntry } from '@acp/contract';
import { h3SingingWorkflowResources } from '@acp/adapter-comfyui';
import { capabilityTargetLabel, graphJsonSha256, inlineNodeParams, type CapabilityInlineBinding } from './capability-inline-graphs.ts';

/**
 * What an agent needs to run the one qualifying run of a singing graph on a site with the generic commands (docs/portable-workflows-inline-capabilities.md): the
 * `workflows create` request that registers the shot workflow in a test project, the canonical workflow node to install (its ports computed from the same contract the
 * Runtime validates nodes with), the named material ports to connect, and the steps through the normal paid gate. The numbers are the smallest valid shot: 22 sampled frames
 * (`17k + 5`), delivered whole, at the ~1MP sample size of the stage gate. The continuation graph needs the latents of a succeeded single shot, so it only gets steps.
 */
export const SINGING_PROBE_WINDOW = { sampling_frames: 22, delivery_frames: 22, source_start_frame: 0, source_end_frame: 22, width: 768, height: 1344 } as const;
export const SINGING_PROBE_NODE_ID = 'singing_inline_probe';

export function singingProbeKit(def: CapabilityInlineBinding, carrier: string | null): Pick<InlineCapabilityEntry['probe'], 'workflow_create' | 'node_template' | 'material_ports' | 'steps'> {
  const single = def.logical_id === 'h3-singing-single';
  const resources = h3SingingWorkflowResources(single ? 'single' : 'continuation');
  const steps = [
    `在专用测试项目里 acp workflows create <project_id> --input-file workflow.json（workflow.json 为 workflow_create.body），保存返回的 workflow_id 与 revision。`,
    ...(single ? [
      `用 acp materials-v2 upload 登记真实素材：舞台图和人物图（两张 768x1344 的 PNG）、一段恰好 ${SINGING_PROBE_WINDOW.source_end_frame} 帧的源音频（48kHz 立体声，共 ${SINGING_PROBE_WINDOW.source_end_frame * 2000} 个采样；Runtime 按 PCM 长度核对）、一段提示词文本（过 acp h3 check-prompt）；按 material_ports 各建一个 material import 节点（acp graph patch）。`,
      `把 node_template 里 config 的 workflow_id、workflow_revision 换成上一步的值；用 acp graph get 取当前 revision，再 acp graph patch 安装节点并连接 material_ports 的同名输入。`,
      carrier === null
        ? `acp graph validate <project_id>、acp graph compile <project_id>，随后 acp graph job-submit <project_id> ${SINGING_PROBE_NODE_ID} --input-file job.json（job.json = {"idempotency_key":"<稳定键>"}；本机运行免费，不过付费闸门，不需要 --confirm），只观察原 job_id，结果未知不重投。`
        : `acp graph validate <project_id>、acp graph compile <project_id>，随后 acp paid quote <project_id> ${SINGING_PROBE_NODE_ID} --idempotency-key <稳定键>；取得付费授权后用同一键执行 acp graph job-submit <project_id> ${SINGING_PROBE_NODE_ID} --input-file job.json --confirm <quote.confirm_token>（job.json = {"idempotency_key":"<稳定键>"}），只观察原 job_id，结果未知不重投。`,
      `成功后 acp workflows inline-capabilities --binding-id ${def.binding_id} 应显示 qualified；之后用这个成功节点做 advanced-creation prepare-singing-execution 的 singing 模板，生成的演唱镜头沿用内联路线。`,
    ] : [
      `续接镜头需要前序成功运行的 video_latent、audio_latent：先完成同站的单镜内联资格运行（${def.binding_id.replace('continuation', 'single')}），再按同样的方式建节点，把 singing_execution 换成 h3_singing_continuation 契约（context_frames 取 5/22/39/56，带 context_provenance）并连接 context_video_latent、context_audio_latent。`,
      carrier === null
        ? `acp graph validate、graph compile，再 acp graph job-submit（本机运行免费，不过付费闸门，不需要 paid quote 和 --confirm），顺序同单镜；节点参数用本机的 inline_target: local 和 inline_graph_ref（没有 runninghub_* 键）；成功后 acp workflows inline-capabilities --binding-id ${def.binding_id} 应显示 qualified。`
        : `acp graph validate、graph compile、paid quote、graph job-submit --confirm 的顺序同单镜；成功后 acp workflows inline-capabilities --binding-id ${def.binding_id} 应显示 qualified。`,
    ]),
  ];
  if (!single) return { workflow_create: { method: 'POST', path: '/projects/{project_id}/workflows', body: { name: 'H3 演唱续接（内联资格探测）', doc: resources.doc, io_schema: resources.io_schema } }, steps };
  const io = resources.io_schema as { inputs: Array<{ port: string; type: string; required?: boolean; default?: unknown }>; outputs: Array<{ port: string; type: string }> };
  const overrides = { width: SINGING_PROBE_WINDOW.width, height: SINGING_PROBE_WINDOW.height, length: SINGING_PROBE_WINDOW.sampling_frames, seed: 1, delivery_frames: SINGING_PROBE_WINDOW.delivery_frames,
    delivery_duration_seconds: SINGING_PROBE_WINDOW.delivery_frames / 24 };
  const config = { workflow_id: '{workflow_id returned by workflows create}', workflow_revision: 1, ...(carrier === null ? { backend_id: 'comfyui' } : { runninghub_workflow_id: carrier, runninghub_region: def.site, backend_id: 'runninghub' }),
    io_schema: resources.io_schema, instance_overrides: overrides };
  let ports: unknown;
  try { ports = portsForNodeConfig('workflow.new', config as never); } catch { ports = undefined; }
  const execution = { workflow_id: 'h3_singing_single', profile: 'singularity20', purpose: 'production', sampling_frames: SINGING_PROBE_WINDOW.sampling_frames, context_frames: 0, delivery_frames: SINGING_PROBE_WINDOW.delivery_frames,
    source_start_frame: SINGING_PROBE_WINDOW.source_start_frame, source_end_frame: SINGING_PROBE_WINDOW.source_end_frame, stage_map_required: false };
  return {
    workflow_create: { method: 'POST', path: '/projects/{project_id}/workflows', body: { name: 'H3 演唱单镜（内联资格探测）', doc: resources.doc, io_schema: resources.io_schema } },
    node_template: { id: SINGING_PROBE_NODE_ID, kind: 'workflow', title: `H3 演唱单镜内联资格探测（${capabilityTargetLabel(def.site)}）`, type_id: 'workflow.new', config_version: 1, config,
      params: { expected_provider_prompt_sha256: graphJsonSha256(def.graph()), ...inlineNodeParams('singing', def.binding_id, carrier),
        singing_execution: execution, video_generation_stage: { stage: 'sample' } },
      ...(ports ? { ports } : {}) },
    material_ports: io.inputs.filter(port => port.required).map(port => ({ port: port.port, type: port.type, note: port.port === 'source_audio' ? `源音频：恰好 ${SINGING_PROBE_WINDOW.source_end_frame} 帧（${SINGING_PROBE_WINDOW.source_end_frame * 2000} 个 48kHz 采样）` : port.port === 'text' ? '提示词（material.text 节点的 text 输出）' : '768x1344 的图片素材' })),
    steps,
  };
}
