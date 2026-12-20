import type { GeneralHelpNote } from '../general-help-types.ts';

// Offline help notes of the mv commands. Data only (command-registry / general-command-help load it): no imports besides the note type, no Runtime, no file access.
// Keys are complete CLI command names. A note says what stdout holds (response_description) and, for the commands that read a file instead of --input-file, what that file holds (request_description).
// Every mv result is the envelope {schema, ok, state, exit_code, next:{actor, action, detail, command?}} (contract MVCommandResult); a refusal adds {code, message, fix}.
// The text below names only the fields the handlers really print.
const ENVELOPE = '外层都是 {schema, ok, state, exit_code, next:{actor, action, detail}}；被拒绝时再加 {code, message, fix}';
const NO_BODY = { request_kind: 'none' as const };
const SAME_COMMAND = '同一条命令可以原样重跑：台账、幂等键和 run.lock 保证不重复提交、不重复付费；另一个进程持锁时返回 state=in_progress、code=MV_RUN_LOCKED、退出码 24。';

export const MV_HELP: Record<string, GeneralHelpNote> = {
  'mv doctor': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-doctor-v1，state=ready|not_ready，checks=[{id, ok, detail, fix}]（Runtime、自有工作流、付费策略、native_av 审查路由、OMP 锁、SyncNet 哈希、ffmpeg/ffprobe、字幕字体、磁盘），paid_policy（mv_generation 的模式与上限），checked_at。任一检查不通过则 ok=false、退出码 2，next.detail 逐项给出修正办法。`,
    recovery: ['只读（除 --write-syncnet-config 外不写文件），可随时重跑。按 checks 里 ok=false 的 fix 修好后再跑，通过后才 acp mv source-lock。'],
  },
  'mv source-lock': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-source-lock-result-v1。成功返回 {reused, run_root, song_id, version_id, slug, title, scope, aspect_ratio, aspect_decided_by, project_id, master/vocal/instrumental:{material_id, sha256, samples}, srt, release_manifest_sha256, source_lock_sha256}，state 为运行当前阶段（首次是 source_locked）。--dry-run 返回 would_write 清单，不写文件。画幅缺失时退出码 2，要先问用户。`,
    recovery: [SAME_COMMAND, '同一 run_root 换了歌曲、版本或画幅会被拒绝：换新的 run_root；不要手改 source-lock.json。'],
  },
  'mv window': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-window-result-v1。成功返回 {scope, aspect_ratio, candidates:[候选摘要], selection:{scope, selected:{start_frame, end_frame, basis, candidate_index}}, best_of}，state=window_selected。--dry-run 只列候选（considered、would_prepare），不写文件；--scope full 取整曲窗口，不枚举候选。已选过窗口时返回 reused=true。`,
    recovery: [SAME_COMMAND, '--select 的编号必须是候选编号：先 --dry-run 看候选列表。窗口已选定后不要改，要换窗口就新开 run_root。'],
  },
  'mv plan': {
    request_kind: 'none',
    request_description: '--plan-file 指向导演方案 JSON，不是 --input-file，也不走标准输入：schema_version 为 2 的按契约 MVDirectionPlanV2（acp schema get MVDirectionPlanV2 看结构），为 1 的是旧版 MVDirectionPlan。校验对照 source-lock、已选窗口、画幅记录和实测人声段；演唱镜头只能用所选歌手人物规范卡里的参考图。',
    response_description: `${ENVELOPE}；schema=mv-plan-result-v1。返回 {plan_version, plan_sha256, plan_path, shots, window, aspect_ratio, generation, warnings, diff, input_hashes, max_paid_submissions, lip_sync:{shots, lip_sync_shots, share, warnings, mv_type, shot_warnings, refusal(永远是 null，只为输出只增不删而保留)}, singer, site, scene_only, mv_type, invalidated_shots, storyboard:{storyboard_id, confirmed, estimate}, estimate}；已有相同方案时返回 reused=true。方案冻结后 next.actor=user 表示要用户在页面确认分镜和费用估算。页面上有用户待处理的分镜修改时（相同方案重跑）state=storyboard_edits_pending、storyboard.edits 列出修改、next.actor=agent 要按修改重排（退出码 0，等 Agent 的活）。--type 给了跳舞（MV_TYPE_UNSUPPORTED）或中途换类型（MV_TYPE_CHANGED）退出码 2。--dry-run 只校验，不冻结。`,
    recovery: [SAME_COMMAND, '方案被拒绝时按 message/fix 改方案文件重跑；方案升版会把输入变化的镜头已有版本归档（不删除）、作废未付费的已准备提交。', '对口型逐镜决定，没有占比规则：lip_sync.warnings 只有一条软提示（演唱 MV 一个口型镜头都没有），lip_sync.shot_warnings 是页面上的两类提示（间奏上开了对口型、没有人物的镜头开了对口型；已冻结的方案不会有）。', '页面上有用户的未处理修改时，没照做的新方案被拒（MV_STORYBOARD_EDITS_NOT_APPLIED，列出镜头），什么都不写。'],
  },
  'mv prepare': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-prepare-result-v1。返回 {project_id, site, workflow:{workflow_id, revision, runninghub_workflow_id}, prepared:[每个镜头的节点、素材和报价], skipped, validation:{ok, issues}, compile:{snapshot_id, graph_revision}, paid_submissions_if_confirmed, max_successful_versions_per_shot, caps_available, submit}。只做免费准备，没有授权、没有付费；--dry-run 返回 would_prepare，不写任何东西。没有可准备的镜头时 prepared=[] 并带 note。`,
    recovery: [SAME_COMMAND, '已准备且输入未变的镜头不会重复准备；输入变了请先 acp mv plan 升版。'],
  },
  'mv confirm': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-confirm-result-v1。返回 {authorized:[已授权的镜头次], already_authorized, warnings}，只授权、不提交。--dry-run 返回 {quotes:[{shot, attempt, node_id, idempotency_key, basis, blocked, mode, target_key, expected_submissions, token_allowed, confirm_token, cap}], would_authorize, blocked}，不授权、不付费。用户还没在页面确认分镜时退出码 21；服务端 PAID_* 拒绝退出码 27/28/29（写进 submission.json，不重试）。`,
    recovery: ['先 --dry-run 看报价与 confirm_token；PAID_* 拒绝不要重试，按 next 里的错误码说明处理。', '已授权的镜头列在 already_authorized，重跑不会重复授权。'],
  },
  'mv resume': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-resume-result-v1。提交已授权的镜头、轮询 job、成功后取回，返回 {polls, changed, timed_out, streaming, slots:{max_active, active, free}, shots:[{shot, next, attempt, job_status, actions}], alerts, refusals:[{shot, attempt, code, message}], held, limits}。带 --until-change 时每次轮询先向 stdout 输出一行 NDJSON {at, event:"poll", n, phase, exit_code, changed, slots, shots, alerts}，最后一行才是上述结果。退出码：0 无事可做、24 有任务在跑、25 提交结果未知（code=MV_OUTCOME_UNKNOWN，已冻结不重提）、2 被拒绝或阻断。`,
    recovery: [SAME_COMMAND, '结果未知（25）时不要重提，也不要换键：acp graph provider-tasks <job_id> 看提供方身份，再 acp mv reconcile --run-root <R>。'],
  },
  'mv status': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-status-v1。只读返回 {run_tag, route, requested_target, song_id, aspect_ratio, scope, plan, mv_type, blocked_reason, storyboard_edits（页面上有待处理的分镜修改时才有）, shots:[每镜状态、版本、尝试、job 状态], jobs, alerts, caps, caps_available, slots, lock:{held, pid, alive, at}, progress:{shots_total, shots_settled, jobs_in_flight}, spend:{coins:null, successful_versions_counted_by_server}, estimated:false, run_status（契约 MVRunStatus）, stall_minutes, limits, checked_at}。--watch / --until-change 每次轮询先输出一行 NDJSON {at, event:"status", n, phase, exit_code, shots, alerts}，最后一行带 polls、changed、timed_out、streaming:true。退出码：25 有未知结果、2 被阻断、21 等用户、24 有进行中的镜头、0 其余。`,
    recovery: ['只读，可随时重跑；不写任何文件。stall 告警或退出码 25 时按 next 走 acp mv reconcile。'],
  },
  'mv reconcile': {
    request_kind: 'none',
    request_description: '--identities-file 是 JSON {"original_tasks":[{"node_run_id","external_task_id","request_hash"}]}：供应商任务身份，graph reconcile-cloud 所需（先用 acp graph provider-tasks 看原任务）；--native-input-file 是 JSON，内容按对应 media-review reconcile-* 命令的输入契约（只在带 --native 时读取）。两者都不是 --input-file。',
    response_description: `${ENVELOPE}；schema=mv-reconcile-result-v1。返回 {items:[{kind:attempt|review|native, target, outcome, detail, data?}], resubmitted:false}：outcome 取 resolved / in_progress / still_unknown / needs_identities / none_found。没有结果未知的项时 items=[] 并带 note。退出码：25 仍有未知项，24 原任务仍在运行，0 已对账（成功的任务再 acp mv resume 取回）。绝不重提、绝不重审。`,
    recovery: ['needs_identities：先 acp graph provider-tasks <job_id> 取供应商身份，再带 --identities-file 重跑；缺什么会在 items[].detail 里列出来。', '仍未知时保持冻结，把情况告诉用户，不要新建任务。'],
  },
  'mv fetch': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-fetch-result-v1。返回 {fetched:[{shot, attempt, outcome, reasons, ...}]}，outcome 含 invalid_output / already_invalid（其余为成功取回）。产出无效（帧数、尺寸、帧率、时长或解码不符）时 code=invalid_output、退出码 2，并带 message/fix；无效产出仍占服务端成功版本数。没有等待取回的任务时 fetched=[] 并带 note。`,
    recovery: [SAME_COMMAND, '无效产出不能重取；由 acp mv prepare 为该镜头准备下一次（版本上限未满时）。'],
  },
  'mv syncnet': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-syncnet-result-v1。按镜头版本：{target:{kind:"shot", shot, version}, applicable, status:pass|grey|fail|not_measurable|not_applicable, reused, raw, deliver, thresholds, report_path}（表演镜头 act 不评分，status=not_applicable）；按整片：{target:{kind:"assembly", assembly}, aggregate, segments:[{shot, ...}], skipped, reused}。fail 时 code=MV_SYNCNET_FAIL、退出码 2（账本已记录，作为返修依据）。数值只进报告和排名，不进审查标准。`,
    recovery: [SAME_COMMAND, 'not_measurable 表示没有人脸轨道、无法测量：保留结论供人工接受，不要当作通过，也不要当作失败。'],
  },
  'mv review': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-review-result-v1。返回 {target, review:{...回执摘要}, already_reviewed}；state=review_passed | review_not_passed（code=MV_REVIEW_NOT_PASSED）| review_unavailable（技术失败共 3 次后，code=MV_REVIEW_UNAVAILABLE）| reconcile_required（结果未知，退出码 25，code=MV_REVIEW_UNKNOWN，带 ledger_id、node_run_id）| in_progress（别处在审，退出码 24，code=MV_REVIEW_BUSY）| retry_later（Runtime 排空，退出码 26）。一个对象只认一份有效报告，不会重复审查。`,
    recovery: ['结果未知时 acp mv reconcile --run-root <R> --review <ledger_id>，绝不重审。', '同一对象已有有效报告时直接返回它（already_reviewed=true）。'],
  },
  'mv rework': {
    request_kind: 'none',
    request_description: '--prompt-file 是纯文本提示词文件；--keyframe-file 是图片文件；--seed 是整数；--issues 是返修原因文字。至少给提示词、首帧、种子之一（与契约 MVReworkInput 的约束一致）；它不读 --input-file。',
    response_description: `${ENVELOPE}；schema=mv-rework-result-v1。返回计划视图（shot、attempt、seed、prompt_sha256、keyframe_sha256、issues）加 {status, quote, paid:false, validation:{ok, issues}}：建好下一次尝试的节点，没有授权、没有付费。--dry-run 返回 {would_prepare, prompt_check, writes:"none", paid:false}。镜头的下一步不是 agent_rework、或成功版本数已满时被拒绝。`,
    recovery: ['先 --dry-run 看 prompt_check 是否通过；准备好后 acp mv confirm 授权，再 acp mv resume。'],
  },
  'mv subtitles': {
    request_kind: 'none',
    request_description: '--style 是字幕样式 JSON（缺省沿用导演方案里的字幕样式），字段均可选：{schema?:"mv-subtitle-style-v1", font_file?:自备字体文件路径, style?:{style_id, font_id, font_family, font_size, margin_v, position_y, ...}, wraps?:{歌词句子: [两段以上能拼回原句的文字]}, timing_srt?:对齐用 SRT 路径}，不认识的键会被拒绝；它不读 --input-file。',
    response_description: `${ENVELOPE}；schema=mv-subtitles-result-v1。返回 {reused, subtitles:{...文件视图（subs.srt、subs.ass、subs.json 与字体）}, cues:[字幕句子映射]}；--dry-run 返回 {would_write, reused, cues}，不写文件。字体缺失或句子越界时 code=MV_SUBTITLES_<原因>、退出码 2。字幕只烧录在成片里，纯享版没有。`,
    recovery: [SAME_COMMAND, 'cue_overflow：用 --style 的 wraps 指定换行或缩小字号；window_cuts_cue：窗口边缘切断了一句歌词，要换窗口（新开 run_root）。'],
  },
  'mv assemble': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-assemble-result-v1。返回 {assembly, purpose:technical_rehearsal|release_candidate, upscale, picks, outputs（mv.mp4、mv-clean.mp4、cover.jpg、回执）, output_size, probe, loudness, timeline, verify_cuts:{ok, checks, skipped_blend_frames}, pcm_exact, assemblies_used, stage}；state=assembled 或 assembly_verify_failed（code=MV_PCM_MISMATCH / MV_VERIFY_CUTS_FAILED，退出码 2，这一版已记录）。--dry-run 返回 would_assemble，不渲染。`,
    recovery: [SAME_COMMAND, '同一镜头版本组合不会重复组装；没通过核验时换一组 --pick 重新组装。technical_rehearsal 只用来核对剪辑，要出片用 --upscale local。'],
  },
  'mv qc': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-qc-result-v1。返回 {assembly, report_path, checks:{full_decode, one_audio_track, dimensions, fps, duration, pcm_exact, cuts_verified, subtitles_checked, true_peak_ok, content_clean}, findings, loudness, probe, syncnet:{aggregate, segments, reused}, best_of, spend}；完整报告写入 assembly/a<k>/qc-report.json（契约 MVQCReport）。content_clean 是逐镜画面检查：一个镜头内部出现硬切为 false；运动卡顿（固定间隔的近似重复帧）、同一场景切点亮度跳变、可能的闪光只作“提示：”写进 findings，逐镜数值在 assembly/a<k>/content-scan.json。state=qc_done 或 qc_failed（code=MV_QC_FAILED，退出码 2）。`,
    recovery: ['本地免费，可重跑；失败时按 findings 处理（常见：acp mv assemble 换一组 --pick；镜头内部硬切就换那个镜头的其他版本或返修），整片最多 3 版。“提示：”开头的要逐条看对应时码的画面再决定。'],
  },
  'mv propose': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-propose-result-v1。成功返回 state=awaiting_human_confirmation、退出码 21，{proposal:{...摘要, proposal_digest, mv_material_id, cover_material_id, path}}，next.actor=user（用户在歌曲流水线页面点「确认 MV」或「不认可」）。用户已确认同一提议时 state=confirmed、退出码 0（带 confirmation）。--dry-run 返回 would_propose、would_upload，不登记。`,
    recovery: [SAME_COMMAND, '没通过技术检查、technical_rehearsal 或未选定的整片不能提议：先 acp mv qc。Agent 不调用任何确认接口。'],
  },
  'mv confirmation': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-confirmation-result-v1。只读返回 {song_id, decision:approve|reject|null, record, note}：state=confirmed（退出码 0）| awaiting_human_confirmation（21，用户还没点）| no_proposal（21，还没有提议）| user_rejected（2，code=MV_USER_REJECTED，备注原样在 note，next.actor=agent）。CLI 不写任何用户决定。`,
    recovery: ['只读，可随时重跑；给 --run-root 时会把结果同步进本地 mv-state。'],
  },
  'mv approve': {
    ...NO_BODY,
    response_description: '人类专属命令，CLI 一律拒绝：返回 {schema:"mv-approve-result-v1", ok:false, state:"human_only", code:"AGENT_POLICY_VIOLATION", message, fix}，退出码 22，不发出任何请求。确认 MV 只能由用户在歌曲流水线页面点「确认 MV」；要知道用户有没有确认，用 acp mv confirmation。',
    recovery: ['不要重试，也不要绕过：请用户在页面确认，然后 acp mv confirmation 读取结果。'],
  },
  'mv attach': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-attach-result-v1。成功返回 {already_attached, ...视图（video、attachment 路径等）, receipt:"attach/attach-receipt.json"}，next.actor=user（是否发布由用户决定）。用户还没有确认时 state=awaiting_human_confirmation、code=MV_NOT_CONFIRMED、退出码 21。--dry-run 返回 {would_attach, already_attached}，不复制文件。发行清单不改，不上传。`,
    recovery: [SAME_COMMAND, '目标已有同名但内容不同的文件会被拒绝覆盖：换 --slug 或请用户处理。'],
  },
  'mv sample': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-sample-result-v1。登记样片 MV 给页面：state=awaiting_sample_confirmation（退出码 21）带 {sample:{sample_id, sample_digest, ...}, final_estimate}；用户点「确认样片」后 state=sample_confirmed（0）带 confirmation:{confirmation_id, created_at, shots}；用户不认可时 code=MV_SAMPLE_REJECTED、state=user_rejected、退出码 2，next 指向 acp mv apply-reject。--dry-run 返回 would_register，不登记。`,
    recovery: [SAME_COMMAND, 'Agent 不调用任何确认接口；等用户在页面点「确认样片」或「不认可」（要点名镜头）。'],
  },
  'mv final': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-final-result-v1。返回 {started:[镜头与认可记录], already_final, final_estimate}：把用户认可的样片直接定为成片（不重新生成、不付费、不建新节点），并写 shots/<S>/final-approval.json。没有用户的「确认样片」记录时 state=awaiting_sample_confirmation、退出码 21。--dry-run 返回 would_start，不写文件。`,
    recovery: [SAME_COMMAND, '之后 acp mv assemble → qc → propose 用这些版本出成片。'],
  },
  'mv apply-reject': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-apply-reject-result-v1。返回 {applied, shots}：用户点名的镜头各获得新的 3 次成功版本额度（旧版本归档、回到样片阶段），其余镜头保留；next 指导为每个镜头写新提示词或换首帧。没有未处理的不认可记录时 applied=[]、pending=0 并带 note。--dry-run 返回 would_apply，不写文件。镜头还有进行中的提交时被拒绝。`,
    recovery: [SAME_COMMAND, '被拒绝时先收尾进行中的提交（acp mv status / acp mv reconcile），再重跑。'],
  },
  'mv clips': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-clips-result-v1。返回 {clip_set_id, clips:[计划中的短视频], selected}：从已确认的成片里本地剪 2-3 段 15-60 秒的短视频并登记到页面；用户还没勾选时 state=awaiting_clip_selection、退出码 21，勾选后 state=clips_selected（0）。用户还没确认 MV 时 state=awaiting_human_confirmation（21）。--dry-run 返回 would_cut，不剪片。`,
    recovery: [SAME_COMMAND, '勾选是页面按钮，Agent 不代选；一个都不选也是有效结果。'],
  },
  'mv drafts': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-drafts-result-v1。把 MV 与用户勾选的短视频存到平台草稿（只存草稿，绝不发布）：成功 state=drafts_saved（next.actor=user 去平台点发布）或 published（平台已核实）；部分失败 state=drafts_incomplete、code=MV_DRAFT_NOT_SAVED、退出码 2，outcomes:[{item, state, draft_id, draft_url, reason, screenshot_material_id}]；--browser-plugin 时 state=awaiting_browser_agent（21）并带 browser_handoff（标准回执路径与任务清单）。--dry-run 返回 would_upload，不打开平台页面。`,
    recovery: ['失败的项不会自动重试，已存成功的不会重复上传：按 outcomes[].state 与 next 处理（未登录要用户先登录平台），再重跑同一条命令。'],
  },
  'mv singer': {
    request_kind: 'none',
    request_description: '除 list/get/delete/restore 外，--file 是 JSON 请求体，按 --action 对应契约：create=CreateSingerInput，guide=SingerAppearanceGuideInput，preference-guide=CandidatePreferenceInput，generate=GenerateSingerCandidatesInput，candidates=RegisterSingerCandidatesInput，card=SingerCardInput（acp schema get <契约名> 看结构）；它不读 --input-file。',
    response_description: `${ENVELOPE}；schema=mv-singer-result-v1，按 --action：list={deleted, singers:[{subject_id, name, state, voice, cover_material_id, card_version, missing, deleted_at}]}；get={singer}；create/restore={singer}；delete={singer:{subject_id}}（移入回收站，restore 找回）；guide={guide}（只返回文本）；preference-guide={preferences}（只返回文本）；generate={generation}（图任务进度）；candidates={set:{set_id, aspect, candidates}}，退出码 21、state=awaiting_pick；card={card:{version, references}}，形象未被用户挑定时 state=awaiting_pick、退出码 21。`,
    recovery: ['generate 用同一请求键重试不会重复提交；get 查看进度。', 'candidates 之后要用户在人物资产库页面点「确认人物形象」，Agent 不能代挑，之后才能写 card。'],
  },
  'mv pipeline': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-pipeline-result-v1。只读返回 {song_id, aspects:[{aspect, tag, started, phase, current_stage, version_id, singer, resume_command, subtitle_style_id, subtitle_style_pending, sample_digest, stages:[{key, owner, state, stalled, waiting_agent, detail}], waiting_user, drafts, closure}]}；--full 再附 pipeline（Runtime 原视图）。waiting_user 非空时 next.actor=user。closure 非空表示这个画幅的运行已按用户的话结束（acp mv close）：没有续跑命令，未完成的阶段都是 skipped。`,
    recovery: ['只读，可随时重跑；Runtime 里还没有这首歌的 MV 时每个画幅 started=false。'],
  },
  'mv subtitle-style': {
    request_kind: 'none',
    request_description: '--file 是 JSON {style_id, sample_digest, font_id?, color?, accent?, position_x?, position_y?, font_size?, font_bold?}：style_id 取 Runtime 已有字幕风格，sample_digest 是当前样片的摘要（acp mv pipeline 的 sample_digest），color/accent 是 #rrggbb，position_x/y 是 0-100，font_size 12-200；不读 --input-file。契约：acp schema get ApplySubtitleAppearanceInput。',
    response_description: `${ENVELOPE}；schema=mv-subtitle-style-result-v1。换风格：返回 {song_id, aspect, style_id, subtitle_style_pending}，state=queued、退出码 24：Runtime 已排队本地重新合成，next.command 是读进度的 acp mv pipeline。--list：state=listed，返回 {styles:[{id, name, genres, description}], fonts:[{id, name}]}（fonts 是 Runtime 宿主上真正装了的字体）。`,
    recovery: ['退出码 24 不是失败：用 next.command 读 subtitle_style_pending，变 false 就完成。', '样片已变化（GRAPH_CONFLICT）时重新 acp mv pipeline 取新的 sample_digest；成片确认后不能再换字幕风格。'],
  },
  'mv close': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-close-result-v1。返回 {song_id, aspect:{同 acp mv pipeline 的一个画幅，closure 是结束记录 {closure_id, reason, note, user_words, superseded_by, closed_by, created_at}}}；state=closed（这次写下了记录）或 already_closed（之前已经结束，返回原记录，没有再写）。`,
    recovery: ['还没开始、已经完成的 MV 不需要结束；有驱动正在推进（RUNTIME_BUSY）时等它停下再结束。', '结束不删除任何记录：用户以后要重新做时，带 --reopen 重跑 acp mv auto，或这个画幅有新的进度、分镜、样片、页面决定、草稿就自动重新打开。'],
  },
  'mv storyboard-edits': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-storyboard-edits-result-v1。只读返回 {song_id, aspect, edits}：state=none（用户没改过，edits=null）、pending（等 Agent 重排）、applied（已按新分镜处理）、stale（用户已清空）。edits={edits_id, status, storyboard_id, plan_digest, shots:[{shot_id, lip_sync?, note?}], note, lines（逐镜一句话）, shot_warnings:[{shot_id, code: instrumental | no_person, message}], updated_at}。pending 时 next.actor=agent、action=replan_storyboard，detail 点名要重排的镜头；其余状态 next 无动作。`,
    recovery: ['只读，可随时重跑。pending：用导演 Skill（mv-storyboard-director）只重排点名的镜头，出新的 v2 方案后 acp mv plan --plan-file <新方案.json>；新分镜推到页面后这条修改读作 applied，用户确认新分镜才能继续，之前不会花钱。', '保存或清空修改是页面按钮（human-only），CLI 不提供。'],
  },
  'mv auto': {
    ...NO_BODY,
    response_description: `${ENVELOPE}；schema=mv-auto-result-v1。把各步骤串起来跑到下一个需要人的地方，返回 {steps:[{step, exit_code, state, code?}], progress:{phase, stage, shots, assemblies}}，停下时再加 stopped_at、stopped_result 和该步骤带出的字段（proposal、decision、sample、storyboard、attached、clips、outcomes 等）。常见 state：plan_needed（要导演方案，退出码 0）、storyboard_edits_pending（用户在页面改了分镜，等 Agent 按 storyboard.edits 重排后重新交方案，退出码 0，next.actor=agent）、awaiting_storyboard_confirmation / awaiting_sample_confirmation / awaiting_human_confirmation / awaiting_clip_selection（21，等用户）、rework_needed、reconcile_required（25，结果未知）、blocked（2）、stalled（2）、run_closed（2，MV_RUN_CLOSED：这个运行已按用户的话结束，只有用户说要重新做才带 --reopen）、done（0）。`,
    recovery: [SAME_COMMAND, '用户在页面做完决定后，重跑同一条 acp mv auto 接着往下走；Runtime 不可达（6）或排空（26）时 next.command 就是要重跑的这条命令。'],
  },
};

/** Existing contracts (names as `acp schema list` prints them) that really describe a command's body or result; applied to the command spec when it has none.
 * Every mv result is the MVCommandResult envelope (passthrough: each command adds its own fields, named in its response note); `mv approve` prints a refusal of its own schema. */
export const MV_SCHEMA_LINKS: Record<string, { input_schema?: string; output_schema?: string }> = Object.fromEntries(
  Object.keys(MV_HELP).filter(key => key !== 'mv approve').map(key => [key, { output_schema: 'MVCommandResult' }]),
);
