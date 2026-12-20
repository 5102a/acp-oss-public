import { portsForNodeConfig, type InlineCapabilityEntry } from '@acp/contract';
import { sopStageWorkflowResources, sopStageManifest, isSopStageId } from '@acp/adapter-comfyui';
import { capabilityTargetLabel, graphJsonSha256, inlineNodeParams, type CapabilityInlineBinding } from './capability-inline-graphs.ts';
import { SOP_STAGE_PROBES } from './sop-stage-probe-data.ts';

export const SOP_STAGE_PROBE_NODE_ID = 'sop_stage_probe';

/**
 * What an agent needs to run the one qualifying run of a drama-SOP stage graph on a site with the generic commands (docs/portable-workflows-inline-capabilities.md section 4):
 * the `workflows create` request that registers the stage workflow in a test project, the canonical workflow node to install (its ports computed from the same contract the
 * Runtime validates nodes with), the media ports to connect, and the steps through the normal paid gate. A qualification run is an ordinary workflow node outside any SOP run:
 * the receipt it leaves (site, binding, graph hashes, compile plan) is the evidence, wherever the node ran. The values are the smallest the graph accepts (sop-stage-probe-data.ts).
 */
export function sopStageProbeKit(def: CapabilityInlineBinding, carrier: string | null): Pick<InlineCapabilityEntry['probe'], 'workflow_create' | 'node_template' | 'material_ports' | 'steps'> {
  if (def.kind !== 'sop_stage' || !isSopStageId(def.logical_id)) throw new Error(`not a drama-SOP stage binding: ${def.binding_id}`);
  const stage = def.logical_id, probe = SOP_STAGE_PROBES[stage], resources = sopStageWorkflowResources(stage), manifest = sopStageManifest(stage);
  const io = resources.io_schema as { inputs: Array<{ port: string; type: string }>; outputs: Array<{ port: string; type: string }> };
  const media = io.inputs.filter(port => port.type.startsWith('material.'));
  const config = { workflow_id: '{workflow_id returned by workflows create}', workflow_revision: 1, ...(carrier === null ? { backend_id: 'comfyui' } : { runninghub_workflow_id: carrier, runninghub_region: def.site, backend_id: 'runninghub' }),
    io_schema: resources.io_schema, instance_overrides: probe.overrides };
  let ports: unknown;
  try { ports = portsForNodeConfig('workflow.new', config as never); } catch { ports = undefined; }
  const site = capabilityTargetLabel(def.site);
  const steps = [
    `在专用测试项目里 acp workflows create <project_id> --input-file workflow.json（workflow.json 为 workflow_create.body），保存返回的 workflow_id 与 revision。`,
    ...(media.length ? [
      `用 acp materials-v2 upload 登记真实素材（见 material_ports 逐项说明），每个端口建一个 material import 节点（图片用 material.image，音频用 material.audio；输出端口分别叫 image、audio）。`,
      `把 node_template 里 config 的 workflow_id、workflow_revision 换成上一步的值；用 acp graph get 取当前 revision，再 acp graph patch 安装节点并把每个素材节点连到 material_ports 的同名输入。`,
    ] : [
      `把 node_template 里 config 的 workflow_id、workflow_revision 换成上一步的值；用 acp graph get 取当前 revision，再 acp graph patch 安装节点（这张图没有素材输入，文本和数值都在 config.instance_overrides 里）。`,
    ]),
    carrier === null
      ? `acp graph validate <project_id>、acp graph compile <project_id>，随后 acp graph job-submit <project_id> ${SOP_STAGE_PROBE_NODE_ID} --input-file job.json（job.json = {"idempotency_key":"<稳定键>"}；本机运行免费，不过付费闸门，不需要 --confirm），只观察原 job_id，结果未知时只读对账，不重新提交。`
      : `acp graph validate <project_id>、acp graph compile <project_id>，随后 acp paid quote <project_id> ${SOP_STAGE_PROBE_NODE_ID} --idempotency-key <稳定键>；取得付费授权后用同一键执行 acp graph job-submit <project_id> ${SOP_STAGE_PROBE_NODE_ID} --input-file job.json --confirm <quote.confirm_token>（job.json = {"idempotency_key":"<稳定键>"}），只观察原 job_id，结果未知时只读对账，不重新提交。`,
    `成功后 acp workflows inline-capabilities --binding-id ${def.binding_id} 应显示 qualified；之后用 --submit-mode auto 构建的漫剧阶段计划在 ${site} 就走这条内联路线。`,
  ];
  return {
    workflow_create: { method: 'POST', path: '/projects/{project_id}/workflows', body: { name: `${manifest.title}（内联资格探测）`, doc: resources.doc, io_schema: resources.io_schema } },
    node_template: { id: SOP_STAGE_PROBE_NODE_ID, kind: 'workflow', title: `${manifest.title}内联资格探测（${site}）`, type_id: 'workflow.new', config_version: 1, config,
      params: { expected_provider_prompt_sha256: graphJsonSha256(def.graph()), ...inlineNodeParams('sop_stage', def.binding_id, carrier) },
      ...(ports ? { ports } : {}) },
    material_ports: media.map(port => ({ port: port.port, type: port.type, note: probe.media[port.port] ?? '真实素材' })),
    steps,
  };
}
