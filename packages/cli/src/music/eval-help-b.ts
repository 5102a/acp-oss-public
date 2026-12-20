import type { GeneralHelpNote } from '../general-help-types.ts';

// Offline help notes of the music-eval commands, part B (release-prepare .. release-readback: release preparation, distribution ledger, platform handoff). Data only
// (command-registry / general-command-help load it): no imports besides the note type, no Runtime, no file access. Keys are complete CLI command names. A note says what stdout holds
// (response_description) and what a JSON body holds (request_description) for commands without a named contract. Only fields the handlers really print are named.
// The release-<x> wrappers of publish_cli.py share one failure shape: {code, message, fix} on stdout; exit 2 refused, 6 Python could not start, 10 a read command crashed,
// 25 a write command's outcome is unknown (look with release-status before trying again).
const WRAP_FAIL = '失败时 stdout 为 {code, message, fix}：退出码 2 被拒绝（参数、发行包或 publish_cli 自己的拒绝），6 无法启动 Python，10 只读命令崩溃，25 写入命令结果未知';
const UNKNOWN_FIX = '退出码 25 时先 acp music-eval release-status --slug <slug> 看记录是否已写入，再决定是否重试，不要重复登记。';
const RERUN_READ = '只读，可随时重跑。';
const RELEASES = '--releases-dir 缺省为本机发行目录';

