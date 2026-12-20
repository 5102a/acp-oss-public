import type { CommandSpec, FlagSpec, Effect } from '../command-spec.ts';
import { E6, E1, E26, EXIT_CODE, ERROR_EXIT_CODES, commonExitCodes as ex } from '../exit-codes.ts';

export const MV_HUMAN_ONLY_FIX: Record<string, string> = {
  'mv approve': '确认 MV 只能由用户在歌曲流水线页面看过成片后点「确认 MV」；想知道用户有没有确认，用 acp mv confirmation --song <song_id>（只读）。',
  'video-workspace approve-sample': '认可视频样片只能由用户在视频页面看过样片后点按钮；想知道用户有没有认可，读 acp video-workspace get <project_id> 的 sample_approvals（只读）。认可之后才能用 acp video-workspace final 准备成片。',
};

const NONE = { min: 0, max: 0, names: [] as string[] };
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
const bool = (description: string): FlagSpec => ({ type: 'bool', description });
const int = (description: string, required = false): FlagSpec => ({ type: 'int', description, ...(required ? { required } : {}) });

function S(o: Partial<CommandSpec> & Pick<CommandSpec, 'usage' | 'description' | 'effect'>): CommandSpec {
  return { flags: {}, positional: NONE, mode: 'sync', resumable: false, dry_run: false, exit_codes: ex(), ...o };
}

