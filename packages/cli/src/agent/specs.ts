import type { CommandSpec, Effect } from '../command-spec.ts';
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
type DomainSpec = (usage: string, description: string, effect?: Effect, extra?: Partial<CommandSpec>) => CommandSpec;
type ObjectSpec = (value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>) => CommandSpec;

export function agentRunSpecs(spec: DomainSpec): Record<string,CommandSpec> {
  return {
  'agent start': spec('agent start --input-file <agent-run.json>', '创建并运行受约束图 Agent 的确定性预览；按项目与 goal 幂等，real-only 模式下 Runtime 拒绝此预览执行器', 'runtime_write', { input_schema: 'StartAgentRunInput', output_schema: 'AgentRunView' }),
  'agent get': spec('agent get <agent_run_id>', '读取图 Agent 运行的阶段、预算和暂停状态', 'read', { positional: pos('agent_run_id'), output_schema: 'AgentRunView' }),
  'agent decisions': spec('agent decisions <agent_run_id>', '列出图 Agent 的决定记录数组，元素为 AgentDecisionRecord', 'read', { positional: pos('agent_run_id') }),
  'agent node-states': spec('agent node-states <agent_run_id>', '读取图 Agent 关联的节点执行状态', 'read', { positional: pos('agent_run_id'), output_schema: 'AgentNodeStatesResponse' }),
  'agent list': spec('agent list <project_id>', '列出指定项目的图 Agent 运行数组，元素为 AgentRunView', 'read', { positional: pos('project_id') }),
  };
}

export function agentSessionSpecs(spec: DomainSpec): Record<string,CommandSpec> {
  return {
  'agent-session create': spec('agent-session create --input-file <session.json>', '为项目创建 Agent 会话；CLI 输入 {project_id,title?}', 'runtime_write', { input_schema: 'AgentCreateSessionInput', output_schema: 'AgentSession' }),
  'agent-session step': spec('agent-session step <session_id> --input-file <message.json>', '推进 Agent 会话并等待回应，可能调用模型、执行 Skill 和写图；CLI 只转发 {text,refs?}，text 必填，不接受 SDK 的 content/role/context 作为替代；未知结果先查原会话，不自动重复step', 'paid', { positional: pos('session_id'), input_schema: 'AgentSessionStepInput', output_schema: 'AgentHttpStepResponse', mode: 'job' }),
  'agent-session get': spec('agent-session get <session_id>', '读取 Agent 会话及其当前图修订和执行模式', 'read', { positional: pos('session_id'), output_schema: 'AgentSession' }),
  'agent-session messages': spec('agent-session messages <session_id>', '读取 Agent 会话消息历史及引用', 'read', { positional: pos('session_id'), output_schema: 'AgentSessionMessagesResponse' }),
  };
}

export function agentSkillListSpecs(spec: ObjectSpec): Record<string,CommandSpec> {
  return {
  'skills list': spec({ usage: 'skills list', description: '读取 Runtime 持久化的 Skill 配置列表，输出 {skills:[...]}。', effect: 'read', output_schema: 'SkillsResponse' }),
  };
}

