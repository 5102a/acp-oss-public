import { SYSTEM_COMMON_HELP } from './system/help.ts';
import { LEASE_COMMON_HELP } from './leases/specs.ts';
import { AGENT_COMMON_REQUEST_SCHEMAS, AGENT_COMMON_HELP } from './agent/help.ts';
import { z } from 'zod';
import { GraphNodeRunChoicesResponse, GraphRunHistoryResponse, TaskView } from '@acp/contract';
import type { GeneralHelpNote } from './general-help-types.ts';

/** The SDK derives these inputs instead of accepting the full CreativeSkill. */
export const GENERAL_COMMON_REQUEST_SCHEMAS: Record<string, z.ZodTypeAny> = {
  ...AGENT_COMMON_REQUEST_SCHEMAS,

};

/** Describe the CLI return value, including wrappers synthesized by its handler. */
export const GENERAL_COMMON_RESPONSE_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'tasks list': TaskView.array(),
  'node-runs list': z.union([GraphRunHistoryResponse, GraphNodeRunChoicesResponse]),
  'uploads delete': z.object({ deleted: z.literal(true), upload_id: z.string().min(1) }).strict(),
  'subjects delete': z.object({ deleted: z.literal(true), subject_id: z.string().min(1) }).strict(),
  'subjects restore': z.object({ restored: z.literal(true), subject_id: z.string().min(1) }).strict(),
};

const bodyExample = (description: string, args: string[], input: unknown): NonNullable<GeneralHelpNote['examples']>[number] => ({
  description, args: [...args, '--input-file', 'request.json'], input,
});
const sourceId = 'matv2_example';
const speechInput = (requestId: string) => ({ source_material_id: sourceId, request_id: requestId, options: { language: 'Chinese', hotwords: 'ACP' } });
const speechRecovery = [
  '将 source_material_id 换成 materials-v2 list/get 返回的本项目或公共音视频素材 ID；示例 ID 不代表已存在素材。',
  '同一逻辑请求保留 request_id、源素材和 options；已成功记录可复用结果，已有运行中、失败或未知记录会被拒绝重提。',
  '已取得 transcription_id 时用 speech get <project_id> <transcription_id> 读取原记录；没有 ID 时先保留原请求及错误证据，不通过换 request_id 盲目重跑。',
];
const canvasRevisionRecovery = [
  '先用 canvas get <project_id> 读取 view_revision，再将该值作为 expected_view_revision；不要使用同一响应的图 revision。',
  'GRAPH_CONFLICT 后重读当前视图并合并本次改动，再提交新版本；不要覆盖其他调用者的新布局。',
];

