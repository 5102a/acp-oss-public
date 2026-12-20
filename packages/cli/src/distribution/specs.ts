import type { CommandSpec, Effect, FlagSpec } from '../command-spec.ts';

const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string): FlagSpec => ({ type: 'string', description });

export function distributionSpecs(exits: Record<string, string>): Record<string, CommandSpec> {
  const spec = (usage: string, description: string, effect: Effect = 'read', extra: Partial<CommandSpec> = {}): CommandSpec => ({
    usage, description, effect, flags: {}, positional: pos(), mode: 'sync', resumable: false, dry_run: false, exit_codes: exits, ...extra,
  });
  return {
  'release-eval standards':spec('release-eval standards','读取五类内容和三类入口的独立准出固定条件','read',{output_schema:'ReleaseStandards'}),
  'release-eval start':spec('release-eval start --input-file <delivery.json>','生产完成后冻结成品和发布版本，完整解码并生成独立评审任务；幂等键相同只续跑，无上传/发布/云端调用','runtime_write',{input_schema:'ReleaseDelivery',output_schema:'ReleaseReport',mode:'job'}),
  'release-eval prepare':spec('release-eval prepare <candidate_id>','续跑冻结版本技术准备，不重新生产、不覆盖报告','runtime_write',{positional:pos('candidate_id'),output_schema:'ReleaseReport',mode:'job'}),
  'release-eval get':spec('release-eval get <candidate_id>','读取独立双轴报告、原始结论、证据和来源回执','read',{positional:pos('candidate_id'),output_schema:'ReleaseReport'}),
  'release-eval list':spec('release-eval list [--work-title <作品名>] [--limit <数量>] [--offset <偏移>]','分页读取成品准出报告摘要','read',{flags:{'work-title':str('作品名精确匹配'),limit:str('默认50，最多100'),offset:str('默认0')},output_schema:'ReleaseList'}),
  'release-eval packet':spec('release-eval packet <candidate_id> <assignment_id>','读取无生产提示词、旧评分和偏好的独立评审任务包','read',{positional:pos('candidate_id','assignment_id'),output_schema:'ReleaseReviewPacket'}),
  'release-eval observations':spec('release-eval observations <candidate_id> <assignment_id>','只读本独立任务原生观察回执，不返回其他Agent结论；未知结果只对账不重发','read',{positional:pos('candidate_id','assignment_id'),output_schema:'ReleaseObservations'}),
  'release-eval observe':spec('release-eval observe <candidate_id> --input-file <observation.json>','通过已登记Provider直接观察完整成品音画，走付费闸门；默认同任务素材只发一次；用户明确接受重复计费后可用原回执SHA补唯一未知窗，成功窗不重发，不使用OMP','external_model',{positional:pos('candidate_id'),input_schema:'ObserveReleaseInput',output_schema:'ReleaseObservation',mode:'job'}),
  'release-eval record':spec('release-eval record <candidate_id> --input-file <receipt.json>','核验原始评审CAS字节与冻结后fork-none独立Codex任务的真实最终回执，生产者不能自评，不可覆盖结论','runtime_write',{positional:pos('candidate_id'),input_schema:'RecordReleaseReview',output_schema:'ReleaseReport'}),
  'release-eval check':spec('release-eval check --input-file <snapshot.json>','核验同版内容质量及当前平台入口均通过；缺证据/不合格退出2，上传前拦截','read',{input_schema:'AttentionSnapshot',output_schema:'AttentionGate'}),
  'distribution attention-list':spec('distribution attention-list [--work-title <作品名>] [--limit <数量>] [--offset <偏移>]','分页读取每个发布快照的最新评测摘要与封面素材ID','read',{flags:{'work-title':str('作品名精确匹配'),limit:str('每页1至100，默认50'),offset:str('默认0')},output_schema:'AttentionList'}),
  'distribution attention-rubric':spec('distribution attention-rubric','读取发布前吸引力评测的固定维度、锚点和试行门槛','read',{output_schema:'AttentionRubric'}),
  'distribution attention-get':spec('distribution attention-get <evaluation_id>','读取持久评测并按当前规则复核','read',{positional:pos('evaluation_id'),output_schema:'AttentionEvaluation'}),
  'distribution health': spec('distribution health', '检查各分发渠道连通性与登录健康，不上传媒体或发布', 'read', { output_schema: 'DistributionChannelHealth' }),
  'distribution start': spec('distribution start --input-file <distribution.json>', '对已有交付执行渠道分发并等待回执；默认 draft_only，正式发布需输入 confirm_publish；会产生外部上传或发布副作用，实际状态以逐平台 receipts 为准', 'runtime_write', { input_schema: 'DistributionStartInput', output_schema: 'DistributionRun', mode: 'job' }),
  'distribution get': spec('distribution get <run_id>', '读取既有分发运行及逐平台回执；查询成功不代表已发布', 'read', { positional: pos('run_id'), output_schema: 'DistributionRun' }),
  'distribution list': spec('distribution list [--delivery-id <delivery_id>]', '读取已持久化的跨次分发历史，可按交付 ID 过滤，不重新分发', 'read', { flags: { 'delivery-id': str('仅列出此交付的分发运行') }, output_schema: 'DistributionRunsResponse' }),
  'distribution specs': spec('distribution specs <run_id>', '读取原分发运行保存的逐平台执行参数', 'read', { positional: pos('run_id'), output_schema: 'DistributionRunSpecsResponse' }),
  };
}
