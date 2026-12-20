import { SYSTEM_EXTRA_RESPONSE_SCHEMAS, SYSTEM_EXTRA_HELP } from './system/help.ts';
import { z } from 'zod';
import * as C from '@acp/contract';
import type { GeneralHelpNote } from './general-help-types.ts';

// Help data only: do not import review runners, database reconciliation, or service launchers.
const text = z.string().min(1);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const reconcileInput = z.object({ data_root: text, node_run_id: z.string().startsWith('node_run_'), expected_receipt_sha256: sha }).strict();
const dimension = z.enum(['appeal', 'identity', 'performance', 'cinematography', 'sound', 'technical']);
const dimensionDefinition = z.object({ label: z.string(), weight: z.number(), criterion: z.string() }).strict();
const rubric = z.object({ version: z.literal('portrait-v1'),
  dimensions: z.object(Object.fromEntries(Object.keys(C.PORTRAIT_DIMENSIONS).map(key => [key, dimensionDefinition])) as Record<keyof typeof C.PORTRAIT_DIMENSIONS, typeof dimensionDefinition>).strict(),
  anchors: z.object({ '0': z.string(), '1': z.string(), '2': z.string(), '3': z.string(), '4': z.string(), '5': z.string() }).strict(),
}).strict();
const score = z.number().nullable();
const phaseEvidence = C.PortraitRatings.shape.appeal.extend({ phase: z.string() }).strict();
const comparisonSide = z.object({ node_run_id: z.string(), material_id: z.string(), sha256: sha, score,
  range: z.tuple([z.number(), z.number()]).nullable(), verdict: z.enum(['pass', 'review', 'fail', 'cannot_judge']) }).strict();
const otherPhases = z.array(z.object({ phase: z.string(), status: z.string() }).strict()).optional();
const lockProof = z.object({
  kind: z.enum(['native_av_pre_submit_lock_collision', 'native_av_pre_submit_route_unavailable', 'native_av_pre_submit_input_rejected']),
  reconciled_at: z.string(), previous_state: z.literal('unknown'), previous_receipt_sha256: sha, session_id: z.string(),
  session_messages: z.literal(0), process_intent_exists: z.literal(false), external_submission: z.boolean(),
  primary_external_submission: z.boolean().optional(), other_phases: otherPhases, media_verdict_approved: z.literal(false),
}).strict();
const emptyReplyProof = lockProof.extend({ kind: z.enum(['native_av_primary_empty_reply','native_av_primary_thinking_loop']), process_intent_exists: z.literal(true),
  process_receipt_sha256: sha, process_id: z.number().int().nullable(), provider: z.string(), model: z.string(), api: z.string(),
  external_submission: z.literal(true), primary_external_submission: z.literal(true), response_completed: z.literal(true),
  reply_text_present: z.literal(false), prior_empty_reply_attempts: z.literal(1).optional(), prior_session_id: z.string().optional(),
}).strict();
const imageProof = z.object({ kind: z.literal('completed_turn_rejected_image_observation'), reconciled_at: z.string(),
  previous_receipt_sha256: sha, process_receipt_sha256: sha, session_id: z.string(), provider_request_id: z.string(),
  external_submission: z.literal(true), response_completed: z.literal(true), image_proof_accepted: z.literal(false),
  media_verdict_approved: z.literal(false), other_phases: otherPhases,
}).strict();

export const GENERAL_EXTRA_REQUEST_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'media-review configure': C.ConfigureNativeReviewInput,
  'media-review compare': z.object({ baseline_run_id: z.string(), candidate_run_id: z.string() }).strict(),
  'media-review reconcile-lock': reconcileInput,
  'media-review reconcile-completed-image': reconcileInput,
  // The parser first accepts an optional field, then rejects its absence before opening the database.
  'media-review reconcile-gateway-lost': reconcileInput.extend({ gateway_log: text }).strict(),
  'graph job-submit': C.SubmitGraphJobInput,
};

