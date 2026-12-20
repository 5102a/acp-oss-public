import { PlatformError, type WorkflowIOSchema } from '@acp/contract';
import type { RunningHubWorkflowPrompt } from './client.js';

export type PublicWorkflowPortMapping = { port: string; node_id: number; field: string; type: 'scalar.text' | 'scalar.number' | 'material.image' | 'material.video' | 'material.audio' };
const invalid = (message: string): never => { throw new PlatformError('VALIDATION_FAILED', message, '按云端实际节点 ID 和输入字段填写 ports；不能按排列位置猜测。', 400); };

/** Keep named fields, so cloudWorkflowField resolves exactly what the preview displays. */
export function buildPublicWorkflowDocument(prompt: RunningHubWorkflowPrompt, mappings: PublicWorkflowPortMapping[], output: { node_id: number; file_index: number; type: 'image' | 'video' }) {
  const entries = Object.entries(prompt);
  if (!entries.length || entries.some(([id, node]) => !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || !node || typeof node.class_type !== 'string' || !node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs))) invalid('云图必须包含可精确映射的数字节点 ID 和具名输入');
  if (new Set(mappings.map(p => p.port)).size !== mappings.length || new Set(mappings.map(p => `${p.node_id}:${p.field}`)).size !== mappings.length) invalid('输入角色不能重复或指向同一字段');
  const nodes = entries.map(([id, node]) => {
    const values = Object.fromEntries(Object.entries(node.inputs).filter(([, value]) => !Array.isArray(value)));
    return { id: Number(id), type: node.class_type, inputs: Object.keys(values).map(name => ({ name, widget: { name } })), widgets_values_named: values };
  });
  const port_mapping = mappings.map(p => {
    const node = prompt[String(p.node_id)], value = node?.inputs[p.field];
    if (!node || !Object.hasOwn(node.inputs, p.field) || Array.isArray(value)) invalid(`输入 ${p.port} 的 ${p.node_id}.${p.field} 不是可写字段`);
    if (p.type === 'scalar.number' ? typeof value !== 'number' || !Number.isFinite(value) : typeof value !== 'string') invalid(`输入 ${p.port} 的字段类型与 ${p.type} 不符`);
    return { ...p, class_type: node!.class_type };
  });
  const outputNode = prompt[String(output.node_id)];
  if (!outputNode || !/Save|Preview|Combine/.test(outputNode.class_type)) invalid('输出须指向产生文件的保存、预览或合成节点');
  const io_schema: WorkflowIOSchema = {
    inputs: port_mapping.map(p => ({ port: p.port, label: p.port, type: p.type, direction: 'in', required: true, advanced: false,
      bind: { kind: 'widget', node_id: p.node_id, widget_index: nodes.find(n => n.id === p.node_id)!.inputs.findIndex(n => n.name === p.field) },
      ...(p.type.startsWith('scalar.') ? { default: prompt[String(p.node_id)]!.inputs[p.field] } : {}) })),
    outputs: [{ port: output.type, label: output.type, type: `material.${output.type}`, direction: 'out', required: true, advanced: false,
      bind: { kind: 'artifact', node_id: output.node_id, file_index: output.file_index } }],
  };
  return { doc: { nodes, links: [], saved_api_graph: prompt }, io_schema, port_mapping };
}