/** Examples are documentation data only. Help must never dispatch these writes. */
export const GENERAL_COMMON_HELP: Record<string, GeneralHelpNote> = {
  'asset-generation create': { examples: [{"description": "离线请求示例；示例ID不是实际数据。", "args": ["asset-generation", "create", "--input-file", "request.json"], "input": {"category": "scene", "name": "雨夜街角", "appearance_brief": "旧街道，雨夜，安静克制"}}], recovery: ['用资产目录或创建回执的真实ID；生成结果未知时先get读取原批次，不换键盲目重投。人工选定只能由用户页面执行。'] },
  'asset-generation image-versions': {examples:[{description:'只读示例',args:['asset-generation','image-versions','subj_example']}],recovery:['从资产目录取得真实人物ID；当前版本仅由用户页面确认。']},
  'asset-generation select-image-version': {examples:[{description:'人工页面决定的输入示例；CLI不执行',args:['asset-generation','select-image-version','subj_example','--input-file','version.json'],input:{material_id:'matv2_example',expected_subject_version:1}}],recovery:['请用户核对新旧图后，在页面确认；不要通过CLI或接口代做。']},
  'asset-generation get': { examples: [{"description": "离线请求示例；示例ID不是实际数据。", "args": ["asset-generation", "get", "asset_example"]}], recovery: ['用资产目录或创建回执的真实ID；生成结果未知时先get读取原批次，不换键盲目重投。人工选定只能由用户页面执行。'] },
  'asset-generation guide': { examples: [{"description": "离线请求示例；示例ID不是实际数据。", "args": ["asset-generation", "guide", "asset_example", "--input-file", "request.json"], "input": {"appearance_brief": "雨夜旧街道，灯光还没想好", "action": "next", "history": []}}], recovery: ['用资产目录或创建回执的真实ID；生成结果未知时先get读取原批次，不换键盲目重投。人工选定只能由用户页面执行。'] },
  'asset-generation preference-guide': { examples: [{"description": "离线请求示例；示例ID不是实际数据。", "args": ["asset-generation", "preference-guide", "asset_example", "--input-file", "request.json"], "input": {"set_id": "assetset_example", "material_ids": ["matv2_example"]}}], recovery: ['set_id 和 material_ids 取自 asset-generation get 返回的最新候选批次；图片必须属于该批次且不可重复，最多 8 张。选图只是读取，要选定图片仍由用户在页面完成。模型不可用时保留输入重试。'] },
  'asset-generation generate': { examples: [{"description": "离线请求示例；示例ID不是实际数据。", "args": ["asset-generation", "generate", "asset_example", "--input-file", "request.json"], "input": {"appearance_brief": "雨夜旧街道，无人，2D插画", "aspect": "16:9", "idempotency_key": "scene-example-1", "count": 4, "variations": [{"dimension": "灯光", "values": ["冷白路灯", "暖黄路灯"]}]}}], recovery: ['用资产目录或创建回执的真实ID；生成结果未知时先get读取原批次，不换键盲目重投。人工选定只能由用户页面执行。'] },
  'style-preset list': { request_required: false, examples: [{ description: '列出人物可用的风格预设，只读。', args: ['style-preset', 'list', '--category', 'person'] }], recovery: ['先看 preset_id、dimension（所属方面）和 variant_count（每张轮换款数）；带 post_pass 的预设生成后每张多一次云端图片编辑（同批选了几个也合并成一次）。选好后写进生成输入的 style_presets，再用 style-preset resolve 检查。'] },
  'style-preset get': { examples: [{ description: '读取一个预设的完整定义，示例ID是内置预设。', args: ['style-preset', 'get', 'builtin.face.eye-accent'] }], recovery: ['preset_id 取自 style-preset list；预设不存在或没有这一版时先 list，不要猜 ID。'] },
  'style-preset resolve': { examples: [{ description: '检查真人质感、眼妆点缀和低饱和电影感能否一起用于4张人物候选。', args: ['style-preset', 'resolve', '--input-file', 'selection.json'], input: { category: 'person', count: 4, style_presets: [{ preset_id: 'builtin.skin.real-person' }, { preset_id: 'builtin.face.eye-accent' }, { preset_id: 'builtin.color.muted-cinema' }] } }], recovery: ['ok 为 false 时按 conflicts[].fix 去掉冲突的预设后重新检查；warnings 只是提醒，不阻止生成。检查不调模型、不花钱，生成时才走付费闸门。'] },
  'style-preset create': { examples: [{ description: '校验一个自定义预设（不保存）。definition 的写法见 style-preset get 的内置预设。', args: ['style-preset', 'create', '--input-file', 'preset.json', '--dry-run'], input: { definition: { format: 1, name: '冷调夜景', summary: '冷蓝色调的夜景光线', dimension: 'lighting', applies_to: ['person', 'scene'], prompt: { en: 'Cool blue night lighting with soft cyan rim light and deep shadows.', zh: '冷蓝色的夜景光线，带柔和的青色轮廓光和深色阴影。' }, ui: { hint: '冷蓝色夜景光' } }, idempotency_key: 'night-cool-1' } }], recovery: ['被拒绝时看 error.message 和 fix：点名（画师、作品、角色、真人、品牌、工作室）改成描述性特征；平台规则（文字水印、未成年、多个主体、遮脸、改变年龄性别脸型体型）按提示去掉；名称重复就换名。--dry-run 先校验，再去掉 --dry-run 保存；结果未知时用同一 idempotency_key 重试。'] },
  'style-preset update': { examples: [{ description: '给自己的预设追加新版本；先 get 拿到当前 revision。', args: ['style-preset', 'update', 'sp_example', '--input-file', 'update.json'], input: { base_revision: 1, definition: { format: 1, name: '冷调夜景', summary: '冷蓝色调的夜景光线', dimension: 'lighting', applies_to: ['person', 'scene'], prompt: { en: 'Cool blue night lighting with soft cyan rim light.', zh: '冷蓝色的夜景光线，带柔和的青色轮廓光。' }, ui: { hint: '冷蓝色夜景光' } } } }], recovery: ['冲突（预设已被改过）：style-preset get 读最新版本，在它上面改。内置预设只读，先 style-preset copy。内容没变时不产生新版本。'] },
  'style-preset examples': { request_required: false, examples: [{ description: '列出人物类别的风格示例图，只读。', args: ['style-preset', 'examples', '--category', 'person'] }], recovery: ['没有示例图的预设不在列表里，页面上只显示文字；示例图由 style-preset set-example 设置。'] },
  'style-preset set-example': { examples: [{ description: '把试拍出的一张图设为“烛光”的人物示例图，并附上同一基准图；示例ID不是实际数据。', args: ['style-preset', 'set-example', 'builtin.lighting.candle', '--input-file', 'example.json'], input: { category: 'person', material_id: 'mat_styled_example', baseline_material_id: 'mat_baseline_example', model: 'Krea 2', width: 1080, height: 1920 } }], recovery: ['素材不是图片、已过期或不存在时以错误拒绝，换一张仍在保留期内的图；预设不适用这个类别或没有这个款式时按 fix 改。重复设置会替换旧示例，可以安全重试。'] },
  'style-preset copy': { examples: [{ description: '把内置预设复制成自己的；示例ID是内置预设。', args: ['style-preset', 'copy', 'builtin.lighting.soft-natural', '--name', '我的窗光'] }], recovery: ['复制得到的是自定义预设，用 style-preset update 改；名称重复就换 --name。', '美人痣、泪痣、面部亮片靠生成后编辑添加，不能复制（422）；直接选用内置预设。'] },
  'style-preset disable': { examples: [{ description: '停用一个预设；示例ID不是实际数据。', args: ['style-preset', 'disable', 'sp_example'] }], recovery: ['停用后新批次选它会被拒绝并写明已停用；已开始的批次不受影响。恢复用 style-preset enable。'] },
  'style-preset enable': { examples: [{ description: '重新启用预设；示例ID不是实际数据。', args: ['style-preset', 'enable', 'sp_example'] }], recovery: ['已归档的自定义预设用 style-preset restore。'] },
  'style-preset archive': { examples: [{ description: '归档自己的预设；示例ID不是实际数据。', args: ['style-preset', 'archive', 'sp_example'] }], recovery: ['归档可用 style-preset restore 恢复；内置预设用 disable。'] },
  'style-preset restore': { examples: [{ description: '恢复已归档的预设；示例ID不是实际数据。', args: ['style-preset', 'restore', 'sp_example'] }], recovery: ['名称已被别的预设占用时先给占用的改名。'] },
  'style-preset history': { examples: [{ description: '读取版本历史；示例ID不是实际数据。', args: ['style-preset', 'history', 'sp_example'] }], recovery: ['某一版的完整内容：style-preset get <preset_id> --revision <n>。'] },
  'style-preset draft': { examples: [{ description: '一句话起草；只返回草稿，不保存。', args: ['style-preset', 'draft', '--input-file', 'draft.json'], input: { description: '冷调胶片感的夜景，加一点雾', category: 'scene' } }], recovery: ['这个调用没有副作用，502（格式不对）或 503（模型不可用）都保留输入，可直接重试，或改为手写 definition 用 create。草稿 lint.errors 不为空时 savable 为 false：改掉后再 create（source 写 ai_draft）。'] },
  'style-preset stack-list': { request_required: false, examples: [{ description: '列出人物的常用组合。', args: ['style-preset', 'stack-list', '--category', 'person'] }], recovery: ['unavailable 不为空的组合里有预设已停用或不存在，套用前先改组合。'] },
  'style-preset stack-save': { examples: [{ description: '保存一个人物常用组合；示例ID是内置预设。', args: ['style-preset', 'stack-save', '--input-file', 'stack.json'], input: { name: '日常自然', category: 'person', items: [{ preset_id: 'builtin.skin.real-person' }, { preset_id: 'builtin.lighting.soft-natural' }] } }], recovery: ['冲突的组合被拒绝并写明去掉哪一个；同名组合带上它的 stack_id 覆盖。'] },
  'style-preset stack-delete': { examples: [{ description: '删除常用组合；示例ID不是实际数据。', args: ['style-preset', 'stack-delete', 'stack_example'] }], recovery: ['只删组合，不动预设；用 style-preset stack-list 查看 stack_id。'] },
  'asset-generation confirm-image': { examples: [{"description": "离线请求示例；示例ID不是实际数据。", "args": ["asset-generation", "confirm-image", "asset_example", "--input-file", "request.json"], "input": {"set_id": "assetset_example", "candidate_material_id": "matv2_example"}}], recovery: ['用资产目录或创建回执的真实ID；生成结果未知时先get读取原批次，不换键盲目重投。人工选定只能由用户页面执行。'] },
  'asset-generation delete': { examples: [{"description": "离线请求示例；示例ID不是实际数据。", "args": ["asset-generation", "delete", "asset_example"]}], recovery: ['用资产目录或创建回执的真实ID；生成结果未知时先get读取原批次，不换键盲目重投。人工选定只能由用户页面执行。'] },
  'asset-generation restore': { examples: [{"description": "离线请求示例；示例ID不是实际数据。", "args": ["asset-generation", "restore", "asset_example"]}], recovery: ['用资产目录或创建回执的真实ID；生成结果未知时先get读取原批次，不换键盲目重投。人工选定只能由用户页面执行。'] },
  'material-library catalog': { request_required: false, examples: [{ description: '读取统一资产中的歌手分类。', args: ['material-library','catalog','--input-file','query.json'], input: { category: 'singer', limit: 12 } }], recovery: ['已有档案保留原身份和引用；下一页增加 offset。deleted=true 查询回收站中的素材及档案。'] },
  'material-library list': { request_required: false, examples: [{ description: '读取第一批过程图片，不加载图片字节。', args: ['material-library', 'list', '--input-file', 'query.json'], input: { collection: 'materials', kind: 'image', offset: 0, limit: 24 } }], recovery: ['下一页把 offset 增加 limit；资产只读 collection=assets。原素材不因入选或分组而被删除。'] },
  'material-library packs': { request_required: false, examples: [{ description: '只读检索候选批次。', args: ['material-library', 'packs', '--input-file', 'query.json'], input: { search: '歌手候选', offset: 0, limit: 24 } }], recovery: ['用返回的 pack_id 作为 material-library list/gallery 的筛选条件查看包内原素材。'] },
  'material-library gallery': { request_required: false, examples: [{ description: '只读已选资产的轻量目录。', args: ['material-library', 'gallery', '--input-file', 'query.json'], input: { collection: 'assets' } }], recovery: ['该目录不携带图片或视频字节；要获取原件用 materials download <material_id> --out <文件>。'] },
  'material-library trash': { examples: [{ description: '把明确选中的素材移入回收站，保留原文件和引用。', args: ['material-library', 'trash', '--input-file', 'selection.json'], input: { material_ids: ['matv2_example'], deleted: true } }], recovery: ['用 list 或 catalog 的 deleted=true 读取回收站；恢复时传相同资源ID和 deleted=false。pack_ids 操作整包，不受页面类型筛选影响。批次生成中的档案会拒绝整批操作；等待完成。'] },
  'material-library create-pack': { examples: [{ description: '归类已有素材，不生成或复制文件。', args: ['material-library', 'create-pack', '--input-file', 'pack.json'], input: { name: '造型候选', material_ids: ['matv2_example'], idempotency_key: 'package-example-1' } }], recovery: ['未知响应保留原请求键和原内容重查；同键不能更改素材列表。素材已重新归类时使用新请求键。'] },
  'material-library select-assets': { examples: [{ description: '展示人工选择的请求结构；普通CLI不能代替页面批准。', args: ['material-library', 'select-assets', '--input-file', 'selection.json'], input: { material_ids: ['matv2_example'], selected: true } }], recovery: ['回到素材库由用户点击选入资产库；移出资产仅取消精选关系，不删除原文件。'] },
  'workflows register-public': {
    request_required: false, request_description: '使用 --region、--id、--name、--reason 四个必填开关；ID始终是字符串，不读取JSON请求体。',
    response_description: 'kind=public_workflow，definition_sha256是本次云图回读摘要；generation_submitted=false，登记不等于成功推理。',
    examples: [{ description: '登记公开工作流；ID须替换为实际公开ID。', args: ['workflows','register-public','--region','international','--id','1962513607676309506','--name','图片放大','--reason','选用公开放大路线'] }],
    recovery: ['登记失败时保留原注册表；核对区域和完整ID，不自动换站或提交生成。'],
  },
  'workflows build-binding': {
    request_required: true, request_description: 'JSON含region/workflow_id/binding_id/title/kind、ports（角色到node_id+field）与output（node_id/file_index）；image另给mode；保存另需proof_node_run_id。',
    examples: [{ description: '先预览真实节点映射，尚无证据也不启用绑定。', args: ['workflows','build-binding','--input-file','request.json','--dry-run'], input: { region: 'international', workflow_id: '1962513607676309506', binding_id: 'public-upscale', title: '图片放大', kind: 'image', mode: 'upscale', ports: { source: { node_id: 1, field: 'image' } }, output: { node_id: 2 } } }],
    recovery: ['示例节点只说明格式，必须替换为云图实际ID/字段。qualified=false不能保存；先完成真实运行再填proof_node_run_id，不能伪造任务ID或SHA。'],
  },
  'workflows inline-binding': {
    request_required: true, request_description: 'JSON含kind(image|video)、from_binding_id（源绑定，须有平台原件图）、region(cn|international|local)、binding_id、title；carrier_workflow_id可省（取登记表compiled_inline.carriers；region为local时没有载体，给了会被拒绝）；replacement_graph可选（修正后的API格式原件图：{节点ID:{class_type,inputs}}，成为新绑定的原件图；源绑定io_schema端口和视频geometry所绑节点须保留ID与class_type，被绑定的widget输入须仍在，其余节点可随意改换；预览、保存、probe_node、proof_node_run_id每一步都要带同一份）；dry_run默认true；保存用dry_run:false；proof_node_run_id提交资格；probe_node{project_id,input}在测试项目准备探测节点。',
    response_description: 'compile_plan是按目标（站点或本机）的资源改写、补全默认值和目录无法核验项；target写明目标，local时carrier_workflow_id为null；compile_problems非空表示原件图不能为该站编译（VALUE_NOT_IN_CATALOG的detail和suggestions列出站点目录里相近的可选项）；qualified仅在成功同站运行且编译无问题时为true；probe.steps写明资格化的三步；generation_submitted始终为false。',
    examples: [{ description: '先预览克隆到国内站的编译结果，不保存、不提交。', args: ['workflows','inline-binding','--input-file','request.json','--dry-run'], input: { kind: 'image', from_binding_id: 'krea2-generate', region: 'cn', binding_id: 'krea2-generate-cn-inline', title: 'Krea 2 文生图（国内站内联）' } },
      { description: '预览克隆到本机 ComfyUI 的编译结果（只读本机节点目录，不要载体；本机运行免费、不过付费闸门，资格运行不需要 --confirm）。', args: ['workflows','inline-binding','--input-file','request.json','--dry-run'], input: { kind: 'image', from_binding_id: 'vosr2-upscale-intl-inline-v1', region: 'local', binding_id: 'vosr2-upscale-local-inline-v1', title: 'VOSR2 超清（本机）' } }],
    recovery: ['compile_problems非空：按提示修正原件图（例如被下架的节点：用replacement_graph给出换过节点的图重新预览）或资源映射，不要换站重试；replacement_graph被拒（GRAPH_CONFLICT）时，错误里列出所有不兼容之处，改到源绑定的端口仍能找到各自的节点为止；载体未登记或compiled_inline.enabled未开：由运维在登记表里配置，不在这里绕过。资格只能来自本库成功的内联运行（proof_node_run_id），不能伪造任务ID；节点在测试项目准备后按 acp paid quote、acp graph job-submit 的付费闸门提交，unknown 只对账不重投。'],
  },
  'tasks list': {
    request_required: false,
    response_description: '顶层数组，每项为 TaskView：task_handle、pipeline、tier、status、run_id、时间戳和 error。后续 status/events 使用 task_handle，inspect 使用非空 run_id。',
  },
  ...SYSTEM_COMMON_HELP,
  ...LEASE_COMMON_HELP,
  'uploads create': {
    request_description: '必填 type_id、mime_type、sha256（实际文件的 64 位小写十六进制 SHA-256）、size_bytes（实际字节数，1..2 GiB）；可选 project_id、retention_class、name、source。创建后保存 upload_id。',
    request_required: true,
    recovery: ['这里只创建新会话，不会按 SHA 自动找回已有会话。需要续传时使用此前保存的 upload_id，先运行 uploads get。', '已有本地完整文件时也可用 materials-v2 upload，由客户端计算哈希并分片。'],
  },
  'uploads get': {
    response_description: 'offset 是服务端已持久化字节数。complete=true 时 material_id 是已登记素材；complete=false 时按 offset 继续原会话。',
  },
  'uploads append': {
    request_description: '不读取 JSON；--file 是非空二进制分片（最多 8 MiB），--offset 必须等于 uploads get 返回的当前字节位置。', request_required: false,
    recovery: ['超时或偏移冲突后先运行 uploads get <upload_id>。按最新 offset 从原文件准备剩余分片；不要重放旧分片或新建会话代替对账。'],
  },
  'uploads complete': {
    response_description: '输出完整 MaterialDescriptor，不是上传会话状态；保存 material_id 供下游使用。对已完成的原会话再次调用会返回已登记素材。',
    recovery: ['文件尚未收齐时用 uploads get 读取 offset，再续传；SHA 不符时核对原文件及声明，不伪造新的 SHA 来接受错误内容。'],
  },
  'uploads delete': {
    request_required: false,
    response_description: 'CLI 返回 {deleted:true,upload_id}；只删除会话分片和清单，不撤销已完成的素材登记。',
  },
  ...AGENT_COMMON_HELP,

  'workflows cloud-readback': {
    request_description: '必填 region（cn/international）和 cloud_workflow_id；必须是该区域已核验的自有工作流。', request_required: true,
    examples: [bodyExample('查询已登记云图；工作流编号替换为自己的真实编号。', ['workflows', 'cloud-readback'], { region: 'cn', cloud_workflow_id: '1234567890123456789' })],
    recovery: ['核对所有权、图摘要和 missing_nodes 后固定执行节点；此回读不自动批准费用、切换区域或提交生成。'],
  },


  'capabilities workflows': {
    request_description: 'JSON 过滤对象，可含 task_type、edit_scene、model、capability_id；省略或 {} 表示无过滤。过滤参数放在 JSON 内，不作为 CLI 开关。', request_required: false,
    examples: [bodyExample('查找 Qwen 2.1 图像编辑逻辑工作流。', ['capabilities', 'workflows'], { task_type: 'image_edit', model: 'qwen-2.1' })],
  },
  'capabilities execution-options': {
    request_description: '可省略 JSON；可传 backend_id（comfyui/runninghub/system）、backend（local/cloud/system）或显式绑定选择。workflow_id 来自 capabilities workflows/list。', request_required: false,
    examples: [bodyExample('查看 krea2_turbo_t2i_i2i 的本地执行绑定；目录存在不代表真实环境就绪。', ['capabilities', 'execution-options', 'krea2_turbo_t2i_i2i'], { backend_id: 'comfyui' })],
    response_description: 'preview_only=true；检查 bindings[].ready/reasons、selected_binding_id、selection_required 和 errors，不把选中绑定当作已提交任务。',
  },
  'speech transcribe': {
    request_description: 'source_material_id 必填；建议固定 request_id。options 可设置 language/context/hotwords/channel 等；该入口强制 generate_srt=false。', request_required: true,
    examples: [bodyExample('转写已有音视频；project_id 与 matv2_example 必须替换为真实 ID。', ['speech', 'transcribe', 'project_id'], speechInput('transcribe-001'))],
    response_description: '返回 transcription_id、result 与 outputs 中的素材 ID；result.requires_review/warnings 是质量观察，执行成功不代表时码已获人工确认。',
    recovery: speechRecovery,
  },
  'speech subtitles': {
    request_description: '与 speech transcribe 使用相同请求结构，但本入口强制 generate_srt=true；同一 request_id 不能跨转写/字幕两种参数身份复用。', request_required: true,
    examples: [bodyExample('为已有音视频生成 SRT；使用本次字幕请求自己的 request_id。', ['speech', 'subtitles', 'project_id'], speechInput('subtitles-001'))],
    response_description: '返回 result.srt、cue_count 和 outputs.srt_material_id；timing_precision=vad_segment，仍须检查实际字幕时机。',
    recovery: speechRecovery,
  },
  'speech get': {
    response_description: '仅返回成功转写的完整 R2T2TranscriptionResponse；不存在返回 TASK_NOT_FOUND，运行中或失败返回 RUNTIME_BUSY，不是通用任务状态列表。',
  },
  'speech cpu-binding': {
    response_description: '返回worker_gpu_layers=0、source_pins和model_files。CPU转写请求的execution.binding_sha256绑定此响应完整JSON；它只说明本机文件指纹，不证明实际识别成功。',
  },
  'speech import-workflow': {
    request_description: '必填 builtin_workflow_id，允许 r2t2_transcribe_audio/r2t2_transcribe_video/r2t2_subtitle_audio/r2t2_subtitle_video。', request_required: true,
    examples: [bodyExample('向已存在项目导入内置音频转写工作流，不执行转写。', ['speech', 'import-workflow', 'project_id'], { builtin_workflow_id: 'r2t2_transcribe_audio' })],
    response_description: '输出 WorkflowLibraryDetail；同文档与 IO 契约已存在时复用该工作流，保留返回的 workflow_id/revision。',
  },
  'subjects create': {
    request_description: '必填 name 与 kind（person/animal/object）；可加 material_ids、cover_material_id、voice_material_id、traits、description。素材 ID 应先从素材库读取。', request_required: true,
    examples: [bodyExample('创建尚未附加参考图的主体记录；不生成角色图片。', ['subjects', 'create'], { name: '角色 A', kind: 'person', material_ids: [] })],
    recovery: ['保存返回的 subject_id 和 version；后续更改用 subjects update，历史版本用 subjects versions/version-get。'],
  },
  'subjects update': {
    request_description: 'UpdateSubjectInput 的部分字段补丁，全部字段可省略；建议显式提供变化项，未提供字段保持原值。name/kind/参考素材和特征字段均在内联 Schema 中。', request_required: false,
    examples: [bodyExample('修改既有主体的文字描述，保留其其他字段。', ['subjects', 'update', 'subject_id'], { description: '角色 A 的当前设定说明' })],
  },
  'subjects version-get': {
    request_description: '不读取 JSON；version 是 subjects versions 返回的安全正整数，主体 ID 与版本号是两个位置参数。', request_required: false,
  },
  'subjects delete': {
    response_description: 'CLI 输出 {deleted:true,subject_id}；不是服务端 {ok:true,deleted:<id>}。',
  },
  'subjects restore': {
    response_description: 'CLI 输出 {restored:true,subject_id}；不是服务端 {ok:true,restored:<id>}。恢复后用 subjects get 读主体。',
  },

  'canvas save': {
    request_description: '可包含 expected_view_revision、positions、collapsed、workflow、layout_mode、workflow_views、edge_style、avoid_nodes；{} 合法。layout_mode 支持 balanced（默认、16:9横屏优先）、horizontal、vertical、modules、compact；不传 positions 时自动重新布局，内部工作流可用 workflow_views[workflow_id] 指定模式。edge_style 为 orthogonal/rounded（默认）/bezier/straight；avoid_nodes 默认为true，false允许穿过节点；只改走线不改变坐标。提供修订检查和实际变更字段，避免误把执行图 JSON 当作视图。', request_required: false,
    examples: [bodyExample('在刚读取的视图版本上更新一个已有节点位置；修订和节点 ID 需替换为实际值。', ['canvas', 'save', 'project_id'], { expected_view_revision: 3, positions: { node_1: { x: 120, y: 80 } } }), bodyExample('按横向流程重新布局；先读取真实 view_revision。', ['canvas', 'save', 'project_id'], { expected_view_revision: 3, layout_mode: 'horizontal' })],
    recovery: canvasRevisionRecovery,
  },
  'canvas positions-save': {
    request_description: '必填 positions（按真实节点 ID 索引的位置对象），可选 expected_view_revision；该入口不接收 collapsed/workflow 字段。', request_required: true,
    examples: [bodyExample('保存已有节点位置；view_revision=3 和 node_1 仅为示例。', ['canvas', 'positions-save', 'project_id'], { expected_view_revision: 3, positions: { node_1: { x: 120, y: 80 } } })],
    response_description: '返回 revision、view_revision 和数字 saved（保存的位置数量），saved 不是布尔值。',
    recovery: canvasRevisionRecovery,
  },
  'canvas workflow-get': {
    response_description: '返回独立工作流 revision、完整 doc 与 source（document/legacy/empty）。历史修订通过 --revision 查询；无已保存文档时当前 revision 可为 0。',
  },
  'canvas workflow-save': {
    request_description: '必填 {expected_revision:<workflow-get 的 revision>,doc:<已读取并修改的完整工作流对象>}；doc 为整体替换，不是 JSON Patch。不要用 view_revision 或空 doc 代替原文档。', request_required: true,
    recovery: ['先 canvas workflow-get 取得完整 doc 和 revision，保留未修改字段后提交。GRAPH_CONFLICT 时重新读取并合并，不能仅把版本数字加一。'],
  },
  'node-runs list': {
    request_description: '不读取 JSON；project_id 必填，--node-id 可选。', request_required: false,
    response_description: '不带 --node-id：{runs:[{node_run_id,node_id,node_title,status,created_at,finished_at,graph_revision,inputs,outputs,error,gate_decision}]}；带 --node-id：{runs:[{node_run_id,created_at,outputs,selected}]}。两种封装的行字段不同，按实际参数选择 Schema 分支。',
    examples: [
      { description: '查看整个项目的节点执行历史。', args: ['node-runs', 'list', 'project_id'] },
      { description: '查看一个节点可选择的历史输出。', args: ['node-runs', 'list', 'project_id', '--node-id', 'node_id'] },
    ],
  },


  'migration legacy-copy': {
    request_description: '必填 source_revision、preview_token、confirmed:true，可选 copy_name。revision/token 必须来自该源项目刚取得的 legacy-preview，不能沿用别的项目或旧预览。', request_required: true,
    recovery: ['先 migration legacy-preview <source_project_id> 检查变更和警告，再填请求。成功后保存 copy_project_id。', '网络结果未知时先查询 projects list 并检查候选副本的 migration legacy-status；copy 不保证重复创建幂等，不能直接再运行一次。'],
  },
  'migration legacy-status': {
    request_description: '不读取 JSON；传迁移副本的 project_id。源项目 ID 或没有迁移记录的项目会返回 null。', request_required: false,
    response_description: '返回 source_project_id/source_revision/legacy_revision/converted_revision/rolled_back_revision，或 null。',
  },
  'migration legacy-rollback': {
    request_description: '传迁移副本 project_id，JSON 必填 base_revision 与 confirmed:true。副本须仍处于原 converted_revision 且未回退；已有修改时拒绝回退。', request_required: true,
    recovery: ['先 graph get <copy_project_id> 和 migration legacy-status <copy_project_id> 对齐当前/转换修订。遇到 GRAPH_CONFLICT 保留当前副本，先保存或导出修改，不强制重置版本。'],
  },
  'migration canonical-copy': {
    request_description: '必填 source_revision、preview_token、confirmed:true、backend_locations；后者可含 local:"comfyui"、cloud:"runninghub"。revision/token 来自该源项目最新 canonical-preview。', request_required: true,
    recovery: ['先 migration canonical-preview <source_project_id>，确认 ready_for_copy 与 blocking_issues，再按实际后端映射填写请求。', '成功后保存 copy_project_id；结果未知先查项目与副本回执，不直接重复创建。'],
  },
};
