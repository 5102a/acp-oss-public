import * as Contract from '@acp/contract/agent';
import { CreativeSkill } from '@acp/contract/agent';
import type { z } from 'zod';
import type { GeneralHelpNote } from '../general-help-types.ts';

type DomainHelpExample = NonNullable<GeneralHelpNote['examples']>[number];
const example = (description: string, args: string[], input?: Record<string, unknown>): DomainHelpExample => ({ description, args, ...(input ? { input } : {}) });
const bodies = (args: string[], input: Record<string, unknown>, description = '把 input 保存为 request.json，替换示例 ID 后运行；此处只展示，不会执行'): DomainHelpExample[] => [example(description, [...args, '--input-file', 'request.json'], input)];
const read = (args: string[]): DomainHelpExample[] => [example('替换示例 ID 后读取现有状态，不创建任务', args)];

const bodyExample = (description: string, args: string[], input: unknown): NonNullable<GeneralHelpNote['examples']>[number] => ({
  description, args: [...args, '--input-file', 'request.json'], input,
});
export const AGENT_DOMAIN_REQUEST_SCHEMAS: Record<string,z.ZodTypeAny> = {
  'agent-session step': Contract.AgentSessionStepInput,
};

export const AGENT_DOMAIN_RESPONSE_SCHEMAS: Record<string,z.ZodTypeAny> = {
  'agent decisions': Contract.AgentDecisionRecord.array(),
  'agent list': Contract.AgentRunView.array(),
};

export const AGENT_DOMAIN_HELP: Record<string,GeneralHelpNote> = {
  'agent-session step': {
    request_required: true,
    request_description: 'JSON必填非空text，可选refs数组。refs按ref_type分支：node需surface(graph|workflow)、workflow_id(string|null)、node_id、label、kind；material需material_id、label、kind；agent需role、label、blurb；subject需subject_id、label、kind。CLI仅向SDK转发text/refs，content、role和context不是此CLI的输入接口。',
    response_description: '返回session_id、reply_text、status、proposed_patches、dispatched_tasks、decisions及可选updated_graph_revision/project_id。proposed_patches是建议列表；是否写图须核对updated_graph_revision及当前图，不能仅凭回复文字认定已执行。',
    recovery: ['本命令没有请求幂等键。超时或断线先运行 agent-session messages <session_id>、agent-session get <session_id>，核对消息及图修订。', '不要自动重复step：重复消息可能再次调用模型、执行Skill或写图；确定上一步结果后再决定下一条消息。'],
    examples: bodies(['agent-session', 'step', 'session_example'], { text: '分析这张参考图，列出适合当前项目的造型建议。', refs: [{ ref_type: 'material', material_id: 'material_example', label: '角色参考图', kind: 'image' }] }),
  },
  'agent decisions': { response_description: '裸AgentDecisionRecord数组，记录input_facts、chosen_strategy、patch、result及budget_impact；记录的是Agent决定，不能视为用户批准。', examples: read(['agent', 'decisions', 'agent_example']) },
  'agent list': { response_description: '裸AgentRunView数组，含agent_run_id、phase、status、预算及暂停原因；这是图Agent运行列表，不是Agent会话列表。', examples: read(['agent', 'list', 'project_example']) },
  'agent-session create': { recovery: ['本CLI没有创建幂等键；保留返回session_id。创建结果未知时从项目界面或已有日志查明会话，避免直接重复创建。'] },
};

export const AGENT_COMMON_REQUEST_SCHEMAS: Record<string,z.ZodTypeAny> = {
  'skills create': CreativeSkill.omit({ updated_at: true }),
  'skills update': CreativeSkill.partial(),
};