export function mvCommandSpecs(DATA_DIR: FlagSpec, R_DIR: FlagSpec): Record<string, CommandSpec> {
// ---- mv: one MV run, from the locked source to the film the user confirms on the page and the release folder -----------------------------------------------
const MV_RUN = str('MV 运行目录 run_root（如 runtime-data/mv/<key>）；一次运行一首歌', true);
const MV_SHOTS = str('只处理这些镜头，逗号分隔（默认全部）');
const mvExit = (two: string, extra: Record<string, string> = {}): Record<string, string> => ({
  '0': '达成：命令完成，或 next 说明下一步', '2': `VALIDATION_FAILED：${two}`, '6': E6, '26': E26, ...extra, '10': E1,
  [EXIT_CODE.PAID_AUTHORIZATION_REQUIRED]: ERROR_EXIT_CODES[EXIT_CODE.PAID_AUTHORIZATION_REQUIRED]!,
  [EXIT_CODE.PAID_CAP_EXCEEDED]: ERROR_EXIT_CODES[EXIT_CODE.PAID_CAP_EXCEEDED]!,
  [EXIT_CODE.PAID_SAFETY_STOP]: ERROR_EXIT_CODES[EXIT_CODE.PAID_SAFETY_STOP]! });
const MV_IN_PROGRESS: Record<string, string> = { '24': '进行中：另一个 mv 进程持有 run.lock，或任务仍在 RunningHub 上运行 / 等空槽（next 说明）' };
const MV_UNKNOWN: Record<string, string> = { '25': '结果未知：已冻结该镜头或候选，不重提。reconciling 无任务号（PROVIDER_SUBMISSION_UNKNOWN）或云端查询用尽（PROVIDER_OBSERVATION_EXHAUSTED）也是 25：先只读 acp graph provider-tasks <job_id>，再 acp mv reconcile（next.command 是前一条）；有任务号的 reconciling 是 Runtime 在接回，等待（24）。本机镜头：无 prompt id 的由 reconcile 按失败结算' };
return {
  'mv doctor': S({ effect: 'runtime_write', flags: { 'data-dir': DATA_DIR, 'write-syncnet-config': bool('由目标Runtime在核验宿主与排空后只建不覆盖固定SyncNet配置；data-dir只核对同根身份') },
    usage: 'mv doctor [--data-dir <Runtime目录>] [--write-syncnet-config]',
    description: '开跑 MV 前的自检：Runtime 在线且不在排空、自有 RunningHub 工作流（H3 MV 国际站与国内站）、服务端付费闸门策略（mv_generation 的模式和上限）、native_av 审查路由、OMP 锁、SyncNet 钉住的哈希、ffmpeg/ffprobe、默认字幕字体、磁盘；任一不通过退出码 2。只有 --write-syncnet-config 会写文件。',
    exit_codes: mvExit('有检查项没有通过（stdout 的 checks 逐项给出原因和修法）') }),
  'mv source-lock': S({ effect: 'runtime_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, song: str('歌曲 song_id（必须已人工定稿且选中版本就是定稿版本）', true), slug: str('发行目录名（releases/<slug>）；省略则按 song_id 在发行清单里找'), scope: str('excerpt（20–35秒短版，默认）或 full（仅明确要求整曲时使用）'),
      aspect: str('画幅 16:9 或 9:16。没有默认值：用户没说就不要猜，先去问'), 'aspect-record': str('用户画幅决定的记录文件（mv-aspect-choice-v1 JSON）；与 --aspect 二选一'), 'data-dir': DATA_DIR, 'dry-run': bool('只检查并输出将要锁定的内容，不写 run_root、不创建项目、不上传') },
    usage: 'mv source-lock --run-root <R> --song <song_id> [--slug <slug>] [--scope full|excerpt] (--aspect 16:9|9:16 | --aspect-record <文件>) [--data-dir <目录>] [--dry-run]',
    description: '锁定 MV 的源（新任务默认20–35秒短版，已有运行沿用原范围）：歌曲须已人工定稿（finalization.kind=human）且选中版本=定稿版本；母带、人声分轨、伴奏分轨、SRT 的 SHA 都来自发行清单并实测核对，分轨样本数必须等于母带；画幅缺失时退出码 2 并提示去问用户，不使用默认值。新建或复用 MV 项目；同一 run_root 换了输入则拒绝。只读取发行清单的 SHA，不改它。',
    exit_codes: mvExit('没有画幅（先问用户）、未人工定稿、选中版本不是定稿版本、SHA 或分轨样本数不符、SRT 未绑定母带、同一 run_root 换了输入') }),
  'mv window': S({ effect: 'local_write', mode: 'job', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, scope: str('excerpt 或 full；省略则沿用 source-lock 时定下的范围'), duration: int('目标窗口秒数 20–35，默认 30'), candidates: int('候选窗口数 1–3，默认 3'), select: int('选择这个编号的候选，不启动模型审核'), 'data-dir': DATA_DIR, 'dry-run': bool('只输出候选窗口与将准备的切片，不写文件') },
    usage: 'mv window --run-root <R> [--scope excerpt|full] [--duration <秒>] [--candidates <n>] [--select <k>] [--data-dir <目录>] [--dry-run]',
    description: '按本地响度、人声包络与SRT完整句枚举20–35秒窗口，取首候选或--select指定项，准备原音切片；标not_reviewed，不调用模型。--scope full取整曲；历史审核回执保留，不重提。',
    exit_codes: mvExit('没有画幅或 source-lock、参数越界、找不到候选窗口', { ...MV_IN_PROGRESS, ...MV_UNKNOWN }) }),
  'mv plan': S({ effect: 'local_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, 'plan-file': str('导演 Skill 交来的 v2 方案 JSON（schema_version=2）', true), aspect: str('必须等于 run_root 里已记录的画幅（给了才核对）'), singer: str('这首歌匹配的歌手 subject_id（也可只写在方案的 singer 里）；演唱镜头必须用这位歌手的人物规范卡'), site: str('RunningHub 站点 international（默认）或 cn；费用估算按它算，首次 plan 定下，之后不能换'), type: str('MV 类型 story | singing（默认）；dance 下一轮支持，现在拒绝；首次 plan 定下，不能换（MV_TYPE_CHANGED）；带 --scene-only 时是 story'), 'scene-only': bool('纯场景 MV（简写：不出歌手、全部镜头不对口型，记为故事 MV）：方案里不许有演唱或口型镜头（MV_SCENE_ONLY_HAS_SING）；每镜要有一张 role 为 identity、style 或 scene 的参考图（缺则 prepare 拒绝 MV_NO_IDENTITY_REFERENCE）；每次带 --plan-file 都要带'), 'dry-run': bool('只校验并输出将冻结的内容和镜头差异，不写文件、不推送页面') },
    usage: 'mv plan --run-root <R> --plan-file <方案.json> [--aspect 16:9|9:16] [--singer <subject_id>] [--type story|singing] [--scene-only] [--site international|cn] [--dry-run]',
    description: '冻结导演方案：对照 source-lock、已选窗口、画幅记录和实测人声段校验；对口型逐镜决定，不按占比拒绝或警告（--type story|singing 只定默认构成；演唱 MV 一个都没有只给一条提示）；页面上有用户的分镜修改时要按修改重排（acp mv storyboard-edits）；方案要写明匹配的歌手，演唱镜头只能用这位歌手人物规范卡里的参考图（否则拒绝）；用户明确要纯场景 MV 时带 --scene-only（见该参数）：有演唱或口型镜头拒绝 MV_SCENE_ONLY_HAS_SING（点名镜头），写了歌手拒绝 MV_SCENE_ONLY_SINGER，结果带 scene_only:true。冻结为 plan/plan-v<k>.json 并写 plan/current.json，然后把分镜和 Runtime 按历史金币算出的费用估算（仅为估算）推给页面，等用户点「确认分镜」。任何镜头开始付费后，改名、新增或删除镜头一律拒绝（退出码 2，提示新开一次 MV 运行）。方案升版时只作废输入哈希变了的镜头。',
    exit_codes: mvExit('方案不符合 v2 契约或与源、窗口、画幅、提示词 SHA 不一致、付费后改了镜头集合、有进行中的提交、类型是跳舞或中途换类型（MV_TYPE_*）、歌手缺失或未就绪、演唱镜头用了别人的身份、纯场景方案有演唱镜头或写了歌手', { '21': '等用户：分镜和费用估算已推给页面，等用户点「确认分镜」' }) }),
  'mv prepare': S({ effect: 'runtime_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, shots: MV_SHOTS, site: str('RunningHub 站点 international（默认）或 cn；沿用 mv plan 定下的站点，写了不同的拒绝 MV_SITE_CHANGED，之后不能换。local=本机（须明确要求；一调用就记下，--dry-run 除外）'), 'submit-mode': str('auto（默认，两站都资格才内联）|saved_id|inline|inline_probe；首次定下'), 'dry-run': bool('只输出将准备的镜头、节点、上传和要重建的旧节点，不写任何东西') },
    usage: 'mv prepare --run-root <R> [--shots S1,S2] [--site international|cn|local] [--submit-mode <模式>] [--dry-run]',
    description: '付费前的全部免费准备：注册 H3 单镜头工作流（摘要一致则复用）；首帧和身份参考图裁成目标画幅；驱动音按 PCM 精确切片并校验；h3 check-prompt；按 sha 幂等上传素材；graph patch 建 H3 节点（演唱契约、样片阶段、原曲窗口、付费目标）；validate / compile 预演；取 P2 报价。未授权的旧付费目标节点按画幅重建。不授权、不提交、不付费。',
    exit_codes: mvExit('镜头本期不支持（首帧非 supplied、dialogue 驱动）、提示词没过 check-prompt、驱动音 PCM 不符、图校验或编译失败、报价不是 mv_generation 目标') }),
  'mv confirm': S({ effect: 'paid', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, shots: MV_SHOTS, token: str('报价里的 confirm_token；完整 MV 流程里不用写（用户在页面确认分镜后自动用报价的码）；多个镜头写 S1=<码>,S2=<码>'), 'dry-run': bool('只输出每个镜头的最新报价，不授权') },
    usage: 'mv confirm --run-root <R> [--shots S1,S2] [--token <confirm_token>|S1=<码>,S2=<码>] [--dry-run]',
    description: '对 prepare 过的每次提交：先取最新报价，再 POST /paid-authorizations（source=token，用报价自己的 confirm_token）。MV 没有常设授权：用户必须先在页面上确认当前方案的分镜和费用估算（还没生成完的成片镜头还要确认样片），否则退出码 21 不授权。服务端 PAID_* 拒绝一律不重试：写进 submission.json，退出码 2，next 按错误码名给出。只授权，不提交。',
    exit_codes: mvExit('页面分镜缺失或已过期、--token 与报价不符、没有页面分镜确认的旧式运行又没给 --token、报价目标不是 mv_generation', { '21': '等用户：用户还没有在页面确认分镜和费用估算（还没生成完的成片镜头：确认样片）' }) }),
  'mv resume': S({ effect: 'paid', mode: 'job', resumable: true,
    flags: { 'run-root': MV_RUN, shots: MV_SHOTS, 'until-change': bool('每次轮询输出一行 NDJSON，状态一变就返回'), 'max-minutes': int('轮询的最长分钟数（给了就进入轮询模式；默认 20）'), interval: int('轮询间隔秒数，默认 15'),
      'max-active': int('兼容旧命令；并发始终由Runtime统一排队，国内、国际各10个'), 'data-dir': DATA_DIR },
    usage: 'mv resume --run-root <R> [--shots S1,S2] [--until-change] [--max-minutes <n>] [--interval <秒>] [--max-active <n>] [--data-dir <目录>]',
    description: '推进已授权镜头：已确认的完整MV先全部入Runtime持久队列，国内、国际各10个并发；只给从未提交且云图与原摘要一致的镜头分配站点，重新报价并替代未消费授权；已提交或结果不明的任务保留原站点和幂等键。旧式调用也全部入统一队列，max-active不再单独限流。轮询job，成功后取回产物；服务端付费上限、安全阀和未知结果保护保持生效。',
    exit_codes: mvExit('服务端拒绝提交（授权无效、安全阀）、镜头被阻断、阶段不对', { ...MV_IN_PROGRESS, ...MV_UNKNOWN }) }),
  'mv status': S({ effect: 'read',
    flags: { 'run-root': MV_RUN, watch: bool('持续输出，每次轮询一行 NDJSON，直到 --max-minutes 或状态不再进行中'), 'until-change': bool('每次轮询输出一行 NDJSON，状态一变就返回'), interval: int('轮询间隔秒数，默认 15'), 'max-minutes': int('最长分钟数，默认 20'),
      'max-active': int('兼容旧命令；查看Runtime统一并发上限'), 'data-dir': DATA_DIR },
    usage: 'mv status --run-root <R> [--watch] [--until-change] [--interval <秒>] [--max-minutes <n>] [--max-active <n>] [--data-dir <目录>]',
    description: '只读汇总一次运行：mv-state、逐镜账本、Runtime 里的 job 状态、服务端付费额度（每画幅每镜 mv:<song>:<9x16|16x9>.<shot>；样片即成片，通常没有 :final 额度，旧的成片节点才有）、成功版本计数、run.lock 持有者和告警。只用真实信号，估计值标 estimated:true；不写任何文件。页面上有分镜修改时带 storyboard_edits，next 点名要重排的镜头。退出码按状态：25 未知结果、2 阻断、21 等用户、24 进行中、0 其余。',
    exit_codes: mvExit('没有这次运行（run_root 里没有 mv-state.json）', { '21': '等用户：MV 已提交页面等人工确认', ...MV_IN_PROGRESS, ...MV_UNKNOWN }) }),
  'mv reconcile': S({ effect: 'runtime_write', resumable: true,
    flags: { 'run-root': MV_RUN, shot: str('只对账这个镜头'), attempt: int('只对账这一次（需同时给 --shot）'), review: str('对账这个审查账本编号（如 window:w1:r1），按原运行查找，不重新审'), 'identities-file': str('graph reconcile-cloud 要的原始身份文件 {original_tasks:[{node_run_id,external_task_id,request_hash}]}（供应商回执里取）'),
      native: str('目标 Runtime 的 media-review reconcile-lock|completed-image|gateway-lost（需 --native-input-file，不离线直写数据库）'), 'native-input-file': str('严格 NativeAVReconcileInput JSON；data_root仅核对Runtime归属，gateway_log须在其数据目录内') },
    usage: 'mv reconcile --run-root <R> [--shot <S> [--attempt <n>]] [--review <账本编号>] [--identities-file <文件>] [--native lock|completed-image|gateway-lost --native-input-file <文件>]',
    description: '对账结果未知的提交或审查，绝不重提、绝不重审：包装 graph job-get、graph reconcile-cloud、media-review get 与 media-review reconcile-*。job 成功则标成功并等 mv fetch；失败且供应商结果已知则标失败（不计版本）；供应商结果未知时凭 --identities-file 做 reconcile-cloud（node_run_id 从 job 推出，external_task_id 和 request_hash 没有任何 HTTP 路由可读，缺什么会列出来）。',
    exit_codes: mvExit('身份文件不合格、--native 输入不符合 NativeAVReconcileInput、Runtime 拒绝、镜头或编号不存在', { ...MV_IN_PROGRESS, '25': '对账结果未知：传输或应答损坏、服务端错误、运行身份不符；保留原请求和回执，不自动重试' }) }),
  'mv fetch': S({ effect: 'local_write', resumable: true,
    flags: { 'run-root': MV_RUN, shot: str('只取回这个镜头'), attempt: int('只取回这一次（已处理过的会直接返回原结果）') },
    usage: 'mv fetch --run-root <R> [--shot <S>] [--attempt <n>]',
    description: '取回已成功任务的产出：经 Runtime 下载路由（不读 CAS）取回并核对 SHA，校验帧数、尺寸、帧率、时长和完整解码，派生 deliver（裁成交付画幅的交付帧）、review（加母带切片）、gen_review（完整生成窗口加母带切片）三个片段，写入 shots/<S>/v<k>/ 并更新镜头账本。产出无效记为 invalid_output（仍占服务端成功版本数），退出码 2。',
    exit_codes: mvExit('产出无效（invalid_output）、任务没成功、没有 job_id、源文件被改动') }),

  // ---- second half: scoring, review, rework, subtitles, assembly, QC, proposal, the user's decision, release folder, sample / final / reject, clips, drafts, singers, auto ----------------------------
  'mv syncnet': S({ effect: 'local_write', resumable: true,
    flags: { 'run-root': MV_RUN, shot: str('镜头编号；与 --version 一起给就是给这个镜头版本打分'), version: int('镜头版本号（需同时给 --shot）'), assembly: int('给第 k 版整片打分（按片中每个口型段，在不带烧录字幕的纯享版上量）；与 --shot 二选一') },
    usage: 'mv syncnet --run-root <R> (--shot <S> --version <k> | --assembly <k>)',
    description: '口型同步打分（本机 SyncNet，工具由 syncnet-tool.json 钉住哈希）：镜头版本同时量原始窗口和交付片段（原始音频起点按 (交付起点-头部)/24 对齐），整片按每个口型段量。判定 pass / grey / fail / not_measurable，写 shots/<S>/syncnet-report.json 或 assembly/a<k>/syncnet/report.json 并更新账本；fail 退出码 2（MV_SYNCNET_FAIL，账本已记录）。数值不会进入审查标准，也不单独决定取舍——取舍看 SyncNet 加审查的合成排名。',
    exit_codes: mvExit('SyncNet 判定 fail（MV_SYNCNET_FAIL）、SyncNet 工具未钉住或哈希不符、版本或整片不存在、--shot 与 --assembly 同时给或都不给') }),
  'mv review': S({ effect: 'external_model', mode: 'job', resumable: true,
    flags: { 'run-root': MV_RUN, shot: str('审这个镜头的某个版本（需同时给 --version）'), version: int('镜头版本号'), assembly: int('审第 k 版整片'), window: int('审第 k 个候选窗口（不需要方案）'), keyframe: str('审关键帧，写法 <镜头>:<k>，如 S3:1') },
    usage: 'mv review --run-root <R> (--shot <S> --version <k> | --assembly <k> | --window <k> | --keyframe <S:k>)',
    description: '原生音视频双审（native_av：Gemini + Qwen 并行盲审完整 MP4，冲突项各复核一次，只看共识），一次只审一个对象。审查标准只写目标，不带 SyncNet 数值，也不带我们对候选的看法。技术失败（响应无效、超时）最多重试 2 次（共 3 次），仍不行记为 review_unavailable（排名时 cannot_judge）。一个对象只认一份有效报告；结果未知时退出码 25（mv reconcile --review <账本编号>），绝不重放；OMP 锁被占退出码 24。非 pass 的结论退出码 2，报告和账本都已写入。',
    exit_codes: mvExit('审查结论不是 pass（MV_REVIEW_NOT_PASSED）、技术失败用尽（MV_REVIEW_UNAVAILABLE）、对象不存在、没有同时给对的对象参数', { '24': '进行中：OMP 锁被另一个审查占用，或另一个 mv 进程持有 run.lock', '26': 'retry_later：Runtime 在维护排空（RUNTIME_MAINTENANCE），审查没有开始——没有创建运行，不算一次审查，也不记为结果未知；next.command 是排空结束后重跑的同一条命令', ...MV_UNKNOWN }) }),
  'mv rework': S({ effect: 'external_model', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, shot: str('要返修的镜头', true), 'prompt-file': str('新的提示词文件（UTF-8 文本）；省略则沿用原提示词'), 'keyframe-file': str('新的首帧图；省略则沿用原首帧'), seed: int('新种子；省略则自动换一个未用过的种子'), issues: str('审查或用户指出的问题，一句话（写进账本，供后续返修参考）'), 'dry-run': bool('只检查提示词（check-prompt，只读）并输出将要建的尝试，不写 Runtime、不写文件') },
    usage: 'mv rework --run-root <R> --shot <S> [--prompt-file <文件>] [--keyframe-file <图>] [--seed <n>] [--issues "…"] [--dry-run]',
    description: '给镜头建下一次尝试（a<n+1>），走与 mv prepare 同一条路径，只是提示词、首帧、种子可以覆盖。只有镜头的下一步是 agent_rework 时才允许；每个镜头每个预算轮次最多 3 个成功版本，满了不再建；用户在页面不认可并点名某镜头后，该镜头获得新的 3 次（acp mv apply-reject），已有成片时也可以在同一运行里替换镜头。成片阶段的镜头不能返修（认可的样片已经直接定为成片，不再重新生成）。新提示词自动按H3增强，另计文本模型用量；不授权、不提交视频，随后 mv confirm / mv resume。',
    exit_codes: mvExit('镜头的下一步不是 agent_rework、成功版本已满、提示词没过 check-prompt、新首帧不合格、镜头本期不支持') }),
  'mv subtitles': S({ effect: 'local_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, style: str('字幕样式文件（JSON：font_file、style、wraps）；省略则用默认微软雅黑样式'), 'dry-run': bool('只检查并输出将生成的字幕和字体，不写 run_root') },
    usage: 'mv subtitles --run-root <R> [--style <样式.json>] [--dry-run]',
    description: '生成片段本地字幕：把整曲 SRT 平移到所选窗口，按 MV_SUBTITLE_HOLD 的停留规则生成 subs.srt、subs.ass、subs.json（句子映射）并把字体放进 subtitles/fonts/。字幕只烧录在成片里，纯享版没有字幕；字体缺失或字幕句子越界时按 SubtitleError 编码拒绝（MV_SUBTITLES_<CODE>）。',
    exit_codes: mvExit('没有已选窗口或方案、字体缺失、句子映射失败（MV_SUBTITLES_<CODE>）') }),
  'mv assemble': S({ effect: 'local_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, pick: str('镜头版本组合，写法 S1=2,S2=1（镜头=版本号）；省略则取已选定的版本'), upscale: str('local（默认，成片按交付画幅裁切并 2 倍 lanczos 放大，release_candidate，可提议）或 none（不放大，technical_rehearsal，只做技术排练，不可提议）'), 'dry-run': bool('只输出将要组装的版本组合、画幅和时间线，不渲染、不写文件') },
    usage: 'mv assemble --run-root <R> [--pick S1=2,S2=1] [--upscale local|none] [--dry-run]',
    description: '整片组装：用 renderMVAssembly 把所选镜头版本、母带切片和字幕烧录成 assembly/a<k>/render/mv.mp4，同时出不带字幕的 mv-clean.mp4、封面 cover.jpg 和回执；再用 verifyCuts（字幕条带屏蔽）逐点核对切点，并核对成片音频与母带切片逐样本相等。整片版本数不设上限（用户不认可点名镜头后，同一次运行会再组装）；相同阶段下相同的版本组合不会重复组装；渲染失败的目录改名为 failed-a<k>-<时间戳>。',
    exit_codes: mvExit('镜头没有选定版本、版本组合重复或不存在、字幕未生成、音频与母带不逐样本相等、渲染或切点核对失败') }),
  'mv qc': S({ effect: 'local_write', resumable: true,
    flags: { 'run-root': MV_RUN, assembly: int('要检查的整片版本；省略则取最新一版') },
    usage: 'mv qc --run-root <R> [--assembly <k>]',
    description: '整片技术检查（本地免费）：画幅和时长、响度（真峰值上限 0 dBTP）、切点核对、烧录字幕与纯享版逐帧比对、口型分段的 SyncNet；写 assembly/a<k>/qc-report.json（含本片花费说明）。技术检查通过可提议给用户；模型审核仅显式请求，不把未审当通过。',
    exit_codes: mvExit('整片不存在、技术检查未通过（MV_QC_FAILED，findings 逐条列出）') }),
  'mv propose': S({ effect: 'runtime_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, assembly: int('要提议的整片版本；省略则取已选定的那一版'), 'dry-run': bool('只输出将要登记的素材和推送给页面的内容，不上传、不推送') },
    usage: 'mv propose --run-root <R> [--assembly <k>] [--dry-run]',
    description: '把整片提议给用户：成片、纯享版、封面登记为歌曲项目素材，向页面状态 mv:<song_id> 推送 mv_candidate（music-mv-candidate-v1 摘要，proposal_digest 绑定成片 SHA），停在退出码 21，等用户在歌曲流水线页面点「确认 MV」。technical_rehearsal 的整片、未过技术检查或未选定的整片不可提议；模型审核可选，缺报告保持未审核。Agent 不调用任何确认接口。',
    exit_codes: mvExit('整片不是 release_candidate、没过 QC、还没选定、素材登记或推送被拒', { '21': '等用户：已推送页面，等用户在页面确认或不认可' }) }),
  'mv confirmation': S({ effect: 'local_write', resumable: true,
    flags: { song: str('歌曲 song_id', true), 'run-root': str('MV 运行目录（给了就按其中 proposal/proposal.json 的 SHA 找记录，并同步 mv-state；省略则按页面状态里的提议找）') },
    usage: 'mv confirmation --song <song_id> [--run-root <R>]',
    description: '查看用户在页面上对这版 MV 的决定（SDK 的 listSongMVConfirmations，只认针对当前提议 SHA 的最新一条）；提供run-root时同步本地mv-state。approve退出码0，reject退出码2（备注原样输出，next.actor=agent），没有决定退出码21；CLI不写任何用户决定。',
    exit_codes: mvExit('用户不认可（MV_USER_REJECTED，备注在 note 里）', { '0': '达成：用户已确认', '21': '等用户：还没有提议，或用户还没在页面上决定' }) }),
  'mv approve': S({ effect: 'human_only', flags: { song: str('歌曲 song_id'), 'run-root': str('MV 运行目录') }, usage: 'mv approve --song <song_id> [--run-root <R>]',
    description: '确认 MV 只能由用户在歌曲流水线页面看过成片后点「确认 MV」；CLI 一律拒绝执行，不发出任何请求。想知道用户有没有确认，用 acp mv confirmation。',
    exit_codes: { '22': 'AGENT_POLICY_VIOLATION：human_only 命令，CLI 一律拒绝执行（不发出任何请求）' } }),
  'mv attach': S({ effect: 'runtime_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, slug: str('发行目录名；省略则取 source-lock 里的 slug'), 'releases-dir': str('只断言目标Runtime已配置的同根发行目录，不指定任意写入目标'), 'dry-run': bool('由Runtime预检将要复制的文件和旁路文件，不写发行目录') },
    usage: 'mv attach --run-root <R> [--slug <slug>] [--releases-dir <dir>] [--dry-run]',
    description: '由目标Runtime核验原提议、版本和用户在页面的确认，再把这版MV复制到已配置发行目录的video/<slug>-mv-<9x16|16x9>.mp4（有纯享版则一并放-clean.mp4），写每个画幅各自的metadata/mv-attachment-<9x16|16x9>.json（旧的单文件仍可读）；CLI仅在确定成功后保存原回执和本地状态。发行清单不改，不上传。没有针对这版成片的approve记录时退出21；同键幂等，已有同名但内容不同的文件拒绝覆盖。',
    exit_codes: mvExit('用户不认可、没有提议、发行目录或清单不存在、版本与确认记录不符、目标文件已存在且内容不同', { '21': '等用户：还没有针对这版成片的确认记录' }) }),
  'mv sample': S({ effect: 'runtime_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, assembly: int('要交给用户的整片版本；省略则取当前轮已选定的那一版'), 'dry-run': bool('只输出将要登记的样片，不上传、不推送页面') },
    usage: 'mv sample --run-root <R> [--assembly <k>] [--dry-run]',
    description: '把样片 MV（所有镜头都是约1MP的整片，短边768，已过确定性 QC）登记到页面：整片登记为歌曲项目素材，连同每个镜头的任务、运行和样片素材交给 Runtime 核对，等用户点「确认样片」（确认后认可的样片直接定为成片，不再重新生成，不额外付费）或「不认可」（要点名镜头）。Agent 不调用任何确认接口；已确认退出码 0，没有决定退出码 21，不认可退出码 2。',
    exit_codes: mvExit('不是完整 MV 流程、镜头已在成片阶段、整片没有通过 QC 或是上一轮的、页面分镜不是这次方案的最新确认、用户不认可样片（MV_SAMPLE_REJECTED）', { '21': '等用户：样片 MV 已在页面，等用户点「确认样片」或「不认可」' }) }),
  'mv final': S({ effect: 'runtime_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, shots: MV_SHOTS, 'dry-run': bool('只输出哪些镜头会把认可的样片定为成片，不写文件') },
    usage: 'mv final --run-root <R> [--shots S1,S2] [--dry-run]',
    description: '用户在页面「确认样片」之后，把每个镜头认可的样片直接定为成片（样片本来就是约1MP，不重新生成、不付费、不建新节点）：被认可的版本保持为镜头的选定版本，shots/<S>/final-approval.json 记下用户的认可（approval_id）和这版样片的来源（种子、提示词、首帧）。之后 acp mv assemble 用这些版本组装成片，再 qc、propose。没有用户的确认样片记录就拒绝（退出码 21 等用户）；样片版本字节与页面登记的不一致也拒绝。',
    exit_codes: mvExit('样片没有登记、用户不认可样片（MV_SAMPLE_REJECTED，先 mv apply-reject）、镜头没有对应的样片认可记录、认可的样片版本已不在账本里或字节变了、样片阶段的镜头还没选定版本', { '21': '等用户：还没有对样片点「确认样片」' }) }),
  'mv apply-reject': S({ effect: 'local_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, 'dry-run': bool('只输出将要处理的不认可记录，不写文件') },
    usage: 'mv apply-reject --run-root <R> [--dry-run]',
    description: '处理用户在页面上对样片 MV 或成片 MV 的「不认可」：点名的镜头各获得新的 3 次成功版本额度（旧版本归档、回到样片阶段），其他镜头保留已选版本；同一运行随后重新组装、重新交给用户。只读用户的记录，不写任何用户决定，不付费。镜头还有进行中的提交时拒绝（先收尾）。',
    exit_codes: mvExit('点名的镜头还有进行中或未取回的提交（MV_REJECT_SHOT_BUSY）') }),
  'mv clips': S({ effect: 'runtime_write', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, ranges: str('自己指定片段区间（成片时间轴的秒，如 12-42,60-95），自动吸附到整句；省略则自动选重复最多的副歌段'), 'dry-run': bool('只输出将要剪的片段，不剪、不上传') },
    usage: 'mv clips --run-root <R> [--ranges 12-42,60-95] [--dry-run]',
    description: '用户确认 MV 之后，从已确认的成片里本地剪 2-3 段 15-60 秒的短视频（整句，副歌或高潮优先，已烧录字幕，不花生成费用），登记到页面让用户预览并勾选要发布的（用户的勾选是页面按钮）。没有勾选退出码 21，已勾选退出码 0。',
    exit_codes: mvExit('剪不出 2-3 段 15-60 秒的整句片段、本地成片与确认的 SHA 不同、用户不认可这版 MV', { '21': '等用户：MV 还没确认，或短视频还没勾选' }) }),
  'mv drafts': S({ effect: 'external_model', mode: 'job', resumable: true, dry_run: true,
    flags: { 'run-root': MV_RUN, description: str('草稿简介（默认空）'), tags: str('话题标签，逗号分隔'), headed: bool('B 站草稿用有头浏览器（默认无头）；抖音本来就开可见的浏览器，不受影响'), 'dry-run': bool('只校验请求与文件，不开浏览器、不上传'), 'browser-plugin': bool('不自己上传：把物料与回执要求写进 drafts/browser-handoff.json，退出 21（awaiting_browser_agent），交浏览器 Agent 在已登录的 Chrome 里保存草稿；mv auto 默认走这条') },
    usage: 'mv drafts --run-root <R> [--description <文字>] [--tags a,b] [--headed] [--browser-plugin] [--dry-run]',
    description: '用户确认 MV 之后，把 MV 和用户勾选的短视频存到平台草稿：9:16 到抖音草稿（沿用 social-publisher 的抖音登录，cli.py login --platform douyin），16:9 到 B 站草稿（Playwright，沿用音乐发行同一个浏览器资料夹与 cookie 约定）。只存草稿，绝不发布；每一项的草稿号、链接、截图或失败原因都登记到页面（失败不重试，已存成功的不重复上传）。页面显示「已存草稿，等你在平台点发布」。',
    exit_codes: mvExit('这版 MV 的短视频还没剪出并登记（先 acp mv clips）、平台没有登录（not_logged_in）、被验证码或风控拦住（blocked）、上传失败（failed）、本地文件与确认的 SHA 不同', { '21': '等用户：MV 还没有在页面确认，或短视频还没有勾选（可以一个都不选）' }) }),
  'mv singer': S({ effect: 'paid', resumable: true,
    flags: { action: str('list（默认）、get、create、guide、preference-guide、generate、candidates、card、delete 或 restore'), singer: str('歌手 subject_id（get / guide / preference-guide / generate / candidates / card / delete / restore 用）'), deleted: bool('list 用：列出已删除的歌手'), file: str('create / guide / preference-guide / generate / candidates / card 的 JSON 输入文件。preference-guide 为 {set_id,material_ids:[1..8 张所选候选图]}（CandidatePreferenceInput，acp schema get CandidatePreferenceInput）：AI 实际看图后返回 message 与最多 18 项可见特征 features（每项 dimension、value、reason、evidence_material_ids），只是候选假设，由用户选择；只返回文本，不生图、不改资料，批次或图片已变化返回 GRAPH_CONFLICT（重新选图），模型不可用返回 ADAPTER_UNAVAILABLE（所选图片保留，可重试）。guide 为 {appearance_brief,action:"next"|"finish",history:[{question,answer}]}；只请求 AI 文本方向，不修改资料、不生图；失败保留输入后重试。generate 为 {appearance_brief,aspect,idempotency_key,count?,variations?:[{dimension,values}],realism?,style_presets?:[{preset_id}]}，count 为正整数，无业务数量上限，默认 4；style_presets 叠加风格预设（见 acp style-preset list）；realism: true 为人物勾选真人质感（整批真实摄影，保留毛孔与细小绒毛，每人一两处小痣、淡雀斑或细微表情纹，不磨皮；生成后每张再做一次千问编辑质感增强，每张多一次云端图片费用，失败的那张保留原图；只用于人物）；按画幅传入约 200 万像素的默认尺寸，不设产物尺寸硬门槛；选中差分时先用已配置文本模型拆分固定项并整理英文视觉选项，再由程序逐图组合；文本整理失败不提交图片。variations 每维 2–6 个取值，省略则多画风，空数组保留共同画风；aspect 须由用户选择 9:16 / 1:1 / 16:9。如 acp mv singer --action generate --singer <id> --file generation.json。同键重试不重复付费，失败保留旧候选，未知任务不自动重投。') },
    usage: 'mv singer [--action list|get|create|guide|preference-guide|generate|candidates|card|delete|restore] [--singer <subject_id>] [--deleted] [--file <文件>]',
    description: '人物资产库：list / get 读取资料和生成进度；create 新建歌手；guide 按当前描述和历史问答请求 AI 方向（next）或最终描述（finish），只返回文本，供用户审阅，不修改资料、不生图。例如 acp mv singer --action guide --singer <id> --file guide.json。preference-guide 让 AI 看用户选中的候选图（输入 {set_id,material_ids}），归纳可见特征供用户挑选下一批的偏好，只返回文本，不生图、不改资料，例如 acp mv singer --action preference-guide --singer <id> --file preference.json。generate 按本次共同特征、差异维度及用户选择的画幅，付费生成 Krea 2 独立人物候选，返回批次回执。输入 {appearance_brief,aspect,idempotency_key,count?,variations?:[{dimension,values}],realism?}，count 为正整数、无业务数量上限、默认 4；默认按画幅设置约 200 万像素的模型参数，不设产物尺寸硬门槛；选中差分会先整理互不冲突的固定项与视觉选项，文本模型不可用时不提交图片；同键重试不重复提交，失败保留旧图，未知任务不重投；candidates 可登记已有的一张或多张图片。card 在用户选定形象后补写人物规范卡。delete 把歌手移入回收站（可恢复，素材与引用保留，不是彻底删除）；restore 恢复已删除歌手；用户选形象仍是页面按钮。',
    exit_codes: mvExit('--action 不合法、输入文件不合规、用户还没挑定形象就写规范卡', { '21': '等用户：候选头像已交给人物资产库页面，等用户点「确认人物形象」' }) }),
  'mv pipeline': S({ effect: 'read', since: '2026-11-05', usage: 'mv pipeline --song <song_id> [--aspect 9:16|16:9] [--full]',
    description: '只读 Runtime 的 MV 流水线视图（GET /songs/:song_id/mv）：两个画幅各七个阶段谁在等谁、当前阶段、续跑命令、字幕风格是否在处理。不需要 run_root；--full 附完整视图',
    flags: { song: str('歌曲 song_id', true), aspect: str('只看这个画幅：9:16 或 16:9（默认两个都看）'), full: bool('附 Runtime 返回的完整视图') }, exit_codes: mvExit('--aspect 不是 9:16 / 16:9') }),
  'mv subtitle-style': S({ effect: 'runtime_write', mode: 'job', resumable: true, since: '2026-11-05', usage: 'mv subtitle-style --list | mv subtitle-style --song <song_id> --aspect 9:16|16:9 --file <style.json>',
    description: '给当前样片换字幕风格：本地重新合成字幕，保留原音和全部镜头，不付费。--list 先看可选的风格 id 和 Runtime 宿主装了的字体。输入 {style_id, sample_digest, font_id?, color?, accent?, position_x?, position_y?, font_size?, font_bold?}，sample_digest 取自 acp mv pipeline 的 sample_digest；成片确认后或样片已变化时拒绝。Runtime 排队处理，立即返回退出码 24，用 acp mv pipeline 看 subtitle_style_pending',
    flags: { list: bool('只列出可选的字幕风格 id 和这台 Runtime 宿主装了的字体（不改任何东西，不需要其他参数）'), song: str('歌曲 song_id（换风格时必填）'), aspect: str('画幅：9:16 或 16:9（换风格时必填）'), file: str('字幕风格 JSON（ApplySubtitleAppearanceInput，换风格时必填）') }, input_schema: 'ApplySubtitleAppearanceInput',
    exit_codes: mvExit('样片已变化（GRAPH_CONFLICT）或成片已确认、字幕风格输入不合规、--aspect 不对', { '24': 'queued：Runtime 已排队本地重新合成字幕，没有失败；用 acp mv pipeline 看 subtitle_style_pending 变 false' }) }),
  'mv close': S({ effect: 'runtime_write', since: '2026-11-07', usage: 'mv close --song <song_id> --aspect 9:16|16:9 --reason superseded|abandoned --note <一句话说明> --user-words <用户原话> [--superseded-by <取代它的成片>]',
    description: '用户说这个画幅的 MV 不再做完时（已用别的方式做好＝superseded，不要了＝abandoned），结束这次 MV 运行：只追加一条结束记录（原因和用户原话），不删除任何记录、不花钱；流水线、页面和工作看板显示「已结束（已被取代／已放弃）」，没有续跑命令。只在用户明确说了才用，--user-words 原样写用户的话。还没开始、已经完成、或有驱动正在推进（自动执行在跑、acp mv auto 持有租约）时拒绝；已结束的再调用返回同一条记录（state=already_closed）。之后这个画幅有任何新进展（进度、分镜、样片、页面上的决定、草稿）就重新打开；acp mv auto 续跑已结束的运行必须带 --reopen',
    flags: { song: str('歌曲 song_id', true), aspect: str('画幅：9:16 或 16:9', true), reason: str('superseded（已被取代：MV 已用别的方式做好）或 abandoned（已放弃）', true),
      note: str('一句话说明：被什么取代，或为什么不要了（最多 400 字）', true), 'user-words': str('用户让你结束它的原话（原样，最多 2000 字）', true), 'superseded-by': str('取代它的成片，例如「视频工作区 proj_x 的成片」（只配 superseded）') },
    exit_codes: mvExit('参数不合规；MV 还没开始或已经完成；有驱动正在推进（RUNTIME_BUSY：等它停下再结束）') }),
  'mv storyboard-edits': S({ effect: 'read', since: '2026-11-11', usage: 'mv storyboard-edits --song <song_id> --aspect 9:16|16:9',
    description: '只读用户在页面分镜上做的修改：逐镜对口型开关和说明、状态（pending 等你重排 | applied | stale 已清空）。pending 时 next 点名要重排的镜头：用导演 Skill 重排，再 acp mv plan --plan-file 交新方案。保存修改是页面按钮（human-only）。',
    flags: { song: str('歌曲 song_id', true), aspect: str('画幅：9:16 或 16:9', true) }, exit_codes: mvExit('--aspect 不是 9:16 / 16:9') }),
  'mv auto': S({ effect: 'paid', mode: 'job', resumable: true,
    flags: { 'run-root': MV_RUN, song: str('歌曲 song_id（必须已人工定稿）', true), aspect: str('画幅 16:9 或 9:16。没有默认值：用户没说就不要猜，先去问；首次运行必须给'), 'aspect-record': str('用户画幅决定的记录文件；与 --aspect 二选一'), 'plan-file': str('导演 Skill 交来的 v2 方案 JSON；没有冻结方案又没给它时，停在 plan_needed（退出码 0，next.actor=agent）'),
      rework: str('镜头不通过时：agent（默认，停下来等 Agent 写新提示词）或 reseed_then_agent（先自动换一次种子再停；你在页面不认可并点名的镜头除外，它们一律停下等 Agent 按用户的原因返修）'), 'max-minutes': { ...int('等云端任务的总分钟数，默认 30；到点仍未完成则退出码 24，重跑即可续上'), aliases: ['watch-minutes'] }, site: str('RunningHub 站点 international（默认）或 cn；首次 prepare 定下。local=本机（须明确要求，免费），一调用就记下，不带 --site 的续跑也留在本机'), 
      slug: str('发行目录名；省略则取 source-lock 里的 slug'), scope: str('excerpt（默认约30秒短版）或 full（仅明确要求整曲时用）；已有运行沿用原范围'), singer: str('这首歌匹配的歌手 subject_id（也可写在方案里）'), ranges: str('短视频的自选区间（原样交给 mv clips --ranges）'), 'skip-drafts': bool('只做到短视频勾选，不存平台草稿'), reopen: bool('续跑已结束（acp mv close）的运行：只在用户明确说要重新做时带；会继续花生成费用。没带时退出码 2（MV_RUN_CLOSED）'), type: str('MV 类型 story | singing（默认）；dance 下一轮支持，现在拒绝；首次 plan 定下，不能换（MV_TYPE_CHANGED）；带 --scene-only 时是 story'), 'scene-only': bool('纯场景 MV（不出歌手）：原样交给 mv plan --scene-only（方案里不能有演唱或口型镜头、不要歌手）；带 --plan-file 的每次运行都要带上它'), 'releases-dir': R_DIR, style: str('字幕样式文件（原样交给 mv subtitles --style：font_file / style / wraps）；省略则用默认微软雅黑样式') },
    usage: 'mv auto --run-root <R> --song <song_id> (--aspect 16:9|9:16 | --aspect-record <文件>) [--plan-file <方案.json>] [--singer <subject_id>] [--type story|singing] [--scene-only] [--scope full|excerpt] [--rework agent|reseed_then_agent] [--max-minutes <n>] [--site international|cn|local] [--style <字幕样式.json>] [--slug <slug>] [--releases-dir <dir>] [--ranges 12-42,60-95] [--skip-drafts] [--reopen]',
    description: 'MV自动链（默认约30秒短版，每个画幅一次运行）：doctor→source-lock→window→plan（分镜和费用估算推给页面）→[用户确认分镜；页面上有分镜修改时先停下等 Agent 重排（退出码 0，storyboard_edits_pending）]→样片逐镜prepare/confirm/resume/fetch→SyncNet→subtitles→assemble→QC→sample→[用户确认样片]→final（认可的样片直接定为成片，不重新生成）→assemble→QC→propose→[用户确认MV]→attach→drafts（短版直接交付；明确做整曲时才 clips→用户勾选短视频→drafts）（只存草稿，不发布）。用户不认可会点名镜头：这些镜头各获新的 3 次额度，其余保留，同一运行再来一轮。不自动调用镜头或整片模型审核，未经审核明确标注。保留付费上限、镜头冻结、unknown不重投和run.lock；每个用户决定处退出21，Agent不代确认，确认后重跑原命令续跑。',
    exit_codes: mvExit('没有画幅（先问用户）、镜头被阻断、安全阀触发、流程停滞（MV_AUTO_STALLED）', { '21': '等用户：分镜、样片、MV 或短视频勾选在页面等用户决定；决定后重跑即续跑下一步', ...MV_IN_PROGRESS, ...MV_UNKNOWN }) }),
};

}