export function agentSkillSpecs(spec: ObjectSpec): Record<string,CommandSpec> {
  return {
  'skills get': spec({ usage: 'skills get <skill_id>', description: '读取一个 Skill 的配置、能力与路由规则，输出 {skill:...}；不执行该 Skill。', effect: 'read', positional: pos('skill_id'), output_schema: 'SkillResponse' }),
  'skills instructions': spec({ usage: 'skills instructions <skill_id> [--input-file <context.json>]', description: '按能力和创作上下文只读加载当前 Skill 规范、相关引用及来源 SHA；同时返回配置和正文指纹，不代表执行资格，不调用模型。', effect: 'read', positional: pos('skill_id'), input_schema: 'SkillInstructionsInput', output_schema: 'SkillInstructionsResponse' }),
  'skills route': spec({ usage: 'skills route <skill_id> --input-file <context.json>', description: '根据 SkillRouteContext 只读预览候选工作流排序与阻塞原因；不创建任务或执行模型。', effect: 'read', positional: pos('skill_id'), input_schema: 'SkillRouteContext', output_schema: 'SkillRouteResult' }),
  'skills create': spec({ usage: 'skills create --input-file <skill.json>', description: '创建 Runtime Skill 配置，输入为 CreativeSkill 去掉 updated_at（由服务端填写）；校验能力/路由引用，已有 skill_id 拒绝。', effect: 'runtime_write', output_schema: 'SkillResponse' }),
  'skills update': spec({ usage: 'skills update <skill_id> --input-file <patch.json>', description: '更新指定 Runtime Skill，输入为 CreativeSkill 的部分字段；服务端合并后验证路由并刷新 updated_at，不修改磁盘 SKILL.md。内置技能只能启用或停用（用 skills enable / disable），改内容被拒绝，要改先 skills copy 另存副本', effect: 'runtime_write', positional: pos('skill_id'), output_schema: 'SkillResponse' }),
  'skills copy': spec({ usage: 'skills copy <skill_id> [--input-file <copy.json>]', description: '把一个技能另存为自定义副本（内置技能不能直接改，要改先另存）：副本沿用原定义，copy_of 指向它来自的内置技能；副本启用后，同一斜杠命令由副本回答，内置技能保持原样可随时恢复。可选输入 SkillCopyInput（skill_id、slash_cmd、slash_aliases、name，全可省略；省略 skill_id 时取 custom-<原 id>）；改副本内容用 skills update', effect: 'runtime_write', positional: pos('skill_id'), input_schema: 'SkillCopyInput', output_schema: 'SkillResponse' }),
  'skills restore-default': spec({ usage: 'skills restore-default <skill_id>', description: '把内置技能恢复为平台自带的默认定义（保留它当前的启用/停用状态）；只对内置技能有效，自定义技能和副本被拒绝（说明改为删除副本）。不影响已另存的副本', effect: 'runtime_write', positional: pos('skill_id'), output_schema: 'SkillResponse' }),
  'skills enable': spec({ usage: 'skills enable <skill_id>', description: '启用一个技能（内置技能也可以）并返回 {skill:...}；停用的内置技能不会响应斜杠命令', effect: 'runtime_write', positional: pos('skill_id'), output_schema: 'SkillResponse' }),
  'skills disable': spec({ usage: 'skills disable <skill_id>', description: '停用一个技能（内置技能也可以）并返回 {skill:...}；停用后它不再响应斜杠命令，配置保留，随时可用 skills enable 启用', effect: 'runtime_write', positional: pos('skill_id'), output_schema: 'SkillResponse' }),
  'skills delete': spec({ usage: 'skills delete <skill_id>', description: '删除指定 Runtime Skill 配置并返回 {ok:true}；不删除仓库中的 Skill 文件。内置技能不能删除；删除一个副本只删副本，同一斜杠命令回到原来的内置技能', effect: 'runtime_write', positional: pos('skill_id'), output_schema: 'HttpOkResponse' }),
  };
}

export function agentBindingSpecs(spec: ObjectSpec): Record<string,CommandSpec> {
  return {
  'agent-bindings get': spec({ usage: 'agent-bindings get', description: '读取 Runtime 的 Agent 角色绑定，输出 {bindings:[...]}；绑定表为空时会持久化默认绑定，不启动 Agent。', effect: 'runtime_write', output_schema: 'AgentBindingsResponse' }),
  'agent-bindings update': spec({ usage: 'agent-bindings update --input-file <bindings.json>', description: '以 {bindings:[...]} 更新 Runtime Agent 角色绑定，返回已保存绑定；不启动 Agent 会话或模型任务。', effect: 'runtime_write', input_schema: 'UpdateAgentBindingsInput', output_schema: 'AgentBindingsResponse' }),
  };
}

export function agentOperationSpecs(spec: ObjectSpec, WORKBENCH_EXITS: Record<string,string>): Record<string,CommandSpec> {
  return {
  'skills operations': spec({ usage: 'skills operations <skill_id>', description: '只读查询Skill关联能力、共享操作及配方入口；映射不代表后端资格或用户批准', effect: 'read', stdin_mode: 'explicit', positional: pos('skill_id'), output_schema: 'SkillOperationLinks', exit_codes: WORKBENCH_EXITS }),
  };
}