export const AGENT_COMMON_HELP: Record<string,GeneralHelpNote> = {
  'skills route': {
    request_description: 'capability_id 必填，应来自 capabilities list 且属于所选 Skill；reference_count 包含源图/首帧。backend 是兼容字段，不据此切换逻辑工作流执行后端。',
    request_required: true,
    examples: [bodyExample('为已存在的 image-edit-forge 预览文生图路由；能力与 Skill 以当前目录为准。', ['skills', 'route', 'image-edit-forge'], { capability_id: 'image.text_to_image', reference_count: 0 })],
    recovery: ['路由候选不证明执行环境就绪；确定 workflow_id 后使用 capabilities execution-options 检查其执行绑定。'],
  },
  'skills instructions': {
    request_description: '可省略 JSON；capability_id 必须属于当前 Skill。scene/user_text 只用于选择按需规范，h3_mode/h3_prompt_format 控制 H3 规范格式，不发起生成。', request_required: false,
    examples: [bodyExample('加载当前图片 Skill 的文生图规范及来源指纹。', ['skills', 'instructions', 'image-edit-forge'], { capability_id: 'image.text_to_image' })],
    recovery: ['文档不存在或越界时修复该 Skill 的 source_ref；不要用旧哈希声明当前文件可用。自定义模板的 sources 为空，正文和配置仍有独立指纹。'],
  },
  'skills create': {
    request_description: '必填 skill_id、slash_cmd、name、category。category 为 image/video/drama/style/text/delivery/system/audio/tool；其他默认字段见内联 Schema。禁止传 updated_at，由服务端填写。',
    request_required: true,
    examples: [bodyExample('最小自定义工具 Skill 配置；创建前确认 example-tool 未被占用。', ['skills', 'create'], { skill_id: 'example-tool', slash_cmd: 'example-tool', name: '示例工具', category: 'tool' })],
    recovery: ['遇到已有 skill_id 先 skills get；修改既有配置使用 skills update，不重复 create。'],
  },
  'skills copy': {
    request_description: '可省略 JSON，缺省等价 {}：skill_id（副本的 ID，省略取 custom-<原 ID>）、slash_cmd / slash_aliases（省略沿用原技能的斜杠命令：启用后由副本回答，内置技能保持原样）、name（省略加「（副本）」）。副本的内容用 skills update 改。', request_required: false,
    examples: [bodyExample('把内置技能另存为自定义副本并换一个名字；替换为实际 skill_id。', ['skills', 'copy', 'image-edit-forge'], { skill_id: 'my-image-edit', name: '我的修图' })],
    recovery: ['副本已存在（skill_id 冲突）时换一个 ID 或不传让平台取名；不确定时先 skills list 看有没有 copy_of 指向原技能的副本。'],
  },
  'skills update': {
    request_description: 'CreativeSkill 的部分字段补丁；全部字段均可省略，缺省请求等价 {}。建议显式提供本次要改的字段；skill_id 由位置参数确定，updated_at 由服务端刷新。',
    request_required: false,
    examples: [bodyExample('禁用已存在的示例工具；替换为实际 skill_id。', ['skills', 'update', 'example-tool'], { enabled: false })],
    recovery: ['先 skills get 保存现有配置，提交后再次 get 核对变更；这里修改 Runtime 配置，不改磁盘 SKILL.md。'],
  },
  'agent-bindings get': {
    response_description: '返回 {bindings:[...]}。当前实现若绑定表为空，会首次持久化默认绑定再返回；此初始化行为不同于已有数据时的普通读取，不启动 Agent 或模型任务。',
  },
  'agent-bindings update': {
    request_description: '必填 {bindings:[...]}，不能将顶层数组直接交给此 CLI。每项必填 role、omp_agent、label；按 role 更新/插入，不删除未列出的角色。', request_required: true,
    examples: [bodyExample('更新一个已配置的 OMP 审查角色；example-reviewer 需替换为真实 Agent 名。', ['agent-bindings', 'update'], { bindings: [{ role: 'reviewer', omp_agent: 'example-reviewer', label: '审查员' }] })],
    recovery: ['先 agent-bindings get，再提交本次需要变化的角色；提交后再 get 核对。不以空 bindings 数组表达删除全部绑定。'],
  },
};
