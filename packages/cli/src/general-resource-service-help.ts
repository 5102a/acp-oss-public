import { SYSTEM_RESOURCE_SERVICE_REQUEST_SCHEMAS, SYSTEM_RESOURCE_SERVICE_RESPONSE_SCHEMAS, SYSTEM_RESOURCE_SERVICE_HELP } from './system/help.ts';
import { z } from 'zod';
import type { GeneralHelpNote } from './general-help-types.ts';

// Help-only metadata. Importing this file neither reads environment/files nor
// starts a service, downloads a resource, or changes the existing body parser.
const nonblank = z.string().regex(/\S/, '路径必须包含非空白字符');
const cloudId = z.string().regex(/^\d{19}$/).describe('19 位数字字符串；不要用 JSON number，避免大整数精度丢失');
const header = z.object({
  metadata: z.record(z.string(), z.unknown()), adaln_shape: z.array(z.number()), injection_layers: z.array(z.number()),
  control_blocks: z.literal(10), header_bytes: z.number().int().min(2).max(16 * 1024 * 1024),
}).passthrough();
const readyResource = {
  state: z.literal('ready'), filename: z.string(), path: z.string(), receipt: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/), header,
};

/** Keys are complete CLI command names; schemas describe bodies, not flags. */
export const RESOURCE_SERVICE_REQUEST_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'resources fetch-h3-control': z.object({
    comfy_root: nonblank.describe('已有 ComfyUI 根目录；须有 main.py、comfy_extras/nodes_minimax_h3.py 和 models/model_patches，后者 realpath 不得逃逸根目录'),
    receipt_dir: nonblank.describe('本地回执目录；可递归创建，固定 resource-receipt.json 会更新'),
  }).strict(),
  'resources inspect-h3-cloud': z.object({
    region: z.literal('international'),
    receipt_dir: z.string().describe('本地快照目录，可递归创建；当前实现允许空字符串并解析为工作目录；建议显式非空路径'),
  }).strict(),
  'resources inspect-owned-h3-cloud': z.object({
    region: z.enum(['cn', 'international']), workflow_id: cloudId,
    receipt_dir: z.string().describe('本地证据目录，可递归创建；建议显式非空路径'), task_id: cloudId.optional(),
  }).strict(),
  ...SYSTEM_RESOURCE_SERVICE_REQUEST_SCHEMAS,
};

/** Provider-specific owned-cloud output is explained below instead of invented. */
export const RESOURCE_SERVICE_RESPONSE_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'resources fetch-h3-control': z.discriminatedUnion('reused', [
    z.object({ ...readyResource, reused: z.literal(true) }).strict(),
    z.object({ ...readyResource, reused: z.literal(false), bytes: z.number().int().nonnegative() }).strict(),
  ]),
  'resources inspect-h3-cloud': z.object({
    region: z.literal('international'), node_count: z.number().int().nonnegative(), selected_names: z.array(z.string()), catalog: z.string(), scope: z.string(),
  }).strict(),
  ...SYSTEM_RESOURCE_SERVICE_RESPONSE_SCHEMAS,
};

const resourceError = '资源函数的请求、文件、网络和校验错误当前抛普通 Error：stdout 为 {code:"INTERNAL_ERROR",message:string,fix:string}，退出码 10（没有任何 HTTP 响应的网络失败为 ADAPTER_UNAVAILABLE，退出码 6）；CLI 参数或 JSON 语法错误为退出码 2。';