export function videoWorkbenchSpecs(WORKBENCH_EXITS: Record<string, string>): Record<string, CommandSpec> {
  return {
  'advanced-creation overview': S({ usage: 'advanced-creation overview <project_id>', description: '只读汇总数字人演唱、参考视频、MV与短剧的原计划、任务、来源和阻塞项，不授予执行许可', effect: 'read', stdin_mode: 'explicit', positional: pos('project_id'), output_schema: 'AdvancedCreationOverview', exit_codes: WORKBENCH_EXITS }),
  'advanced-creation prepare': S({ usage: 'advanced-creation prepare <project_id> --input-file <request.json>', description: '核验来源字节并以原请求键保存高级创作计划素材；同键回读原计划，不提交生成或记录人工批准', effect: 'runtime_write', stdin_mode: 'explicit', positional: pos('project_id'), input_schema: 'PrepareAdvancedCreationInput', output_schema: 'AdvancedCreationPlan', exit_codes: WORKBENCH_EXITS }),
  'advanced-creation prepare-singing-execution': S({ usage: 'advanced-creation prepare-singing-execution <project_id> --input-file <request.json>', description: '先按实际演唱模型增强逐镜人工提示词，有文本模型用量，原文及增强素材分别保留。核对计划素材SHA、图修订、合格模板运行和逐镜提示词后，幂等准备演唱图与ProductionPlan；保留计划/歌曲版本/来源身份，不提交生成或批准审核', effect: 'external_model', stdin_mode: 'explicit', positional: pos('project_id'), input_schema: 'PrepareSingingExecutionInput', output_schema: 'PreparedSingingExecution', exit_codes: WORKBENCH_EXITS }),
  'advanced-creation prepare-reference-execution': S({ usage: 'advanced-creation prepare-reference-execution <project_id> --input-file <request.json>', description: '核对冻结参考计划、现有镜头节点SHA、图修订及显式原音/替换/省略策略，准备剪辑ProductionPlan；保留来源，不提交模型或批准审核', effect: 'runtime_write', stdin_mode: 'explicit', positional: pos('project_id'), input_schema: 'PrepareReferenceExecutionInput', output_schema: 'PreparedReferenceExecution', exit_codes: WORKBENCH_EXITS }),
  'advanced-creation get': S({ usage: 'advanced-creation get <project_id> <material_id>', description: '读取本项目冻结的高级创作计划素材及来源SHA，保留素材身份；计划有效不等于已生成或验收', effect: 'read', stdin_mode: 'explicit', positional: pos('project_id', 'material_id'), output_schema: 'AdvancedCreationPlan', exit_codes: WORKBENCH_EXITS }),
  'video-workspace attempts': S({ usage: 'video-workspace attempts <project_id>', description: '只读列出视频镜头的原任务、冻结输入、执行证据和重试资格，保留失败与未知任务身份', effect: 'read', stdin_mode: 'explicit', positional: pos('project_id'), output_schema: 'VideoWorkspaceAttempts', exit_codes: WORKBENCH_EXITS }),
  'video-workspace retry': S({ usage: 'video-workspace retry <project_id> --input-file <request.json>', description: '生成前按当前模型自动增强人工提示词，有文本模型用量；增强失败不提交媒体生成。按原job_id、图修订及请求键准备失败镜头的替代节点；保留原任务，只prepare不提交生成', effect: 'external_model', stdin_mode: 'explicit', positional: pos('project_id'), input_schema: 'PrepareVideoRetryInput', output_schema: 'PreparedVideoCandidate', exit_codes: WORKBENCH_EXITS }),
  'video-workspace motion': S({ usage: 'video-workspace motion <project_id>', description: '只读核对动作参考分支、原音保留约束与已绑定运行；不推断分支已具备生成资格', effect: 'read', stdin_mode: 'explicit', positional: pos('project_id'), output_schema: 'VideoMotionWorkspace', exit_codes: WORKBENCH_EXITS }),
  'video-workspace depth-bindings': S({ usage: 'video-workspace depth-bindings', description: '只读核验已登记深度动作云绑定、固定样片几何、当前云图和不可用原因；资格不能证明本次生成或人工验收', effect: 'read', stdin_mode: 'explicit', output_schema: 'DepthMotionBindings', exit_codes: WORKBENCH_EXITS }),
  'video-workspace depth': S({ usage: 'video-workspace depth <project_id>', description: '只读读取深度动作候选的冻结四素材、绑定修订、样片参数和原任务；不重新生成或替换原音', effect: 'read', stdin_mode: 'explicit', positional: pos('project_id'), output_schema: 'DepthMotionWorkspace', exit_codes: WORKBENCH_EXITS }),
  'video-workspace depth-prepare': S({ usage: 'video-workspace depth-prepare <project_id> --input-file <request.json>', description: '按实际深度四参考模型先增强人工提示词并保留原文及回执，有文本模型用量；增强失败不提交媒体生成。核对背景、角色卡、深度参考视频及原音SHA、图修订和固定云绑定，幂等准备短样片候选；保留原音，无首帧，不提交推理', effect: 'external_model', stdin_mode: 'explicit', positional: pos('project_id'), input_schema: 'PrepareDepthMotionInput', output_schema: 'PreparedDepthMotion', exit_codes: WORKBENCH_EXITS }),
  'video-workspace motion-prepare': S({ usage: 'video-workspace motion-prepare <project_id> --input-file <request.json>', description: '核对图修订、已有合格run_id、运行修订及输入SHA后绑定动作镜头，保留原音与来源；不创建执行器或提交生成', effect: 'runtime_write', stdin_mode: 'explicit', positional: pos('project_id'), input_schema: 'PrepareVideoMotionInput', output_schema: 'VideoMotionWorkspace', exit_codes: WORKBENCH_EXITS }),
  'video-workspace run': S({ usage: 'video-workspace run [project_id] [--input-file <request.json>] [--resume <task_id>] [--max-minutes <minutes>] [--confirm <token>]',
    description: '一条命令准备、报价/提交并读取单镜视频候选；reference_video模式固定source图片与reference_video视频的素材ID和SHA；绑定prompt_mode=auto_reference时prompt必须留空，captioner先在云端改写用户文字，direct直接使用文字；reference_video且direct（提示词端口直送H3，没有自动描述节点）的动作迁移路线必须带智能体自己按h3-prompt-writing六段模板写好的prompt（prompt_format=standard，参考位Picture 1源图片、Video 1参考视频、Audio 1参考视频原音），平台不代写、不调用模型，缺prompt会在付费前被拒绝。省略项目时创建作品，自动补镜头名和seed并回传。Runtime 重启或维护排空时等待并重试（ACP_RUNTIME_RETRY_MAX_MIN，默认10分钟）。续跑保持原请求（回执默认写在本机用户目录 ~/.acp/run-receipts，ACP_RUN_RECEIPTS_DIR 可改，ACP_DATA_DIR/run-receipts 和检出目录 .workbench 里的旧回执仍可续跑）；提交结果未知而读不到Job时用同一提交键重提（Runtime按提交键去重，不会重复生成）；不自动选版',
    effect: 'paid', mode: 'job', resumable: true, stdin_mode: 'explicit', positional: { min: 0, max: 1, names: ['project_id'] },
    input_schema: 'RunVideoWorkspaceInput', output_schema: 'VideoWorkspaceRunResult', flags: {
      resume: str('原输出task_id；不同时传新输入，沿用原Runtime与任务'), 'max-minutes': { type: 'int', description: '生成等待分钟数，默认5；0只提交并立即返回，超时保留任务' }, confirm: str('enforce域报价confirm_token；使用原任务续跑，不新建生成') },
    exit_codes: { '0': '候选生成成功，未自动选版', '2': '输入/流程拒绝或明确生成失败，原任务保留', '24': '任务仍在执行（含 reconciling 且有云端任务号：Runtime 重启后自己在接回）；或读取任务暂时失败（4xx 非 409、5xx、超时）而任务上次看到仍在进行：按next继续', '25': '提供方结果未知，只读对账不重投：PROVIDER_SUBMISSION_UNKNOWN，或云端查询用尽（PROVIDER_OBSERVATION_EXHAUSTED，next 备注“云端任务查询中断，已停止自动查询；只读对账（reconcile-cloud），不要重新生成”）；next.command 是 acp graph provider-tasks <job_id>，再用 acp graph reconcile-cloud 收回', '26': 'retry_later：Runtime 在维护排空（RUNTIME_MAINTENANCE），next.command 续跑', '27': 'awaiting_confirmation：需要付费授权，保留task_id', '28': 'blocked_by_paid_gate：付费额度不足', '29': 'blocked_by_paid_gate：付费安全门禁暂停', '4': '原任务回执不存在', '6': 'ADAPTER_UNAVAILABLE：绑定不可用，或 Runtime 不可达/等待重启超过 ACP_RUNTIME_RETRY_MAX_MIN（state=retry_later，next.command 续跑）', '10': 'INTERNAL_ERROR：未预期的内部异常' } }),
  'video-workspace bindings': S({ usage: 'video-workspace bindings', description: '核对视频首帧/纯文本/参考视频绑定、云图、节点及现有推理证据；prompt_mode说明文字是direct直传、captioner云端改写或auto_reference由参考素材自动生成；纯文本返回固定时长/尺寸，历史证据为空不等于已验证生成；只读、不提交任务', effect: 'read', output_schema: 'VideoBindingCatalog', exit_codes: WORKBENCH_EXITS }),
  'video-timeline list': S({ usage: 'video-timeline list <project_id>', description: '列出视频作品已准备的时间线和原导出任务状态', effect: 'read', positional: pos('project_id'), output_schema: 'VideoTimelineList', exit_codes: WORKBENCH_EXITS }),
  'video-timeline prepare': S({ usage: 'video-timeline prepare <project_id> --input-file <request.json>', description: '固定有序镜头、素材SHA、裁切范围和音轨；可用subtitles引用本项目/公共UTF-8 SRT（最多256KB/2000条），显式偏移且禁止越界；默认保留原音，准备不渲染，同键重放同一时间线', effect: 'runtime_write', positional: pos('project_id'), input_schema: 'PrepareVideoTimelineInput', output_schema: 'VideoTimelineView', exit_codes: WORKBENCH_EXITS }),
  'video-timeline get': S({ usage: 'video-timeline get <project_id> <timeline_id>', description: '回读冻结时间线、原任务和实际导出字节；技术校验不等于人工验收', effect: 'read', positional: pos('project_id', 'timeline_id'), output_schema: 'VideoTimelineView', exit_codes: WORKBENCH_EXITS }),
  'video-timeline export': S({ usage: 'video-timeline export <project_id> <timeline_id> --input-file <request.json>', description: '通过既有GraphJob与本地FFmpeg导出已冻结时间线；保留请求键，未知任务先对账，不重新提交', effect: 'runtime_write', positional: pos('project_id', 'timeline_id'), input_schema: 'ExportVideoTimelineInput', output_schema: 'VideoTimelineView', exit_codes: WORKBENCH_EXITS }),
  'video-workspace list': S({ usage: 'video-workspace list', description: '读取视频作品、镜头和候选数量，不改变工作版', effect: 'read', output_schema: 'VideoWorkspaceList', exit_codes: WORKBENCH_EXITS }),
  'video-workspace create': S({ usage: 'video-workspace create --input-file <request.json>', description: '以稳定请求键创建视频作品，保留既有Project和Graph事实，不生成媒体', effect: 'runtime_write', input_schema: 'CreateVideoWorkspaceInput', output_schema: 'VideoWorkspaceView', exit_codes: WORKBENCH_EXITS }),
  'video-workspace get': S({ usage: 'video-workspace get <project_id>', description: '读取镜头候选、全部具名产物、确切来源和原任务；不推断内容质量或用户认可', effect: 'read', positional: pos('project_id'), output_schema: 'VideoWorkspaceView', exit_codes: WORKBENCH_EXITS }),
  'video-workspace prepare': S({ usage: 'video-workspace prepare <project_id> --input-file <request.json>', description: '生成前按当前模型自动增强人工提示词，有文本模型用量；增强失败不提交媒体生成。按镜头、提示词与执行绑定准备约1MP（短边768，9:16为768x1344，16:9为1344x768，1:1为1024x1024）样片节点；默认首帧模式须固定source，input_mode=text禁止source且按绑定固定时长，reference_video须固定source图片和reference_video视频的ID/SHA；auto_reference的prompt必须留空，captioner会经云端改写文字，reference_video且direct的动作迁移路线（提示词端口直送H3）必须带智能体按h3-prompt-writing六段模板写好的prompt；校验来源/云图与H3语法，不直接付费；生成使用已有graph job-submit与预算门禁', effect: 'external_model', positional: pos('project_id'), input_schema: 'PrepareVideoCandidateInput', output_schema: 'PreparedVideoCandidate', exit_codes: WORKBENCH_EXITS }),
  'video-workspace capabilities': S({ usage: 'video-workspace capabilities', description: '只读列出创作入口当下有没有就绪的路线（motion_transfer、image_local_edit、upscale、first_frame_video、text_to_video、text_to_image、image_edit），每项给出 available、原因和就绪的 binding_ids；本地 GPU 未启用（ACP_LOCAL_GPU_ENABLED）时不会把本地路线报为可用；找到路线前不要向用户提供对应入口', effect: 'read', output_schema: 'WorkbenchCapabilities', exit_codes: WORKBENCH_EXITS }),
  'video-workspace final': S({ usage: 'video-workspace final <project_id> --input-file <request.json>', description: '用户在视频页面认可样片后，把认可的样片直接定为该镜头的成片（样片就是约1MP，同一条素材、同一个 approval_id，不新建节点、不重新生成、不额外付费，成片估算 0 币）；没有认可记录会被拒绝，Agent 不能代替用户认可', effect: 'runtime_write', positional: pos('project_id'), input_schema: 'PrepareVideoFinalInput', output_schema: 'AdoptedVideoFinal', exit_codes: WORKBENCH_EXITS }),
  'video-workspace approve-sample': S({ usage: 'video-workspace approve-sample <project_id> <attempt>', description: '认可一条视频样片：只有用户能在视频页面点按钮完成，CLI 一律拒绝执行；想知道用户有没有认可，读 video-workspace get 的 sample_approvals', effect: 'human_only', positional: pos('project_id', 'attempt'), output_schema: 'VideoSampleApproval',
    exit_codes: { '22': 'AGENT_POLICY_VIOLATION：human_only 命令，CLI 一律拒绝执行（不发出任何请求）' } }),
  'video-workspace select': S({ usage: 'video-workspace select <project_id> --input-file <request.json>', description: '按shot_id选择本镜头成功候选，核对素材和图修订；工作版不等于用户批准成片', effect: 'runtime_write', positional: pos('project_id'), input_schema: 'SelectVideoCandidateInput', output_schema: 'VideoWorkspaceView', exit_codes: WORKBENCH_EXITS }),
  };
}

