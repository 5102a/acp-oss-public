import { ERROR_EXIT_CODES as errors } from './exit-codes.ts';
import { systemHealthSpecs } from './system/specs.ts';
import { agentSkillListSpecs, agentSkillSpecs, agentBindingSpecs } from './agent/specs.ts';
import { taskCommonSpecs } from './tasks/specs.ts';
import { workflowCommonSpecs } from './workflows/specs.ts';
import { leaseCommonSpecs } from './leases/specs.ts';
import { assetsCommonSpecs } from './assets/specs.ts';
import type { CommandSpec, FlagSpec } from './command-spec.ts';

// Metadata only. Keep this module independent of the registry/handlers so the
// command-spec -> general-common-specs import cannot create a runtime cycle.
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
const int = (description: string, required = false): FlagSpec => ({ type: 'int', description, ...(required ? { required } : {}) });

const ex = (ok = '命令执行成功；业务状态以 JSON 内容为准'): Record<string, string> => ({ '0': ok, ...errors });
const spec = (value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>): CommandSpec => ({
  flags: {}, positional: pos(), mode: 'sync', resumable: false, dry_run: false, exit_codes: ex(), ...value,
});

/** Contracts for the general COMMON_COMMANDS handlers, verified against SDK responses. */
export const GENERAL_COMMON_SPECS: Record<string, CommandSpec> = {
  // No named TaskView[] contract exists. Do not advertise the single-row TaskView.
  ...taskCommonSpecs(spec),
  ...systemHealthSpecs(spec),
  ...leaseCommonSpecs(spec, ex),

  ...assetsCommonSpecs(errors),
  ...agentSkillListSpecs(spec),
  ...workflowCommonSpecs(errors),
  ...agentSkillSpecs(spec),

  // These handlers wait for real local R2T2 inference and material registration.
  // A completed request_id is reusable, but interrupted execution is not resumed.
  'speech transcribe': spec({ usage: 'speech transcribe <project_id> --input-file <request.json>', description: '对 source_material_id 执行本地 R2T2 转写并登记文本/转写素材，前台等待结果；可传 request_id 与 options。相同已完成 request_id 复用结果，运行中、未知或失败记录拒绝重提；不支持中断续跑。', effect: 'external_model', positional: pos('project_id'), input_schema: 'R2T2TranscriptionRequest', output_schema: 'R2T2TranscriptionResponse', mode: 'job' }),
  'speech subtitles': spec({ usage: 'speech subtitles <project_id> --input-file <request.json>', description: '对已有音视频执行本地 R2T2 转写并生成 SRT，前台等待并登记结果素材；强制 generate_srt=true。相同已完成 request_id 复用结果，其余已有状态拒绝重提；VAD 时码仍需审查，不支持中断续跑。', effect: 'external_model', positional: pos('project_id'), input_schema: 'R2T2TranscriptionRequest', output_schema: 'R2T2TranscriptionResponse', mode: 'job' }),
  'speech cancel': spec({ usage: 'speech cancel <project_id> <transcription_id>', description: '停止当前 Runtime 的原本地转写，等待执行退出；保留原请求和产物，不重新识别。已结束任务保持原结果。', effect: 'runtime_write', positional: pos('project_id', 'transcription_id'), output_schema: 'HttpOkResponse' }),
  'speech get': spec({ usage: 'speech get <project_id> <transcription_id>', description: '读取本项目已完成转写的结果和输出素材 ID；未完成或失败记录返回 RUNTIME_BUSY，不会发起新的转写。', effect: 'read', positional: pos('project_id', 'transcription_id'), output_schema: 'R2T2TranscriptionResponse' }),
  'speech cpu-binding': spec({ usage: 'speech cpu-binding <project_id>', description: '读取目标Runtime的固定CPU转写工具与模型指纹，不执行识别。缺文件或绑定不可核验时拒绝；响应不是实际转写成功证明。', effect: 'read', positional: pos('project_id'), output_schema: 'R2T2CpuBinding' }),
  'speech import-workflow': spec({ usage: 'speech import-workflow <project_id> --input-file <request.json>', description: '按 builtin_workflow_id 导入内置 R2T2 音频/视频转写或字幕工作流到项目库；同文档和 IO 契约已存在时复用，不执行模型。', effect: 'runtime_write', positional: pos('project_id'), input_schema: 'R2T2ImportWorkflowRequest', output_schema: 'WorkflowLibraryDetail' }),

  ...agentBindingSpecs(spec),

  'migration legacy-preview': spec({ usage: 'migration legacy-preview <project_id>', description: '只读预览旧图节点与连线转换，返回 source_revision、preview_token、变更与警告；不创建副本。', effect: 'read', positional: pos('project_id'), output_schema: 'LegacyGraphMigrationPreviewResponse' }),
  'migration legacy-status': spec({ usage: 'migration legacy-status <project_id>', description: '读取项目的 legacy 迁移副本状态；不存在迁移记录时返回 null，退出 0 不代表已经迁移。', effect: 'read', positional: pos('project_id'), output_schema: 'LegacyGraphMigrationStatusResponse' }),
  'migration legacy-copy': spec({ usage: 'migration legacy-copy <project_id> --input-file <request.json>', description: '按当前 source_revision、preview_token 和 confirmed:true 创建 legacy 图迁移项目副本，同时复制相关素材、绑定和工作流；预览失效拒绝，重复执行不声明幂等。', effect: 'runtime_write', positional: pos('project_id'), input_schema: 'LegacyGraphMigrationCopyInput', output_schema: 'LegacyGraphMigrationCopyResponse' }),
  'migration legacy-rollback': spec({ usage: 'migration legacy-rollback <project_id> --input-file <request.json>', description: '将指定迁移副本的图恢复到 legacy 状态；输入当前 base_revision 与 confirmed，修订或副本身份不符拒绝。', effect: 'runtime_write', positional: pos('project_id'), input_schema: 'LegacyGraphMigrationRollbackInput', output_schema: 'LegacyGraphMigrationRollbackResponse' }),
  'migration canonical-preview': spec({ usage: 'migration canonical-preview <project_id>', description: '只读预览 canonical 图迁移，输出端口变化、阻塞问题、source_revision 和 preview_token；此 CLI 入口使用默认后端映射，不接受映射参数。', effect: 'read', positional: pos('project_id'), output_schema: 'CanonicalMigrationPreviewResponse' }),
  'migration canonical-copy': spec({ usage: 'migration canonical-copy <project_id> --input-file <request.json>', description: '按预览 revision/token、confirmed:true 和 backend_locations 创建 canonical 图项目副本，复制相关素材与工作流；不在原项目就地迁移或执行生成。', effect: 'runtime_write', positional: pos('project_id'), input_schema: 'CanonicalMigrationCopyInput', output_schema: 'CanonicalMigrationCopyResult' }),
};