export const RESOURCE_SERVICE_HELP: Record<string, GeneralHelpNote> = {
  'resources fetch-h3-control': {
    request_required: true,
    request_description: '严格对象，只含必填 comfy_root、receipt_dir 两个非空白字符串。固定资源 minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors，固定 revision 8bd883d；不接收 URL、文件名或版本覆盖。',
    response_description: `成功直接返回 state:"ready"、filename/path/receipt/sha256 字符串、header 对象和 reused 布尔。header 含 metadata 对象、adaln_shape 数组、injection_layers 数组、control_blocks:10、header_bytes 数字。reused:false 还返回 bytes；reused:true 不返回 bytes。${resourceError}`,
    examples: [{ description: '下载或复用固定 H3 ControlNet；示例只展示输入，帮助不会执行下载', args: ['resources', 'fetch-h3-control', '--input-file', 'resource.json'], input: { comfy_root: '/opt/ComfyUI', receipt_dir: 'D:/ACP-evidence/h3-control' } }],
    recovery: [
      '最终文件已存在时必须匹配固定 SHA 并通过 safetensors 头部校验，否则拒绝覆盖。resource-receipt.json 随 downloading/verifying/ready/failed 更新。',
      '网络或校验失败保留 .download；显式使用原路径和同一固定资源重跑，仅当服务器正确支持 Range 才续传，不自动换 URL 或重试。',
      '.resource-lock 已存在时拒绝新下载；先核对原进程、回执和部分文件，当前命令不会自动删除遗留锁。新下载失败不表示最终文件已就绪。',
    ],
  },
  'resources inspect-h3-cloud': {
    request_required: true,
    request_description: '严格对象：region 必须为 "international"，receipt_dir 必须为字符串，两项必填。当前允许空目录字符串并解析到工作目录；建议明确非空目录。读取国际站公开 object_info，不创建推理任务。',
    response_description: `直接返回 {region:"international",node_count:integer,selected_names:string[],catalog:string,scope:string}。node_count 是全部节点数；selected_names 是被筛选的节点名称；catalog 是写出的本地快照路径。节点内部定义留在文件内。${resourceError}`,
    examples: [{ description: '保存国际站当前 H3 节点与资源定义快照', args: ['resources', 'inspect-h3-cloud', '--input-file', 'catalog.json'], input: { region: 'international', receipt_dir: 'D:/ACP-evidence/h3-catalog' } }],
    recovery: ['请求失败可显式重跑；不涉及提供方任务恢复。目录内 international-h3-node-catalog.json 会被覆盖；要保留多次快照应为每次指定新目录。'],
  },
  'resources inspect-owned-h3-cloud': {
    request_required: true,
    request_description: '严格对象：region 为 cn|international，workflow_id 为 19 位数字字符串，receipt_dir 为字符串，均必填；task_id 可选，也为 19 位数字字符串。实现正则存在隐式转字符串行为，但身份必须推荐字符串以避免 JSON number 精度损失。使用区域客户端既有凭据；此查询不证明工作流归属。',
    response_description: `两种直接返回：无 task_id 时为 {region:"cn"|"international",workflow_id:string,node_count:integer,saved_api:string,sha256:string,scope:string}，保存工作流图到 saved-api.json；有 task_id 时为 {region,workflow_id,task_id,observed_at:ISO日期字符串,status,outputs,details,scope:string}，写 task-observation.json。status、outputs、details 为区域提供方原返回，未规范化成 ACP Task；details 查询失败时为 {unavailable:string}，status/outputs 失败仍让整个命令报错。有 task_id 时不会读取或证明该任务属于给定工作流。${resourceError}`,
    examples: [
      { description: '读取指定区域已保存的工作流图', args: ['resources', 'inspect-owned-h3-cloud', '--input-file', 'workflow.json'], input: { region: 'cn', workflow_id: '1234567890123456789', receipt_dir: 'D:/ACP-evidence/workflow-readback' } },
      { description: '只读观察原提供方任务；保留原任务身份', args: ['resources', 'inspect-owned-h3-cloud', '--input-file', 'observation.json'], input: { region: 'international', workflow_id: '1234567890123456789', task_id: '1234567890123456790', receipt_dir: 'D:/ACP-evidence/task-observation' } },
    ],
    recovery: ['用原 region/workflow_id/task_id 显式重查即可，不提交、恢复或取消推理。相同目录中的 saved-api.json 或 task-observation.json 会覆盖；需要保留历史证据时使用新目录。'],
  },
  ...SYSTEM_RESOURCE_SERVICE_HELP,
};