export function videoMotionSpecs(exits: Record<string, string>): Record<string, CommandSpec> {
const h3SopExits = { ...exits, '6': '运行 blocked，或适配器不可用；读取原因和原任务记录', '7': '运行 running，或 Runtime 忙；使用原运行 execute/poll', '21': '运行 review_pending；须提交实际媒体审看证据' };
  const spec = (value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>): CommandSpec => S({ exit_codes: exits, ...value });
  const VIDEO_MOTION_SPECS: Record<string, CommandSpec> = {
  'h3-motion-sop create': spec({ usage: 'h3-motion-sop create --input-file <create.json>', description: '建立冻结输入和配置的 H3 动作迁移运行；只建档，之后按阶段 start/execute。', effect: 'runtime_write', input_schema: 'H3MotionSopCreate', output_schema: 'H3MotionSopRun', exit_codes: h3SopExits }),
  'h3-motion-sop get': spec({ usage: 'h3-motion-sop get <project_id> <run_id>', description: '读取动作迁移运行、当前阶段、原任务引用和实际状态；不推进执行。', effect: 'read', positional: pos('project_id', 'run_id'), output_schema: 'H3MotionSopRun', exit_codes: h3SopExits }),
  'h3-motion-sop list': spec({ usage: 'h3-motion-sop list <project_id>', description: '列出项目的 H3MotionSopRun 数组。', effect: 'read', positional: pos('project_id') }),
  'h3-motion-sop events': spec({ usage: 'h3-motion-sop events <project_id> <run_id>', description: '读取原运行的 H3MotionSopEvent 数组及修订历史。', effect: 'read', positional: pos('project_id', 'run_id') }),
  'dance-motion start': spec({ usage: 'dance-motion start --input-file <dance-motion.json>', description: '调用已接入的动作迁移渲染器处理真实参考素材并装配交付，前台等待结果；失败或结果未知须核对原运行，不提供自动重提/续跑。', effect: 'external_model', mode: 'job', input_schema: 'DanceMotionRecipeInput', output_schema: 'DanceMotionRecipeResult' }),
  };
const h3Actions: Array<[string, string, Effect, string, boolean]> = [
  ['start', '标记当前动作迁移阶段已启动，等待受管执行器；不直接生成。', 'runtime_write', 'H3MotionSopAction', false],
  ['execute', '运行当前受管阶段，可提交本地 ComfyUI 图像/视频任务；复用原任务回执，未知提交先对账，不自动新建替代任务。', 'external_model', 'H3MotionSopAction', true],
  ['poll', '调用同一受管阶段执行器继续原任务并更新证据；尚未提交时可能发起生成，不是只读轮询。', 'external_model', 'H3MotionSopAction', true],
  ['review', '核对已有 CAS 审看证据与冻结素材 SHA，记录当前阶段审看结论；不调用评审模型，不制造观察证据。', 'runtime_write', 'H3MotionSopReview', false],
  ['advance', '在当前阶段通过且冻结来源仍有效时推进到下一阶段，不直接运行下一阶段生成。', 'runtime_write', 'H3MotionSopAction', false],
  ['revise', '登记新输入/配置，使阶段证据失效并回到 S0；外部任务未收尾时拒绝。', 'runtime_write', 'H3MotionSopRevise', false],
  ['cancel', '通过受管后端取消原任务并记录证据；后端未确认时保留 blocked，不声称取消完成。', 'runtime_write', 'H3MotionSopAction', false],
];
for (const [action, description, effect, input_schema, resumable] of h3Actions) {
  VIDEO_MOTION_SPECS[`h3-motion-sop ${action}`] = spec({ usage: `h3-motion-sop ${action} <project_id> <run_id> --input-file <request.json>`, description, effect, input_schema,
    output_schema: 'H3MotionSopRun', positional: pos('project_id', 'run_id'), mode: resumable ? 'job' : 'sync', resumable, exit_codes: h3SopExits });
}

  return VIDEO_MOTION_SPECS;
}