export const GENERAL_EXTRA_RESPONSE_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'media-review configure': C.ConfigureNativeReviewResult,
  'media-review compare': z.object({ schema: z.literal('acp-native-av-comparison-v1'), rubric,
    baseline: comparisonSide, candidate: comparisonSide, delta: score,
    dimensions: z.array(z.object({ dimension, label: z.string(), weight: z.number(), baseline_points: score, candidate_points: score, delta: score,
      baseline_ratings: z.array(score), candidate_ratings: z.array(score), reviewer_disagreement: z.boolean(),
      baseline_evidence: z.array(phaseEvidence), candidate_evidence: z.array(phaseEvidence) }).strict()),
    comparison_scope: z.string(), human_approved: z.literal(false),
  }).strict(),
  'media-review rubric': rubric.extend({ formula: z.string(), aggregation: z.string(), acceptance: z.string() }).strict(),
  'media-review reconcile-lock': z.object({ node_run_id: z.string(), state: z.literal('failed'),
    reason: z.enum(['closed_turn_without_reply_text', 'closed_thinking_loop_error', 'confirmed_no_external_submission']),
    proof: z.union([lockProof, emptyReplyProof]), new_submission_created: z.literal(false) }).strict(),
  'media-review reconcile-completed-image': z.object({ node_run_id: z.string(), state: z.literal('failed'),
    reason: z.literal('completed_response_rejected_image_proof'), proof: imageProof, new_submission_created: z.literal(false) }).strict(),
  'paid quote': C.PaidQuote,
  // The CLI merges policy into the caps result and adds query identity around submissions.
  'paid caps': C.PaidCapsResponse.extend({ policy: C.PaidSubmissionPolicyView }).strict(),
  'paid submissions': C.PaidSubmissionListResponse.extend({ project_id: z.string(), target_key: z.string().optional() }).strict(),
  'graph job-submit': z.union([
    z.object({ dry_run: z.literal(true), submitted: z.literal(false), quote: C.PaidQuote, confirm_token_matches: z.boolean().optional() }).strict(),
    C.GraphJob.extend({ paid_gate: z.literal('would_deny').optional(), paid_gate_reason: C.PaidDenyReason.optional() }).strict(),
  ]),
  'graph provider-tasks': C.GraphJobProviderTasks,
  ...SYSTEM_EXTRA_RESPONSE_SCHEMAS,
};

const reportDescription = '返回完整的历史兼容报告，schema 为 acp-native-av-review-v1/v2/v3/v4；顶层含 node_run_id、report_material_id，提供 --out 时另有 report_file。报告身份字段为 project_id、node_id、candidate_material_id、candidate_sha256、criteria、subject_id/subject_version（可为 null）、references:[{material_id,sha256}]。结果字段为 review_kind=demo_agent_review、execution_status=succeeded、verdict(pass/review/fail/cannot_judge)、score(number|null)、summary、mime_type、measured:{width,height,duration_seconds}、subject_consistency_status、subject_consistency_score。phases 按 phase 名区分 primary/cross 和可选复核/退化尝试；各阶段保留 route/model、session_id 或 request_id、status、请求/响应 SHA、provider_request_id、proof 和 judgment，字段随实际路由及报告版本存在；judgment 含 summary、observations[{start_sec,end_sec,visual,audio}]、heard_dialogue、九项 checks{result,evidence,windows?}，量表报告另有 ratings/dimension_scores。findings:[{category,severity,location,evidence,recommendation}]。采用量表时含 rubric:{version,dimensions,anchors}、rubric_sha256、score_aggregation、score_range([min,max]|null)、dimension_scores[{dimension,label,weight,ratings,points,deductions,disagreement}]、quality_recommendation。v3/v4 另有 dual_model；v4 包含 mode、execution、reviewers、measured_source、headline_verdicts、deterministic、focus_pad_sec、recheck_questions、rechecks、final_checks、unresolved、consensus，用于保留独立判断和最终共识。末尾证据边界字段为 full_original_video_and_audio_submitted=true、timing_certified=false、all_frames_observed=false、human_approved=false。此历史报告没有统一完整 Zod 契约，帮助不伪称宽泛 object 是完整 Schema；仅 verdict=pass 退出码为 0，其余完整报告退出码为 2。';
const reconcileRecovery = ['先核对原 node_run_id 与原回执字节 SHA；这些命令经 --base-url（默认 ACP_URL）指向的 Runtime 维护操作执行，data_root 只用来核对目标 Runtime 的数据根，客户端不打开本地数据库。',
  'GRAPH_CONFLICT 表示证据、状态或并发条件不符；保留原回执，查清原因后再处理。成功仅把已证明的 unknown 收为 failed，未创建新模型请求，也未批准媒体。'];