export const MUSIC_EVAL_HELP_B: Record<string, GeneralHelpNote> = {
  'music-eval release-prepare': {
    response_description: '返回 {schema:"music-release-prepare-v1", state, song_id, slug, version_id, dry_run, archive:{state, request_path, output_dir, archive_path, archive_sha256}, manifest:{path, created, backup, changes, needs_user_input, written}, files, evaluation, preflight:{ran, release_ready, findings, pipeline_push}, release_profile, inputs, production_record, next, external_submission:false}；state 取 prepared | dry_run | refused | archive_refused | preflight_error（--preparation-only 时为 preparation_only / preparation_dry_run）。refused 时带 missing 和 message。state 为 prepared 或 dry_run 时退出码 0，其余退出码 2；prepared 但 release_ready 仍为 false 时 findings 就是待办清单。',
    recovery: ['--dry-run 只做请求和预检的预演，不写发行目录、不运行归档。', '需要用户在页面认可并 kind=human 定稿后才能运行；archive_refused 时按 message 修正，目录若已部分生成，换 --slug 或人工清理后重试。'],
  },
  'music-eval release-preflight': {
    request_description: '--input-file 是 JSON：{song_slug:发行目录名（必填）, releases_dir?, db_path?, materials_root?}（后三项是路径文本）。',
    response_description: '返回 publish_cli verify 的预检结果 {schema:"acp-music-release-preflight-v1", slug, created_at, platforms, release_profile, manifest_sha256, assets_ready, production_archive_ready, mix_master_ready, version_archive_ready, release_ready, measurements, findings, checks, historical_exception, external_submission:false, legal_opinion:false}，外加 pipeline_push:{pushed, warning?}（把结果推到歌曲流水线页面，推送失败只给 warning）。release_ready 不是 true 时退出码 2。',
    recovery: [RERUN_READ.replace('只读，', '不提交平台，') + '按 findings 修好发行包（release-prepare / release-normalize）后重跑；发行包有改动要请用户重新授权。'],
  },
  'music-eval release-import': {
    request_description: '--input-file 是 JSON：{project_name, state_path:导入状态文件路径, songs:[{slug, brief:歌曲 brief, files:[{key, path, sha256}]}]}：slug 不得重复，每首歌的 files 里 key 唯一且必须有 key=master，文件 SHA 须与磁盘一致；runtime_url 只允许本机 Runtime。',
    response_description: '返回 {state_path, project_id, songs:[{slug, song_id, version_id, version_sha256, audio_material_id, selected, auto_select, finalized:false}], external_submission:false}：经 SDK 注册素材、创建歌曲与候选版本并选定；写导入状态文件，不定稿。',
    recovery: ['状态文件记录了每一步，原样重跑续用；有 pending 记录（结果未知的变更）时先对账，不要重试。', '输入内容变了会被拒绝：换新的 state_path。'],
  },
  'music-eval release-finalize': {
    request_description: '--input-file 是 JSON：{run_dir:评测目录, receipt_path:核验回执路径}：已有的旧格式回执保持不变，要重来请换新的 receipt_path。',
    response_description: '返回 {schema:"reviewed-release-import-verification-v2", closure_sha256, results:[{track_id, state:"imported_not_finalized", song_id, version_id, candidate, quality_accepted, listening_acceptance, finalized:false, next}], external_submission:false, finalization_performed:false, human_acceptance_claimed:false}：只读核对选版母带，不定稿。任一轨 state 不是 imported_not_finalized 或 quality_accepted 不是 true 时退出码 2。',
    recovery: ['评测证据变了（closure_sha256 不同）会拒绝：保留原回执并换新 receipt_path。', '定稿须用户本人在页面认可并定稿。'],
  },
  'music-eval finalize': {
    response_description: '人类专属命令，CLI 一律拒绝：stdout 为 {code:"AGENT_POLICY_VIOLATION", message, fix}，退出码 22，不发出任何请求。认可与定稿只能由用户在歌曲流水线页面点按钮。',
    recovery: ['不要重试或绕过：先 acp music-eval pipeline-status / acp music-eval acceptances / acp songs get 读出状态，讲给用户，再请用户去页面点按钮。'],
  },
  'music-eval distribution-ledger': {
    response_description: '返回 {schema:"music-distribution-ledger-v1", generated_at, works:[{slug, song_id, title, artist, platforms, agreements, …}], other_acp_songs:[{song_id, title, publication_state:"not_observed", …}], notes}，并重写发行目录下的 distribution-ledger.json 与 .md；只汇总已保存的回执，不向平台提交。无记录不等于未发布。',
    recovery: ['可重跑，视图每次重新生成；执行失败时输出错误信封。'],
  },
  'music-eval distribution-check': {
    request_description: '--input-file 是 JSON：{song_slug, platform, at?:ISO 时间（缺省为现在）}：song_slug 是发行目录名，platform 是平台名（netease|douyin|tencent|bilibili）。',
    response_description: '返回 {slug, platform, at, can_create_new_submission, findings:[{code, detail}], legal_opinion:false}：按发行台账检查该歌在该平台能否新建提交（授权方式、独家计划、未关闭交接等）。can_create_new_submission 不是 true 时退出码 2。',
    recovery: [RERUN_READ + '按 findings 逐项处理后再查；不是法律意见。'],
  },
  'music-eval release-status': {
    response_description: `返回 publish_cli status 的行 {slug, platforms, receipts, distribution_events, distribution_agreements, open_handoffs, historical_exception, manifest_target_status_is_historical:true, live_platform_status_checked:false}；--all 时返回这样的数组。清单里的平台状态是历史记录，不是实时核对。${WRAP_FAIL}。`,
    recovery: [RERUN_READ + RELEASES + '。'],
  },
  'music-eval release-verify-kit': {
    response_description: `返回 publish_cli verify-kit 的行 {slug, state:"verified_draft_bytes", member_count, member_hashes_verified:true, release_ready:false}（--all 时为数组）：草稿 ZIP 成员与当前白名单资产逐字节一致。${WRAP_FAIL}。`,
    recovery: [RERUN_READ + '草稿 ZIP 与资产不符时先 release-normalize 重建草稿 ZIP。'],
  },
  'music-eval release-resolve': {
    response_description: `返回 publish_cli resolve 的发行信息：{slug, manifest_path, title, artist, english_artist, genre, secondary_genre, bpm, key, composer, lyricist, arranger, producer, rights, lrc_content, plain_lyrics, description, description_source, proof_files, proof_zip, mood_tags, scene_tags, ai_declaration, generated_at, …各资产路径}，全部取自发行清单，不猜测署名。${WRAP_FAIL}。`,
    recovery: [RERUN_READ + '清单缺 title 或 artist 时拒绝，先补清单（release-prepare）。'],
  },
  'music-eval release-normalize': {
    response_description: `返回 {schema:"acp-release-normalization-v1", slug, created_at, before_manifest_sha256, after_manifest_sha256, backup_dir, changed_lyric_headers, audio_modified:false, external_submission:false, preflight（发行预检结果）, draft_kit（重建的草稿 ZIP）}：可回滚的清单修补，旧清单与被改的歌词头先备份到 metadata/optimization-backups/。${WRAP_FAIL}。`,
    recovery: [UNKNOWN_FIX, '不改母带，不编造 ID 或认可；改后清单字节变了，已有的「授权发行」随之失效，须请用户重新授权。'],
  },
  'music-eval release-evidence': {
    response_description: `返回 {schema:"acp-production-fingerprint-v1", slug, created_at, facts:[{role, path, size_bytes, sha256}], evidence_kind:"actual_file_inventory", daw_project_verified:false, rights_verified:false, audio_quality_accepted:false, note}，并写 metadata/production-fingerprint.json：只证明当前文件字节，不证明工程文件、版权或制作时间。${WRAP_FAIL}。`,
    recovery: [UNKNOWN_FIX],
  },
  'music-eval release-audit-lyric-timing': {
    response_description: `返回 {schema:"acp-lyric-timing-structure-v1", slug, audio, krc, duration_seconds, line_count, findings, structure_state:"valid"|"needs_revision", singing_alignment_state:"unverified", scope}，并写 metadata/lyric-timing-structure.json：只检查数值区间结构，不判断词与歌声是否对得上。structure_state 不是 valid 时退出码 2。${WRAP_FAIL}。`,
    recovery: [UNKNOWN_FIX, 'needs_revision 时按 findings 修时间轴，再重跑。'],
  },
  'music-eval release-receipt-record': {
    response_description: `登记成功返回平台观测回执 {schema:"acp-music-platform-observation-v1", id, slug, platform, status, observed_at, manifest_sha256, evidence}，只追加不覆盖。--dry-run 返回 {schema:"music-release-wrap-dry-run-v1", command, publish_cli, slug, platform, releases_dir, valid, checks, writes:false, note}，只校验参数、发行包和证据文件。${WRAP_FAIL}。`,
    recovery: [UNKNOWN_FIX, 'submitted / rejected / published 必须有平台作品 ID 和实际响应或读回证据文件（路径与 SHA256）；prepared / handoff_open 只由 release-run 登记。'],
  },
  'music-eval release-publication-record': {
    response_description: `登记成功返回发行观测记录 {schema:"music-publication-observation-v1", slug, …输入字段, record_id, recorded_at}；内容完全相同的重复登记返回原记录并带 idempotent_replay:true，冲突内容被拒绝。--dry-run 返回 {schema:"music-release-wrap-dry-run-v1", valid, checks, writes:false, …}。${WRAP_FAIL}。`,
    recovery: [UNKNOWN_FIX, '同一平台、观测时间与证据已有不同记录时不能并存：新情况以新的真实观测另记。'],
  },
  'music-eval release-agreement-record': {
    response_description: `登记成功返回授权协议记录 {schema:"music-distribution-agreement-v1", slug, signature_cryptographically_verified:false, …输入字段, record_id, recorded_at}，只追加不覆盖；未知写 unknown 并保留待核验，不推断合同含义。--dry-run 返回 {schema:"music-release-wrap-dry-run-v1", valid, checks, writes:false, …}。${WRAP_FAIL}。`,
    recovery: [UNKNOWN_FIX],
  },
  'music-eval release-agreement-end': {
    response_description: `登记成功返回终止记录 {schema:"music-agreement-end-v1", …输入字段, record_id, recorded_at}，原授权记录保留不改。--dry-run 返回 {schema:"music-release-wrap-dry-run-v1", valid, checks, writes:false, …}。${WRAP_FAIL}。`,
    recovery: [UNKNOWN_FIX],
  },
  'music-eval release-handoff-close': {
    response_description: `返回 handoff_closed 回执 {schema:"acp-music-platform-observation-v1", id, slug, platform, status:"handoff_closed", observed_at, manifest_sha256, evidence:{kind:"user_close", reason, resolves_handoff_id, submission_confirmed:false}}：关闭一个未登记结果的平台交接，之后才能再次交接。${WRAP_FAIL}。`,
    recovery: [UNKNOWN_FIX, '未关闭交接不止一个时必须用 --handoff-id 指定；已提交或已发布的结果用 release-receipt-record / release-publication-record 登记。'],
  },
  'music-eval release-reconcile-evidence': {
    response_description: `返回数组，每首歌一项，新归档的是 {slug, state:"archived", exact_master_pcm_match, archived_files}，已归档的是 {slug, state:"already_archived", record}：把原任务记录、输入、原始音频和复算后期写进各发行包 proof/actual-production/，并更新清单的 generation_provenance 与 production_evidence（原清单先写进 evidence_dir 备份）。${WRAP_FAIL}。`,
    recovery: [UNKNOWN_FIX, '输入点名的历史回执与文件必须存在且 SHA 一致；已归档的歌返回 already_archived，不重复写。'],
  },
  'music-eval release-qualification-report': {
    response_description: `返回 {report:evidence_dir 下 qualification-summary.md 的路径, tracks, external_publication_performed:false}，并写 evidence_dir/qualification-summary.json 与 .md：把评测目录里的质量报告、QC 与定稿回执汇成发行资料核验摘要。Agent 定稿不放行发行，没有向平台上传。${WRAP_FAIL}。`,
    recovery: [UNKNOWN_FIX],
  },
  'music-eval release-run': {
    response_description: '返回 {schema:"acp-release-run-v1", command, slug, song_id, version_id, authorization:{authorization_id, authorized_at, version_id, release_slug, manifest_sha256}, preflight, platforms:[{platform, state:"stopped_before_final_button"|"refused"|"unknown", status, left_open, user_action:{platform, button, where, who}, handoff_id, browser, run | error}], exit_code, user_action, next}：登记交接后打开有头浏览器，把表单填到最后一步就停，最后的按钮由用户本人点。没有用户的「授权发行」记录（与歌曲、定稿版本、slug、清单字节都对得上）时 code=AUTHORIZATION_REQUIRED、退出码 21；预检不通过 code=PREFLIGHT_FAILED、退出码 2。',
    recovery: ['一个平台一个平台地跑；已到最后一步的平台不要重复 run。结果未知（25）先 release-status 看有没有未关闭的交接。', '用户点完最后的按钮后 acp music-eval release-readback --slug <slug> --record 读回结果；用户不提交就 release-close 并 release-handoff-close 写明原因。'],
  },
  'music-eval release-guard': {
    response_description: '返回 {schema:"acp-release-run-v1", command, slug, song_id, version_id, authorization, preflight, platforms:[{platform, state:"guard_passed", guard:{…授权卡与「授权发行」}}| {platform, state:"refused", stage, error}], exit_code}：不打开浏览器，不登记交接，只回答能不能开始这个平台的交接。没有用户的「授权发行」记录时 code=AUTHORIZATION_REQUIRED、退出码 21；预检不通过 code=PREFLIGHT_FAILED、退出码 2。',
    recovery: [RERUN_READ + '通过后才 acp music-eval release-run。'],
  },
  'music-eval release-close': {
    response_description: `返回 {platform, slug, closed, how, left_open, reason?, state_file?}：关掉 release-run 留在最后一步的浏览器页面（先经调试端口正常关闭，仍在时仅当进程仍带着记录的用户数据目录才按进程号结束）。没有记录或浏览器已不在是正常的 closed:false；只有仍开着的浏览器关不掉才退出码 2。只关窗口，不登记回执，不动交接。${WRAP_FAIL}。`,
    recovery: ['可重复执行；腾讯音乐人用的是用户自己的 Chrome，不由 runner 关闭，请用户自己关标签页。'],
  },
  'music-eval release-readback': {
    response_description: `返回 {schema:"acp-music-readback-v1", slug, title, observed_at, read_only:true, external_submission:false, recorded, results:[{platform, state, platform_work_id, evidence_path, reason, observed_at, source_url, title, evidence_sha256}]}：打开已登录的作品列表只读取，不点任何按钮、不提交；登录失效等情况 state 为 readback_blocked 并带 reason。不加 --record 不写任何东西，加 --record 把结果登记为发行台账记录。${WRAP_FAIL}。`,
    recovery: ['--record 登记的结果未知（25）时先 release-status 核对再重试；平台没登录要请用户先登录，不要重复登记。'],
  },
};

/** Existing contracts (names as `acp schema list` prints them) that really describe a command's body or result; applied to the command spec when it has none. */
export const MUSIC_EVAL_SCHEMA_LINKS_B: Record<string, { input_schema?: string; output_schema?: string }> = {
};
