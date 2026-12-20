import type { GeneralHelpNote } from '../general-help-types.ts';

// Offline help notes of the music-eval commands, part A (doctor .. strategy-check: creation, evaluation directory, preflights). Data only (command-registry / general-command-help load it):
// no imports besides the note type, no Runtime, no file access. Keys are complete CLI command names. A note says what stdout holds (response_description) and what a JSON body holds
// (request_description) for commands without a named contract. Only fields the handlers really print are named; the release commands are in eval-help-b.ts.
const NEVER_OVERWRITE = '已存在同名结果文件时拒绝覆盖';
const RERUN_READ = '只读，可随时重跑。';

export const MUSIC_EVAL_HELP_A: Record<string, GeneralHelpNote> = {
  'music-eval doctor': {
    request_description: '--input-file 可选，JSON 对象，字段都可省略：{binding_id?:原生 YuE2 云端绑定（acp music-workspace bindings 列出）, model_review?:true 才检查 Gemini/Qwen/OMP 依赖, listening?:试听配置, title?:要查重的标题, song_id?, project_id?}；不给就做默认自检。',
    response_description: '返回 {schema:"music-doctor-v1", ok, checks:[{id, ok, detail, fix?, skipped?}], checked_at}（Runtime、维护状态、原生 YuE2 云端绑定、权利声明、磁盘、ffmpeg/ffprobe/whisper、标题等）。任一未跳过的检查失败则 ok=false、退出码 2，fix 给出修正办法。',
    recovery: [RERUN_READ + '按 checks 里 ok=false 的 fix 修好后重跑，再开始做歌。'],
  },
  'music-eval lyrics-diction': {
    response_description: '返回 {schema:"yue2-lyrics-diction-lint-v1", bpm, bpm_source:input|style|null, checks:{long_line, isolated_closed_final}, sung_line_count, warnings:[{rule, line, section, text, detail}], blocking:false, audio_measurement:false}：只提示不拦截；没有 BPM 时长句检查记为 skipped_no_bpm。',
    recovery: [RERUN_READ + '纯文本分析，不调用模型，不改歌词文件。'],
  },
  'music-eval finish': {
    request_description: '--input-file 是 JSON：{run_dir, song_id, version_id, job_id}（都必填：finish 目录、歌曲、渲染版本、原渲染任务），可选 listening、model_review（true 才启用模型听审和唱词审核）、lyrics_attempt、lyrics_check、lyrics_reevaluate、postproduction_attempt 等；同一 run_dir 重跑会沿用 finish.json 里已有的步骤结果。',
    response_description: '返回 {state, summary}：state 是流水线状态（链上后期与技术质检完成后常见为 awaiting_human_listening，等用户在歌曲页试听）；summary 含 warnings、run_dir、native_version_id、model_review_required、postproduction（节点与任务）、master/mp3、lyrics、technical_quality、human_form、blocking_gaps 和 next。同时把状态推送到歌曲流水线页面（推送失败只给 warning）。',
    recovery: ['同一 run_dir 原样重跑即可续跑，已完成的步骤不重做、不重提模型请求。', '阻断时看 summary.blocking_gaps[].next；技术性歌词失败按 next 用 lyrics_attempt+1 重跑（最多 3 次）。'],
  },
  'music-eval lyrics-align': {
    response_description: '返回 Runtime 的歌词时码结果（成功时是契约 MusicLyricsAlignmentResult：state、逐句时码、争议行等，acp schema get MusicLyricsAlignmentResult）；参数不全或文件缺失时返回 {schema:"music-lyrics-align-result-v1", state:"refused", missing, message, external_submission:false}。state 不是 verified 时退出码 2（默认只出需要人审的 ASR 时码草稿 needs_review，不调用模型、不写 verified）。',
    recovery: ['结果未知或需要人审时保留原 attempt 和证据，不要换键重提；用户在页面裁决后用 --resolve <user-resolution.json> 提交。'],
  },
  'music-eval cover-candidates': {
    response_description: '返回 {schema:"music-cover-candidates-result-v1", state:"registered"|"refused", song_id, dir, reused, record:{path, sha256, written}, candidates:[{candidate_id, material_id, sha256, jpeg, source}], page_push:{run_key, state:"pushed"|"failed"|"skipped", reason?}, next, external_submission:false}；refused 时带 missing 和 message。只有已登记且页面推送成功才退出码 0。',
    recovery: ['幂等：内容相同再跑返回 reused=true；页面没推上时 Runtime 可用后重跑同一条命令。'],
  },
  'music-eval revision-init': {
    response_description: '返回 {schema:"music-revision-init-v1", state:"initialized"|"refused", run_dir, dossier_path, edited_abc_path, parent_abc_sha256, edit_rules, lyrics_findings?, next, external_submission:false}；refused 时带 missing 和 message。state 不是 initialized 时退出码 2。edited.abc 已存在则拒绝。',
    recovery: ['拒绝时按 missing/message 修正（常见：finish 目录里没有 score.abc）；创作 Agent 只改 edited.abc 与 issues/preserve，然后 music-eval revision-seal。'],
  },
  'music-eval revision-seal': {
    response_description: '返回 {schema:"music-revision-seal-v1", state:"sealed"|"preflight_failed"|"refused", preflight（本地返修预检结果）, message?, next}：sha256 已回填档案；state 不是 sealed 时退出码 2。改谱与父版字节相同或 issues 为空会被拒绝。预检通过不代表听感改善。',
    recovery: ['preflight_failed 时 sha256 已写入，按 message 修正 edited.abc 后重新 seal。'],
  },
  'music-eval target-audit': {
    request_description: '--input-file 是 JSON：{track_id:轨道, review_id:已核验的听审, required_phrases:[要核验的乐句，每句须出自冻结歌词原文]}；仅适用 v2-v6 歌词听审批次。',
    response_description: '返回 {schema:"music-target-listening-audit-v1", passed, track_id, audio_sha256, review_id, phrases, critical_dimensions, whole_song_acceptance, independent_review_protocol_complete, unresolved_reviews}；机械核验已有证据，model_calls 为 0。passed 不是 true 时退出码 2。',
    recovery: [RERUN_READ + 'v7 批次会被拒绝；乐句不在冻结歌词里要先改输入。'],
  },
  'music-eval stem-audit': {
    request_description: '--input-file 是 JSON：{review_id:已有的孤立伴奏完整听审的 review_id}。',
    response_description: `返回 {path, sha256, full_audio_wire_verified:true, original_scores_unchanged:true, new_model_calls:0}：重新核验原始回复并写 instrumental-stem-listening-audit.json；${NEVER_OVERWRITE}。`,
    recovery: ['不调用模型。目标文件已存在时视为已审计，直接读该文件。'],
  },
  'music-eval r2t2-cpu': {
    request_description: '--input-file 是 JSON：{project_id, source_material_id, request_id, source:{path, sha256}, output_dir, options?}：source 是已登记源音频的本地副本及 SHA，output_dir 是新目录；必须保留原项目、素材和 request_id。',
    response_description: '返回 {path, sha256, duration_sec, segments, text, uncertainty, formal_lyrics_gate:false, transcription_id}：path 指向 output_dir 里的 observation.json（同目录还有 intent 与 transcript）。ASR 输出不等于歌词通过或真人认可。',
    recovery: ['旧目录或结果未知时不要重提，保留原 request_id 和素材先查原记录。'],
  },
  'music-eval separate-stems': {
    response_description: '返回 v2/v3 分轨收据（schema song-stem-separation-v2 / v3，四个 WAV 与 separation.intent.json 就位）；仍在进行时 {schema:"music-stems-runtime-v1", state:"in_progress", operation_path, exit_code:24}，提交结果未知时 state="unknown"（只查询原任务，不重投），退出码取 exit_code。output_dir 旁置 .acp-stems 记录原 CAS/prepare/job。',
    recovery: ['同一请求原样重跑会续用原任务；输出目录已存在且没有 .acp-stems 记录时拒绝覆盖。'],
  },
  'music-eval dimensions': {
    request_description: '--input-file 是 JSON：{action:"catalog"|"init"|"validate", dossier?:档案对象, dossier_path?:档案文件路径, reference_only?:boolean}：init 和 validate 需要 dossier 或 dossier_path，catalog 不需要。',
    response_description: 'action=catalog 返回 {schema, catalog_sha256, entries:[43 个维度]}；init 返回 {schema:"music-dimensions-init-v1", dimension_plan, instruction}；validate 返回 {schema:"music-dimensions-preflight-v1", passed, errors, catalog_sha256, ...}。校验不通过时退出码 2。设计覆盖不等于声音达标。',
    recovery: [RERUN_READ + '纯本地 Python 校验。'],
  },
  'music-eval dimensions-audit': {
    response_description: '返回 {schema:"music-dimensions-listening-audit-v1", manifest_sha256, ...}：重核实际传输与原始会话，列出 43 项细项的听证、未知、局部与重大问题及待补项；同时会写 report.json 与 report.md。',
    recovery: ['重跑会重新计算报告；只读取评测目录里已有的证据，不调用模型。'],
  },
  'music-eval creative-preflight': {
    request_description: '--input-file 是 JSON：{dossier 或 dossier_path:创作档案, style:风格文本, lyrics:歌词文本, edited_abc_sha256?, reference_audio_sha256?, parent_plan_bundle_sha256?, parent_abc_sha256?, creative_consensus_evidence?}；返修档案会先按父档案展开。',
    response_description: '通过时返回 {schema:"music-creative-admission-v1", passed:true, errors:[], basis:"full_dossier"|"revision_only", craft, musical_design, dimensions, revision, canonical_dossier_sha256, input_sha256, audio_quality:"not_measured", human_acceptance:"not_asserted"}；不通过时拒绝并在 message 里列出 errors，退出码 2。',
    recovery: [RERUN_READ + '改正 errors 后重跑；局部改谱校验会更新本地评测 report。'],
  },
  'music-eval revision-preflight': {
    request_description: '--input-file 是 JSON：{schema:"music-score-revision-request-v1", parent_plan_bundle:{path,sha256}, parent_audio:{path,sha256}, edited_abc:{path,sha256}, evaluation:{run_dir, track_id, review_id}, issues:[…], preserve:[…], style?, lyrics?}：preserve 至少一项；review_id 对只含听众反馈的返修可省。',
    response_description: '返回 {schema:"music-score-revision-preflight-v1", passed:true, parent_version_id, parent_audio_sha256, parent_plan_bundle_sha256, parent_abc_sha256, edited_abc_sha256, review_id, issues, score_diff, preserve, score_map, retired_unobserved_reviews, artistic_improvement:"not_asserted", next, request}；不通过时输出错误信封。不渲染，也不代表听感改善。',
    recovery: ['评测目录里还有未知或待对账的听审时先 music-eval reconcile；改正引用后重跑。'],
  },
  'music-eval song-map': {
    request_description: '--input-file 是 JSON：{plan_bundle:{path,sha256} 或 abc:{path,sha256}（二选一）, lyrics?:歌词文本（用 abc 时必填）, vocal_audio?:{path,sha256}}：给 vocal_audio 时按人声分轨校准每句时间窗。只读：不写任何文件，其他字段（包括已去掉的 output_path）一律拒绝。',
    response_description: '返回谱面与歌词的逐句映射（abc_sha256、lyrics_sha256、alignment、lines、total_bars），给 vocal_audio 时带 calibration（scale、offset_s、median_residual_s、detection）。映射只在 stdout，要留档由调用方自己保存。',
    recovery: [RERUN_READ + '带了 output_path 等多余字段被拒时，去掉它重跑。'],
  },
  'music-eval prescreen': {
    request_description: '--input-file 是 JSON：{track_id, plan_bundle:{path,sha256} 或 abc:{path,sha256}, lyrics, vocal_audio:{path,sha256}}：对一条轨道的人声分轨做逐句音高与起音测量。',
    response_description: '返回 {schema:"music-line-prescreen-v1", manifest_sha256, track_id, audio_sha256, vocal_audio_sha256, lines:[逐句测量], path, sha256}：写 prescreen/<track_id>.json；不计分、不阻断，时间窗可能有零点几秒偏差，仅提示需要细听的句子。',
    recovery: ['按错误信息修正输入后重跑；不计分、不阻断，也不调用模型。'],
  },
  'music-eval production-archive': {
    request_description: '--input-file 是 JSON：{output_dir:新目录, stage?:"generation"（默认）|"final", versions:[{version_id, parent_version_id（首项为 null）, score, audio, plan_bundle?, native_bundle?, vocal?, instrumental?, revision_evidence?, master?}（除 version_id 外每项是 {path, sha256} 引用，score 与 audio 必填）], selected_version_id, mix_receipt 与 final_master（仅 stage=final，且每个版本都要有 vocal 与 instrumental）}：版本链必须完整、父版本先出现。',
    response_description: '返回 {schema:"music-production-archive-v1", stage, complete, selected_version_id, files:{…}, …}，并在 output_dir 里复制各版本音频与计划包、写 archive.json；output_dir 已存在则拒绝。不通过时输出错误信封。',
    recovery: ['换一个全新的 output_dir 重跑；已生成的目录不会被修改。'],
  },
  'music-eval mix-master': {
    request_description: '--input-file 是 JSON：{original_audio:{path,sha256}, vocal_wav:{path,sha256}, instrumental_wav:{path,sha256}, output_dir:新目录, …混音参数}：三条音轨的采样数必须一致；目标 -16 LUFS、真峰上限 -1.5 dBTP。',
    response_description: '返回混音母带收据（含 schema，state=technical_pass_listening_pending）：output_dir 里写新母带和可重放回执；只表示技术通过，仍待用户试听。拒绝时输出错误信封。',
    recovery: ['output_dir 必须是新目录；新流水线的母带由 finish 的链上节点完成，这里只用于独立重混。'],
  },
  'music-eval prepare': {
    request_description: '--input-file 是 JSON：{manifest:{…评测清单：轨道、音频路径与 SHA 等}, output_dir:新评测目录}：输入音频 SHA 须与登记一致。',
    response_description: '返回 {root, manifest_sha256, next}：root 是新建的评测目录（manifest 已冻结），next 提示下一步 music-eval qc --run-dir <root>。目录已存在则拒绝覆盖。',
    recovery: ['换一个不存在的 output_dir；已有评测目录继续用它跑后续步骤。'],
  },
  'music-eval qc': {
    response_description: `返回 {schema:"song-qc-v1", manifest_sha256, created_at, ffmpeg, silence_policy, tracks:[{id, status:"measured"|"failed", …响度/真峰/采样率/时长等测量}]} 并写 qc.json；任一轨 status=failed 时退出码 2。${NEVER_OVERWRITE}。`,
    recovery: ['qc.json 已存在时直接读它；换新评测目录才能重测。'],
  },
  'music-eval pack': {
    response_description: '返回 {directory, count, common_target_lufs}：基于全部通过的质检结果写匿名试听包（统一响度、随机顺序、README）和 listening-map.private.json；试听包已存在则拒绝。',
    recovery: ['先 music-eval qc 且全部轨道 measured；试听包已存在时直接使用，不要重建。'],
  },
  'music-eval listen': {
    response_description: '返回 Runtime 的听审结果（契约 MusicListeningReviewResult 的 result：review_id、state 与评分/证据摘要）并写 reviews/<review_id>/ 全部证据。模型请求由目标 Runtime 发出；结果未知时不得重提，先 music-eval reconcile 对账。',
    recovery: ['结果未知（超时、网络中断）时先 music-eval reconcile --input-file {review_id}，绝不换 review_id 重提。'],
  },
  'music-eval reconcile': {
    request_description: '--input-file 是 JSON：对账用 {review_id}；退役没有观测的听审用 {retire_unobserved:true, review_id, reason}（reason 至少 10 个字符，写明原因）。',
    response_description: '对账返回 {review_id, state:"observed"|"not_submitted"|<收据状态>, can_start_new_explicit_attempt, model_calls:0, reason}：按原始证据重建或关闭，不重新提交模型；退役返回 music-retired-unobserved-review-v1 的核验结果。',
    recovery: ['可重复执行：已重建或已退役的听审返回原结果。'],
  },
  'music-eval audit': {
    request_description: '--input-file 是 JSON：{db_path:Runtime 数据库路径, materials_root:素材存储根目录}：以只读快照比对评测目录与数据库、素材字节。',
    response_description: `返回 {schema:"song-store-audit-v1", created_at, manifest_sha256, db_path, mode:"read_only_snapshot", songs, findings, attempt_denominator:"not_reconstructed", cost_accounting:"not_reconstructed"} 并写 store-audit.json；${NEVER_OVERWRITE}。`,
    recovery: ['store-audit.json 已存在时读它；不会修改数据库或素材。'],
  },
  'music-eval compare': {
    response_description: `返回 {schema:"song-derivative-comparison-v1", manifest_sha256, pairs:[母带衍生轨与父轨的比较]} 并写 derivative-comparison.json；要求采样率、声道、帧数一致。`,
    recovery: ['本地计算，不调用模型；先 music-eval qc 确认各轨参数。'],
  },
  'music-eval report': {
    response_description: '返回 {schema:"song-evaluation-report-v1", manifest_sha256, created_at, scope:"existing_artifacts_diagnostic", quality, parent_checks, reviews, unresolved, failed_reviews, review_states, …} 并写 report.json 与 report.md：重算证据，不给发行结论。',
    recovery: ['重算证据，可重跑；听审有 unresolved 时先 music-eval reconcile。'],
  },
  'music-eval benchmark': {
    request_description: '--input-file 是 JSON：{schema:"song-benchmark-v1", tasks:[…至少一项，每项含 outcome 和尝试台账], currency?}：纯计算，不读文件、不调用模型。',
    response_description: '返回 {schema:"song-benchmark-result-v1", evidence_level, currency, planned_tasks, accepted_tasks, pending_tasks, first_pass_rate, budget_success_rate, …}：按任务汇总一次通过率、成本与耗时；不写文件。',
    recovery: [RERUN_READ + 'schema 不是 song-benchmark-v1 或 tasks 为空时拒绝。'],
  },
  'music-eval rubric': {
    response_description: '返回冻结的三层三档评分量表目录 {rubric_version, score_meaning, unknown, layers:{rule, agent, human}, criteria, sources, music_scale_policy}。纯读取。',
    recovery: [RERUN_READ],
  },
  'music-eval rubric-init': {
    request_description: '--input-file 可选，JSON：{agent_protocol?:"optional"|"blind_brief_v1"|"dual_model_consensus_v1", profile?, creation_dimensions?:boolean, line_checks?:boolean}，其它键会被拒绝；不给就用默认（agent_protocol=optional，不要求模型双审）。',
    response_description: '返回 {plan:{schema:"music-quality-plan-v2", rubric_version, agent_protocol, agent_roles, …}, sha256}，并写 quality-plan-v2.json 和 43 项细查目录；历史批次保持其冻结协议，不覆盖。',
    recovery: ['plan 已冻结后再跑会拒绝覆盖；要换协议就新建评测目录。'],
  },
  'music-eval rubric-doc': {
    response_description: '返回 {path, rubric_sha256}：把本批次冻结量表导出为 rubric-standards-v2.md（派生视图，不替换冻结的计划）。',
    recovery: ['可重跑；读取本批次已冻结的量表（music-eval rubric-init 创建）。'],
  },
  'music-eval quality-report': {
    response_description: '返回 {schema:"music-quality-report-v2", rubric_version, rubric_sha256, closure_sha256, score_meaning, tracks, unresolved_reviews, failed_reviews, approval_authority:false, creation_dimension_coverage, …} 并写 quality-report-v2.json（和 .md）：重算三层三档量表、模型听审与真人证据。',
    recovery: ['可重跑；未知听审 unresolved_reviews 不为空时先 music-eval reconcile。'],
  },
  'music-eval human-plan': {
    request_description: '--input-file 是 JSON：{track_id:要抽查的轨道}。',
    response_description: '返回 {bundle:真人试听采样计划, form_path:待用户填写的表单 human-form-*.json, instruction}：写 human-sample-*.json 与 human-form-*.json。分数必须由真人填写，Agent 不得自填。',
    recovery: ['表单已存在时不覆盖；把 form_path 交给用户填写后由用户本人记录。'],
  },
  'music-eval human-record': {
    request_description: '--input-file 是 JSON：{review_id, track_id, sampling_plan_sha256, closure_sha256, observed_windows, observation_notes, dimensions}，内容来自用户填好的 human-form 表单；真人身份凭据只通过环境变量 ACP_SOP_HUMAN_TOKEN 提供，不进请求 JSON。',
    response_description: '返回 {receipt:真人试听回执（写入 human-reviews/<review_id>.json）, report:重算后的 music-quality-report-v2}。没有真人身份凭据时拒绝；Agent 不得代填。',
    recovery: ['缺凭据时请用户在有真人身份凭据的环境里记录，Agent 不得代填，也不要换 review_id 重复登记。'],
  },
  'music-eval development': {
    request_description: '--input-file 可选，JSON：{track_id?:只审这一条轨道}；不给就审全部轨道。',
    response_description: '返回 {schema:"song-development-measurements-v1", manifest_sha256, tracks:[{track_id, audio_sha256, duration_sec, energy_windows, channel_relations, authored_text, observed_text, …}], approval_authority:false, limitations} 并写 development-measurements.json：只提示，不替代听审。',
    recovery: ['可重跑；RMS 能量不是情绪或高潮判断，发展与停滞必须靠听。'],
  },
  'music-eval quality-profile': {
    request_description: '--input-file 可选，JSON：{config_path:要审核的生成配置文件路径}；不给就输出当前冻结的品质策略。',
    response_description: '无输入时返回冻结的音乐生成品质策略；给 config_path 时返回 {policy, checks:[{field, expected, actual, state:"matches_baseline"|"needs_review"|"unknown"}], state:"baseline_parameters_match"|"needs_review", audio_quality_verified:false, highest_possible_quality_proven:false}。state 为 needs_review 时退出码 2。',
    recovery: [RERUN_READ],
  },
  'music-eval strategy-check': {
    request_description: '--input-file 可选，JSON：{song_created_at?:ISO 时间, existing_release?:boolean}，用来判断新歌策略是否适用于某首歌；不给就检查当前策略本身。',
    response_description: '返回 {schema:"music-release-strategy-check-v1", policy_path, policy, applied, new_song_plan, contract_accepted:false, external_submission:false, existing_song_records_written:false, verification_only:true}：只读核对，不改变历史作品或接受合同。',
    recovery: [RERUN_READ],
  },
};

/** Existing contracts (names as `acp schema list` prints them) that really describe a command's body or result; applied to the command spec when it has none. */
export const MUSIC_EVAL_SCHEMA_LINKS_A: Record<string, { input_schema?: string; output_schema?: string }> = {
  // the CLI parses this body with LegacyMusicStemsInput; the listen body is the `input` of MusicListeningReviewRequest
  'music-eval separate-stems': { input_schema: 'LegacyMusicStemsInput' },
  'music-eval listen': { input_schema: 'MusicListeningInput' },
};