export const GENERAL_EXTRA_HELP: Record<string, GeneralHelpNote> = {
  'media-review configure': {
    request_required: true,
    request_description: 'JSON 的 data_root 只核对目标Runtime同库根，source_data_root提供已核验的现有OMP默认路由；project_id须为活动项目，authorization_id须匹配真实源授权。调用须已排空并持有ACP_SOP_OPERATOR_TOKEN，SDK仅传Bearer；MCP不继承凭据。不能创建API凭据。',
    response_description: 'configured 表示新写配置，already_configured 表示相同授权已经覆盖该项目；两者均返回配置绝对路径、restart_required=true、media_approved=false。只有新写分支额外返回 provider/model。',
    examples: [{ description: '使用现有路由配置准备独立审查环境', args: ['media-review', 'configure', '--input-file', '-'],
      input: { data_root: 'C:/ACP/review-runtime', source_data_root: 'C:/ACP/authorized-runtime', project_id: 'project_example', authorization_id: 'authorization_example' } }],
    recovery: ['目标已存在不同配置时拒绝覆盖；先核对其项目范围与授权。配置成功后按维护流程重启对应 Runtime。'],
  },
  'media-review run': {
    response_description: reportDescription, recovery: ['位置参数必须指定 review_mode=native_av 的 agent.judge 节点；此命令会调用评审模型。', '未得到完整报告时先用 graph run-get 或 graph provider-tasks 查询原运行；未知结果不可直接再次 run。', '只有确认的新媒体版本或已完成的返修才建立新的审查；可用 media-review get 读取已有报告。'] },
  'media-review get': { response_description: reportDescription,
    examples: [{ description: '读取原审查报告', args: ['media-review', 'get', 'node_run_example'] }],
    recovery: ['TASK_NOT_RUNNABLE 表示原运行未成功或没有 verdict 素材；检查原执行状态，不通过再次生成伪造审查结果。'] },
  'media-review compare': { request_required: true, request_description: 'baseline_run_id 与 candidate_run_id 指向两份已有报告；必须同报告 schema/双审模式、量表、项目、criteria、rubric_sha256、references、subject 身份及版本、两位模型和时长。只读取原报告。',
    response_description: '返回两侧 node_run_id/material_id/sha256/score/range/verdict、总分 delta 和逐维 points/ratings/evidence/delta；null 分数保留 null，reviewer_disagreement 保留分歧；human_approved=false。--out 只另存相同对象，不额外添加 report_file。',
    examples: [{ description: '比较同条件下的两次审查', args: ['media-review', 'compare', '--input-file', '-'], input: { baseline_run_id: 'node_run_baseline', candidate_run_id: 'node_run_candidate' } }],
    recovery: ['COMPARE_CONDITIONS_MISMATCH 或模型/时长不一致时停止比较；选择满足相同评审条件的报告，不能把差异分数当作可比改善。'] },
  'media-review rubric': { response_description: '返回 version、六维 dimensions{label,weight,criterion}、0至5分 anchors、formula、aggregation、acceptance；不会执行打分。只适用于明确选择 portrait-v1 的任务或历史兼容；--out 可选。' },
  'media-review reconcile-lock': { request_required: true, request_description: 'JSON 指定目标 Runtime 的数据根 data_root（只与该 Runtime 自己的数据根核对）、node_run_ 开头的原运行 ID 和原 receipt_json 字节的64位小写十六进制 SHA256（从 graph provider-tasks 的 receipt_sha256 读取）。',
    response_description: '返回 node_run_id、state=failed、reason、proof、new_submission_created=false。reason 为 confirmed_no_external_submission 或 closed_turn_without_reply_text；proof 区分锁前/路由检查失败与已闭合无回复回合，保留原会话、SHA及其他阶段状态。', recovery: reconcileRecovery },
  'media-review reconcile-completed-image': { request_required: true, request_description: '输入同 reconcile-lock；原进程终态与媒体请求/响应必须能够证明完整响应已经返回，但图片证明被拒绝。',
    response_description: '返回 state=failed、reason=completed_response_rejected_image_proof、new_submission_created=false；proof 保留进程回执 SHA、session_id、provider_request_id，response_completed=true、image_proof_accepted=false、media_verdict_approved=false。', recovery: reconcileRecovery },
  'media-review reconcile-gateway-lost': { request_required: true, request_description: '输入前三项同 reconcile-lock，gateway_log 为必填的历史 request-budgets.jsonl 绝对路径；无默认活动网关日志。只处理旧 local_gateway 路由的已证明响应丢失。',
    response_description: '返回 node_run_id、state=failed、reason=gateway_response_lost_after_external_submission、new_submission_created=false。proof 字段完整包含 kind(gateway_request_hash_match/gateway_time_window_match)、evidence_strength(request_hash/time_window_weak)、reconciled_at、previous_state=unknown、previous_receipt_sha256、phase、model、request_sha256、gateway_log、gateway_log_line_sha256、gateway_request_id、gateway_outcome、gateway_http_status、gateway_elapsed_seconds、gateway_finish_time、response_completed、external_submission=true、response_lost=true、media_verdict_approved=false；已有退化尝试时另有 prior_degenerate_attempts。gateway_* 原始日志值保留原类型、缺失为 null，因此未伪造完整响应 Schema。', recovery: reconcileRecovery },
  'paid quote': { response_description: 'PaidQuote 是只读报价：confirm_token 与当前节点快照、request_digest 和 --idempotency-key 指定的幂等键绑定，不是已提交或已批准的凭证。',
    recovery: ['图或输入、幂等键变化后重新报价；以当前 quote 的 cap 和 mode 判断后续条件，不复用过期 token。'] },
  'paid caps': { response_description: 'CLI 返回 PaidCapsResponse 的 project_id/caps，并额外合并完整 policy（PaidSubmissionPolicyView），不是只有 caps 数组。',
    recovery: ['pending/unknown 或 failure_safety_stop 先对账原提交；此命令不解除封顶，也不新增授权。'] },
  'paid submissions': { response_description: 'CLI 返回 project_id、可选 target_key 及 submissions 数组。每条来源、decision、outcome、charge_state 均为持久账本记录，unknown 不等于未执行。',
    recovery: ['遇到 unknown/pending 先根据原 node_run_id 和 provider 任务身份查询，不更换幂等键盲目重提。'] },
  'graph job-submit': { request_required: true,
    request_description: 'JSON 为 SubmitGraphJobInput；idempotency_key 必填并贯穿报价、授权与提交。confirm_publish/retry_distribution_run_id/retry_platforms/randomize_seed 为可选业务字段。skill_source可选，包含skill_id、definition_sha256、text_sha256及context，由Runtime核验并冻结原Skill来源；不授予执行或审核许可。--confirm 是当前报价 token；--dry-run 只询价。',
    response_description: '--dry-run 返回 {dry_run:true,submitted:false,quote:PaidQuote,confirm_token_matches?:boolean}；提供 --confirm 才有 matches 字段。实际提交返回 GraphJob，audit 拒绝条件下还可能含 paid_gate=would_deny 与可选 paid_gate_reason。没有单独的成功发布保证；退出码27/28/29分别表示授权、封顶、安全停止拒绝。',
    examples: [{ description: '先查看报价，保留同一个幂等键', args: ['graph', 'job-submit', 'project_example', 'node_example', '--input-file', '-', '--dry-run'], input: { idempotency_key: 'example-request-001' } }],
    recovery: ['超时后用 graph job-list/job-get/provider-tasks 找原记录，保留原幂等键；不要自动创建新 key。', '需要付费授权时先核对报价，再按当前 token 提交；任务结果未知时对账原 provider 任务。'] },
  'graph provider-tasks': { response_description: '返回作业身份、状态与各节点运行的 provider/external_task_id/request_hash/state、工作流固定修订及站点；尚未提交的身份可为 null。',
    recovery: ['用原 tasks 作为 reconcile-cloud 的确认依据；身份缺失或站点不明时先补证据，不能从别的任务拼接结果。'] },
  'music-workspace auto': {
    response_description: '返回 acp-music-auto-v1：state（finalized、awaiting_user、needs_freeze、in_progress、failed、unknown、retry_later、awaiting_confirmation、blocked_by_paid_gate）、production_state（Runtime 生产视图的状态）、exit_code、summary（歌名、轮次 round、交接版本 version_id 与 master_version_id、站点 region/reason、发音匹配率 match_rate_text、弱句 weak_lines、已渲染 renders_used k/3、金币 coins_in_round/coins_total、MP3 位置、round_opened 用户不认可的原因）、steps（本次做了哪几步：render、resume_render、register_render、start_check、post_production）、error{code,message,fix}、next{command,detail,actor}、elapsed_seconds、receipt_path。进程退出码即 exit_code。',
    examples: [{ description: '创作冻结之后让这首歌一路做到交用户试听', args: ['music-workspace', 'auto', 'project_example', '--song', 'song_example'] },
      { description: '时间预算用完（退出码 24）后重跑同一条命令继续，不会重复渲染', args: ['music-workspace', 'auto', 'project_example', '--song', 'song_example', '--max-minutes', '30'] }],
    recovery: ['退出码 21 是等用户：在歌曲页面试听后点确认定稿或不认可，Agent 不能代点；不认可后 acp music-create revise-init --song <song_id> 开返修。', '退出码 24 重跑同一条命令；退出码 25 先按 next.command 对账原渲染，不要重新渲染；退出码 27 把 next.command 的 --confirm 带上。'] },
  ...SYSTEM_EXTRA_HELP,
};
