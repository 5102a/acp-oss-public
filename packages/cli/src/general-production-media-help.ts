import { z } from 'zod';
import {
  AudioBundleManifest, AudioSliceRequest, H3MotionCrop, H3MotionGeometryInput,
  H3MotionPreprocessInput, H3RGBMotionInputs, MediaRelativePath, MediaSHA,
  ProductionPackageRequest, ReferenceVideoContract,
} from '@acp/contract';
import type { GeneralHelpNote } from './general-help-types.ts';

// Display-only help. These schemas never parse or dispatch a production request.
// Keep worker-produced, format-dependent results descriptive rather than inventing
// a uniform response schema that the Python tools/ffprobe do not promise.
const nonempty = z.string().min(1).refine(value => value.trim().length > 0, '不能为空白');
const count = z.number().int().nonnegative();
const size = z.object({ width: z.number().int().positive(), height: z.number().int().positive() });
const identity = z.object({ path: z.string(), sha256: MediaSHA });
const wrapped = (tool: string, result: z.ZodTypeAny) => z.object({
  tool: z.literal(tool), execution_status: z.literal('succeeded'), result,
});
const audioReport = z.object({
  ok: z.literal(true), evidence_stage: z.literal('pcm_exact'), samples: count,
  sample_rate: z.literal(48000), channels: z.literal(2), segment_count: count,
  duration_seconds: z.number().nonnegative(), pcm_matches_master: z.literal(true),
});
const packageReport = z.object({
  ok: z.literal(true), evidence_stage: z.literal('package_integrity'),
  media_review_verified: z.literal(false),
});

export const PRODUCTION_MEDIA_REQUEST_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'production-media validate-reference': ReferenceVideoContract,
  'production-media prepare-audio': AudioSliceRequest,
  'production-media validate-audio': AudioBundleManifest,
  'production-media export-package': ProductionPackageRequest,
  'production-media probe': z.object({ source: MediaRelativePath }).passthrough(),
  'production-media verify-frames': z.object({ output: nonempty }).passthrough(),
  'production-media motion-contract': H3RGBMotionInputs,
  'production-media motion-geometry': H3MotionGeometryInput,
  'production-media motion-preprocess': H3MotionPreprocessInput,
  'production-media motion-backend': z.object({}).passthrough(),
  'production-media motion-finalize-audio': z.object({
    source: nonempty, source_sha256: MediaSHA, audio: nonempty, audio_sha256: MediaSHA,
    output: nonempty, width: z.number().int().safe().positive(),
    height: z.number().int().safe().positive(), frames: z.number().int().safe().positive(),
    fps: z.literal(24), diagnostic_nonstandard_aspect: z.boolean().optional(),
  }).strict(),
  'production-media motion-duration-plan': z.object({ frames: z.number().int().safe().min(5).max(2_400_000) }).strict(),
  'h3 preflight': z.object({ contract: MediaRelativePath }).passthrough(),
};

export const PRODUCTION_MEDIA_RESPONSE_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'production-media validate-reference': z.object({
    ok: z.literal(true), evidence_stage: z.literal('structural'),
    observed_media_verified: z.literal(false), mode: ReferenceVideoContract.shape.mode, segment_count: count,
  }),
  'production-media prepare-audio': audioReport.extend({ manifest: MediaRelativePath, manifest_sha256: MediaSHA }),
  'production-media validate-audio': audioReport,
  'production-media export-package': packageReport.extend({
    output: MediaRelativePath, zip: MediaRelativePath, zip_sha256: MediaSHA,
    package_index_sha256: MediaSHA, segments: count, submission_performed: z.literal(false),
  }),
  'production-media verify-package': packageReport.extend({ file_count: count }),
  'production-media motion-geometry': wrapped('motion-geometry', z.object({
    aspect: z.enum(['16:9', '9:16']), target_megapixels: z.number().positive(),
    output_size: size, actual_megapixels: z.number().positive(), reference_size: size,
    crop: H3MotionCrop, pixel_difference_fraction: z.number(), requires_user_alignment: z.literal(true),
    pose_and_crop_safety_reviewed: z.literal(false), scope: z.literal('geometry_proposal_only_no_generation'),
  })),
  'production-media motion-finalize-audio': wrapped('motion-finalize-audio', z.object({
    status: z.literal('technical_pass_visual_review_pending'),
    video: identity.extend({ width: z.number().int().positive(), height: z.number().int().positive(), frames: z.number().int().positive(), fps: z.literal(24) }),
    original_audio_packets: count, all_original_packets_unchanged: z.literal(true),
    video_stream_copied: z.literal(true), source: identity, original_audio: identity,
    scope: z.literal('CPU lossless stream assembly; no inference or semantic acceptance'),
  })),
  'production-media motion-duration-plan': wrapped('motion-duration-plan', z.object({
    policy: z.literal('project_reference_max10_latent_continuation'), fps: z.literal(24),
    total_frames: z.number().int().min(5), total_seconds: z.number().positive(), max_reference_seconds: z.literal(10),
    route: z.enum(['single_segment', 'latent_continuation']),
    segments: z.array(z.object({
      index: z.number().int().positive(), mode: z.enum(['first_frame', 'latent_continuation']),
      source_start_frame: count, source_end_frame: count, new_frames: z.number().int().positive(),
      context_frames: count, reference_start_frame: count, reference_end_frame: count,
      requires_previous_generated_latent: z.boolean(),
    })).min(1),
    execution_status: z.enum(['single_segment_plan', 'requires_rgb_latent_execution_binding']),
    scope: z.literal('timeline planning only; no inference or verified latent transfer'),
  })),
};

const errorShape = '失败可能直接返回 {code:string,message:string,fix:string}，没有 result；本地校验/worker 失败退出码为 2。输出 schema 描述成功结果，不把错误伪装成成功 envelope。';
const workerEnvelope = 'stdout 为 {tool:string,execution_status:"succeeded"|"failed",worker_exit_code:number,result:object,...identity}，没有额外 data 包装；worker_exit_code 是子进程状态，外层 failed 时 CLI 退出码为 2。' + errorShape;
const tsEnvelope = 'stdout 为 {tool:string,execution_status:"succeeded",result:object}，不含 worker_exit_code；' + errorShape;
const directReport = 'stdout 直接是报告对象，没有 tool/result/data 包装；' + errorShape;
const readRecovery = ['只读检查不提供 resume；修正输入或文件后显式重跑。检查通过不代表真实媒体或审美验收通过。'];
const claimedOutput = 'output 必须解析为 job-root 内尚不存在的新目录，父目录须已存在；不覆盖旧版本，也不跨链接越界。';
const framesInput = [
  'JSON 对象：必填 source:string（非空，job-root 内相对普通文件），output:string（非空，解析后位于 job-root 内的新目录；祖先链接不可越界）。未知字段当前忽略。',
  '可选 mode:"uniform"|"timestamps"|"adaptive"，ACP 默认 uniform；interval:number（有限 >0，默认 0.5 秒，仅 uniform 生效）；timestamps:number[]（非空，每项有限 >=0，timestamps 模式必填）。',
  '时间戳必须落在视频真实时间区间，取该时刻或之后的第一个解码帧，重复映射去重。可选 max_frames_per_sheet:integer（实际有效 2..64，默认10；Runtime 放行1但 worker 拒绝）、max_sheets:integer（1..8，默认4）、balanced_pages:boolean（默认false）、analysis_fps:number（有限 >0 且 <=240，默认12；uniform 实际采用 1/interval）。',
  'uniform/timestamps 超预算失败，不降低抽帧密度；adaptive 可按预算降密度。ACP 不传递 worker 的 density/start/end/pose_model/sheet_aspect 参数。frames 与 contact 均产生抽帧和联系表。',
].join(' ');
const framesResult = workerEnvelope + ' identity 为 {source_sha256:string,scope:"sampled_frames_and_contact_sheets_not_semantic_review"}。result:{status:"succeeded",output:string（绝对目录）,selection:object,sheet_count:integer,warnings:string[]}；selection 公共字段为 selected_count:integer,budget_limited:boolean,density_scale:number,effective_rate_fps:number,max_gap_seconds:number,omitted_cut_candidates:integer[],page_capacity:integer,full_page_grid:integer[2],pagination:"balanced"|"full_pages",frames_per_sheet:integer[]。adaptive 另有 requested_rate_fps:number,requested_count:integer,planned_count_before_dedup:integer,budget_frames:integer,cut_candidates:integer。完整 source/config/analysis/frames/sheets/acceptance 证据写在输出目录 manifest.json。';

const promptInput = [
  'JSON 对象，有目录与校验两种入口。grammar:true 返回语法目录，此时不需要 text，且不能指定 profile；否则 text:string 必填，trim 后非空，JS length <=100000（本工具预算，不是模型官方上限）。',
  '可选 prompt_format:"standard"|"natural_language" 默认 standard；duration_seconds:number 有限 >0；include_ast:boolean 默认false；language_policy:"review"|"official_en" 默认review；strict:boolean 默认false（存在写作建议 warnings 也判失败）。grammar/include_ast/strict 仅值严格为 true 时启用，现实现未拒绝所有非布尔兼容值。',
  'reference_counts?:{Picture?:integer,Video?:integer,Audio?:integer}，值 >=0，未知 key 会产生检查错误；source_dialogues?:Array<{language:string,content:string}>，standard 下须与对白块数量/次序及原语言原文对应。natural_language 只检查标签和可选素材数量，不核对 duration_seconds、language_policy 或 source_dialogues。',
  'profile? 仅允许 "h3-rgb-four-ref"，要求 standard、grammar 不为true。此时 resources?:{first_frame?:boolean,character_card?:boolean,reference_video?:boolean,original_audio?:boolean,continuous_shot?:boolean}，五项各默认true，resources 拒绝未知字段；reference_video 和 continuous_shot 必须true，first_frame/character_card 至少一个true。',
  '固定 profile 的 duration_seconds 默认10且 <=10；reference_counts 若提供必须恰好为派生的 Picture/Video/Audio 三项数量，文本须与固定模板相等（换行规范化并 trim）。resources 在没有 profile 时不参与解析。顶层未知字段当前忽略；本说明不收紧现有执行校验。',
].join(' ');
const promptResult = [
  workerEnvelope,
  'result 按模式分支，不能用单一 passed-only 对象：grammar 目录含 version:string,sources:Record<string,string>,verified_date:string,fields:object,prompt_formats:object,labels:object,task_types:object,relationships:object,alignments:object,shots:object,camera_motions:string[],camera_modifiers:string[],cuts:string[],user_requested_transitions:string[],keyframe_phrases:string[],speech:object,visible_text:string,style_examples_not_closed_enum:string[],advice:object,scope:string；目录没有 passed/error_count。',
  'standard 含 validator_version:string,offset_units:"unicode_codepoints",mode:"base"|"ref",passed:boolean,error_count:integer,warning_count:integer,field_order:string[],shot_count:integer,alignment:string|null,errors:object[],warnings:object[],review_required:string[],scope:string,sources:Record<string,string>,ast_node_count:integer,ast?:object。常规 issue 为 {code,message,line,col,start,end,suggestion}，位置是 Unicode codepoint，不是 UTF-16 offset。',
  'natural_language 含 validator_version:string,prompt_format:"natural_language",mode:"natural_language",passed:boolean,error_count:integer,warning_count:0,errors:object[],warnings:[],offset_units:"unicode_codepoints",references:object[],reference_inventory_checked:boolean,prose_checked:false,scope:string,not_checked:string[],review_required:string[],ast?:object；该分支 issue 无 suggestion 保证。',
  '固定 profile 在 standard 上增加 profile:"h3-rgb-four-ref",template_matched:boolean 并更新 passed/errors/error_count/scope；FIXED_TEMPLATE_MISMATCH issue 只有 code/message，位置不能全部设为必填。strict 且有 warnings 时另加 strict_advice_failure:true，可出现 passed:false 但 error_count:0。worker 输入异常 result 可缩为 {passed:false,error_count:1,errors:[{code:"CHECKER_INPUT_ERROR",message:string}]}。',
].join(' ');

const preflightInput = [
  'JSON body 为 {contract:string}，必填非空，文件须为 job-root 内相对普通 JSON 文件；未知 body 字段当前忽略。以下描述 contract 文件本身，并非另一层命令 body。',
  '文件根为对象：schema 固定 "drama-segment-consistency-v1"；delivery:{source_width:number,source_height:number,output_width:number,output_height:number,target_aspect_ratio:string,resize_policy:"none"|"crop"|"pad",sample_aspect_ratio:"1:1"}。源尺寸须正32倍数、输出尺寸须正，输出比例误差 <=0.1%；源比例不符须明确 crop/pad。worker 当前会用 int() 转换尺寸。',
  'character_registry 必须非空对象，键为角色ID，每值 {voice_ref:string,states:Record<string,{reference_sheet:string}>}，states 非空。segments 必须非空对象数组；每段包含 id:string（须唯一）、duration_sec?:number、characters:string[]（唯一）、speakers:string[]（唯一，最多3）、character_states:Record<string,string>（键精确等于 characters，值为已注册状态）。',
  '每段 dialogue:Array<{speaker:string,mode:"dialogue"|"vo",text:string,start_sec:number,end_sec:number}>，text 非空、时序递增、start>=0且end>start；duration_sec>0时end不得越界，dialogue模式说话者须在画面。对白的说话者集合精确等于 speakers。',
  'storyboard:{image:string,panels:Array<{index:integer,characters:string[],character_states:Record<string,string>,speakers?:string[]}>}，panels 非空，index 从1连续；panel角色/状态与本段一致、须覆盖本段人物及画内对白说话者。first_frame:{source_panel:1,source_storyboard:string,image:string,image_sha256?:string,panel_export_sha256?:string}，source_storyboard等于storyboard.image且两个哈希字段相等。scene:{id:string,reference_image:string}。',
  'ref_images:Array<{slot:integer,kind:"storyboard"|"character"|"scene",path:string,sha256?:string,character?:string,state?:string}>，总数=characters.length+2，slot从1连续；首项是本段故事板、末项为场景，中间角色项按characters顺序并引用注册状态图。ref_audios:Array<{speaker:string,path:string,sha256?:string}>，按speakers顺序映射注册voice_ref。prompt_file:string 必须指向真实文件。',
  '当前 Python 校验器不是严格 Zod schema：未知字段保留、部分数字会转换、缺失 id 可退为 _missing、可选SHA未提供时不会核对身份；不要把结构通过当作所有输入均已冻结。外层 contract 文件受 job-root 边界限制；契约内的素材路径由 Python 支持绝对路径或相对 job-root 解析，当前未统一限制在根内，不能声称已检查内部引用越界。',
].join(' ');

export const PRODUCTION_MEDIA_HELP: Record<string, GeneralHelpNote> = {
  'production-media validate-reference': {
    request_required: true, request_description: '读取 ReferenceVideoContract；核对 source.asset 与每项 source.observations 指向的 job-root 内真实文件及冻结SHA。',
    response_description: directReport + 'ok:true 仅表示结构和文件身份通过；mode 是输入模式，segment_count 是契约段数，observed_media_verified 固定false。',
    examples: [{ description: '校验已有参考契约和观察证据', args: ['production-media', 'validate-reference', '--job-root', 'D:/ACP/jobs/demo', '--input-file', 'reference.json'] }], recovery: readRecovery,
  },
  'production-media prepare-audio': {
    request_required: true, request_description: 'AudioSliceRequest 的 segments 按样本连续覆盖从0到完整主轨；仅最后一段 end_sample 可为null表示完整结尾。--out 为 job-root 内新相对目录，父目录须存在。',
    response_description: directReport + '返回 PCM 一致性报告和 manifest（相对job-root的 audio-bundle.json）、manifest_sha256。输出含48kHz双声道PCM主轨及各段WAV。',
    examples: [{ description: '按冻结音源生成完整单段PCM包，哈希须替换为真实文件SHA', args: ['production-media', 'prepare-audio', '--job-root', 'D:/ACP/jobs/demo', '--out', 'audio-v1', '--input-file', '-'], input: { schema_version: 1, source: { path: 'source.m4a', sha256: '0'.repeat(64) }, segments: [{ id: 'segment-1', start_sample: 0, end_sample: null }] } }],
    recovery: ['失败清理本次新输出目录，不提供 resume；保留冻结源文件，修正后显式重跑。已有成功目录不覆盖，可用 validate-audio 验证其 manifest。'],
  },
  'production-media validate-audio': {
    request_required: true, request_description: '输入是 AudioBundleManifest 对象本身；逐段核对源/主轨/片段SHA、连续完整采样区间及PCM与主轨对应区间字节身份。',
    response_description: directReport + '返回样本数samples、固定sample_rate=48000/channels=2、段数、秒数duration_seconds及pcm_matches_master:true。',
    examples: [{ description: '核验此前准备的音频包', args: ['production-media', 'validate-audio', '--job-root', 'D:/ACP/jobs/demo', '--input-file', 'D:/ACP/jobs/demo/audio-v1/audio-bundle.json'] }], recovery: readRecovery,
  },
  'production-media export-package': {
    request_required: true, request_description: '读取 ProductionPackageRequest；所有引用文件须和冻结SHA相符，不接受含密钥的交付元数据。--out 为新相对目录且父目录已存在；片段参数、提示词、素材和PCM时间轴须对应。',
    response_description: directReport + 'output/zip 为相对job-root路径，zip_sha256/package_index_sha256 为生成文件SHA；segments 是段数。submission_performed 和 media_review_verified 固定false。',
    examples: [{ description: '导出已有冻结素材的交付包', args: ['production-media', 'export-package', '--job-root', 'D:/ACP/jobs/demo', '--out', 'delivery-v1', '--input-file', 'package.json'] }],
    recovery: ['失败清理本次新目录；不覆盖已有包，不提供 resume。成功后用 verify-package --job-root <输出包目录> 复核。'],
  },
  'production-media verify-package': {
    request_required: false,
    response_description: directReport + '不读取JSON body；--job-root 指向包含 package-index.json、audio-bundle.json 和 production.json 的已有交付包目录。file_count 是索引文件数；还检查索引引用完整、文件SHA/长度、生产参数与PCM时间轴一致。',
    examples: [{ description: '读取交付包核验完整性', args: ['production-media', 'verify-package', '--job-root', 'D:/ACP/jobs/demo/delivery-v1'] }], recovery: readRecovery,
  },
  'production-media probe': {
    request_required: true, request_description: 'JSON {source:string}，source 必填非空，为job-root内相对普通文件，不能含..或经链接越界；额外字段当前忽略。',
    response_description: workerEnvelope + 'identity 为 source_sha256:string 与 scope:"container_probe_not_full_decode_or_semantic_review"。result 是 ffprobe 的原始 JSON（streams:object[],format?:object），字段随容器/编码/轨道变化，不承诺每条流都有duration/nb_frames。未执行完整解码。',
    examples: [{ description: '探测原始视频容器和轨道', args: ['production-media', 'probe', '--job-root', 'D:/ACP/jobs/demo', '--input-file', '-'], input: { source: 'source.mp4' } }], recovery: readRecovery,
  },
  'production-media verify-frames': {
    request_required: true, request_description: 'JSON {output:string}，必填非空，解析后的目录必须位于job-root内，包含先前抽帧的manifest.json。当前允许指向根内目录的绝对路径；原视频必须仍存在且SHA一致。额外字段忽略。',
    response_description: workerEnvelope + 'result:{status:"passed",frames:integer,sheets:integer}；核对原视频、源时间戳、PNG原始像素、SHA、分页及预算。损坏/不完整输出通常由worker stderr报告，转为外层VALIDATION_FAILED错误而非result.status=failed。',
    examples: [{ description: '核验已有抽帧目录', args: ['production-media', 'verify-frames', '--job-root', 'D:/ACP/jobs/demo', '--input-file', '-'], input: { output: 'frames-v1' } }], recovery: readRecovery,
  },
  'production-media motion-contract': {
    request_required: true, request_description: '使用实际 H3RGBMotionInputs 契约；config 允许省略，默认 daily/0.7MP/auto/full_reference/seed0/local/normal/separate_original。仅逻辑端口校验，不探测文件、推理或实际工作流接线。',
    response_description: tsEnvelope + 'result:{inputs:H3RGBMotionInputs（含默认值）,derived_preset:{preset:"daily"|"final",steps:8|30,accelerator_enabled:boolean,accelerator_model:string|null,accelerator_strength:0|1,base_model:string,motion_repair_model:string,motion_repair_strength:0.3,attention:"sage",sampler:"euler",fb_cache_enabled:false,my_enabled:false,self_lift_enabled:false,load_order:string[]},scope:"logical_ports_only_no_file_probe_no_generation",media_validation:"pending",workflow_binding_validation:"pending"}。',
    examples: [{ description: '检查四素材逻辑输入并展开默认预设', args: ['production-media', 'motion-contract', '--input-file', '-'], input: { first_frame: 'frame0.png', character_card: 'character.png', reference_video: 'reference.mp4', original_audio: 'original.m4a' } }], recovery: readRecovery,
  },
  'production-media motion-geometry': {
    request_required: true, request_description: '使用 H3MotionGeometryInput；width/height 为正整数且<=8192，target_megapixels默认0.7且>0、<=64，aspect可选16:9或9:16。方形源必须明确aspect。返回最近的512×288整数倍尺寸（竖版调换），最大边<=8192，居中偶数裁切。',
    response_description: tsEnvelope + 'result 中 output_size/reference_size 是建议尺寸，crop 是源图偶数裁切框，pixel_difference_fraction 是目标像素偏差比例；requires_user_alignment:true、pose_and_crop_safety_reviewed:false要求实际核对人物安全裁切。',
    examples: [{ description: '为竖屏参考规划约0.7MP尺寸', args: ['production-media', 'motion-geometry', '--input-file', '-'], input: { width: 1080, height: 1920, aspect: '9:16' } }], recovery: readRecovery,
  },
  'production-media motion-preprocess': {
    request_required: true, request_description: '使用 H3MotionPreprocessInput。' + claimedOutput + ' crf默认16（0..30整数），reference_audio_source默认separate_original，diagnostic_nonstandard_aspect默认false；diagnostic_duration_seconds可选>0且<=10。输出宽高为32倍数且严格16:9/9:16，诊断比例可偏差<=2%。源必须24fps、单段5..240帧；音画时差<=0.1秒；AAC/ALAC/MP3原音流复制。embedded_video模式还需独立audio_source，且不允许诊断裁短。crop若指定须在源范围内、坐标尺寸为偶数且比例精确匹配输出。',
    response_description: tsEnvelope + 'result 为技术回执：status:"technical_pass_visual_review_pending",source/audio_source:{path,sha256},reference_audio_source:string,audio_extracted:boolean,independent_audio_copied:boolean,video:{path,sha256,width,height,has_audio,embedded_audio_packets_unchanged?:true,frame_count,fps:string,duration_seconds},audio:{path,sha256,has_video:false,original_packet_count,source_packet_count,packet_payloads_unchanged:true,complete_source_copied:boolean},output_size:{width,height},reference_pixels/output_pixels:number,reference_pixels_within_output:true,aspect:string,crop:{x,y,width,height},padding_used:false,stretching_used:false,video_reencoded:boolean,diagnostic_only:boolean,reference_window:{start_seconds:0,end_seconds:number},encoding:"stream_copy"|{codec:"h264",crf:number,resize:"lanczos"},first_frame_evidence:string,elapsed_seconds:number,pose_and_full_motion_crop_safety_reviewed:false,scope:string。路径相对job-root；写preprocessing.json和首帧证据。',
    examples: [{ description: '规范化已核实24fps短参考及独立原音', args: ['production-media', 'motion-preprocess', '--job-root', 'D:/ACP/jobs/demo', '--input-file', '-'], input: { source: 'source.mp4', audio_source: 'original.m4a', output: 'motion-v1', output_size: { width: 576, height: 1024 } } }],
    recovery: ['失败保留本次目录和preprocessing-failed.json；没有resume。先检查失败记录和已有产物，修正后显式指定新版本目录，勿覆盖证据。技术通过后仍需审看完整动作、姿态和裁切。'],
  },
  'production-media motion-backend': {
    request_required: false, request_description: '可省略JSON body，等价{}；只要求对象，当前忽略所有字段。连接环境变量ACP_COMFYUI_URL，缺省http://127.0.0.1:8188；不接受body覆盖URL。',
    response_description: 'stdout:{tool:"motion-backend",execution_status:"succeeded"|"failed",result:object}，不含worker_exit_code。健康失败时result仅{health:{ok:false,baseUrl:string,status:number,system_stats?:unknown,error?:string}}；成功result含health:{ok:true,baseUrl,status,system_stats?:unknown},queue_running?:Array<{prompt_id,client_id?}>,queue_pending?:Array<{prompt_id,client_id?}>,node_types:string[],resource_choices:{MiniMaxH3TurboLoRA:string[],LoraLoaderModelOnly:string[]},scope:"read_only_backend_no_generation"。节点/队列/系统信息由ComfyUI提供，字段可能缺失；资源只筛选step600或Motion_Repair。' + errorShape,
    examples: [{ description: '只读检查已运行的ComfyUI', args: ['production-media', 'motion-backend'] }],
    recovery: ['健康失败不会启动服务或提交任务；核对既有服务和ACP_COMFYUI_URL后显式重查。'],
  },
  'production-media motion-finalize-audio': {
    request_required: true, request_description: '所有字段除diagnostic_nonstandard_aspect必填，额外字段拒绝；SHA须小写64位hex，width/height/frames为正safe integer，fps固定24，诊断布尔默认false。source/audio须为job-root内相对普通文件且匹配SHA。' + claimedOutput + ' 尺寸为32倍数且严格16:9/9:16，诊断允许<=2%比例偏差；源视频须匹配尺寸、帧数、24/1帧率；audio必须独立单音轨。无损复制视频/音频数据包并完整解码。',
    response_description: tsEnvelope + 'result 是 technical_pass_visual_review_pending 技术回执，video.path相对job-root；记录原音包数、完整包不变和视频流复制，不授予视觉验收。成功写technical-receipt.json与final-original-audio.mp4。',
    examples: [{ description: '装配已验证的短视频和原音，须填入真实SHA', args: ['production-media', 'motion-finalize-audio', '--job-root', 'D:/ACP/jobs/demo', '--input-file', '-'], input: { source: 'candidate.mp4', source_sha256: '0'.repeat(64), audio: 'original.m4a', audio_sha256: '0'.repeat(64), output: 'final-v1', width: 576, height: 1024, frames: 240, fps: 24 } }],
    recovery: ['失败保留新目录及failed.json，没有resume；检查失败回执后显式使用新版本目录重做，不覆盖已有产物或把技术回执当视觉批准。'],
  },
  'production-media motion-duration-plan': {
    request_required: true, request_description: '仅{frames:integer}，safe integer范围5..2400000，禁止任何额外字段；必须提供真实24fps参考帧数。首段最多240帧，续段携带22帧上下文、最多218个新帧。',
    response_description: tsEnvelope + 'result 内 execution_status 是规划状态single_segment_plan或requires_rgb_latent_execution_binding；外层succeeded仅表示规划完成。segments使用左闭右开帧区间并标明前段真实Latent依赖，不证明执行接线已实现。',
    examples: [{ description: '为480个真实24fps参考帧生成时间窗', args: ['production-media', 'motion-duration-plan', '--input-file', '-'], input: { frames: 480 } }],
    recovery: ['纯规划无任务可恢复；长片须先建立实际RGB Latent导出/续写绑定，不得把计划当成已执行或用冷启动结果拼接冒充续写。'],
  },
  'production-media validate-mv': {
    request_required: true, request_description: 'body 是 MV 导演方案 JSON：schema_version 为 1（旧方案）或 2（MVDirectionPlanV2，现行方案：source、window、aspect_ratio、shots、audio_events 等）；未知字段被拒绝。方案文件用 --input-file <文件> 读入（也可 --input-file - 从 stdin 传），命令只看结构，不读任何媒体文件，不写任何产物。',
    response_description: 'v2 方案返回 {ok:true, evidence_stage:"structural", schema_version:2, aspect_ratio, scope, window_frames, source_master_sha256, shots, sing_shots, generation_frames, audio_events, context_checked:false, media_review_verified:false}；v1 方案返回 {ok:true, evidence_stage:"structural", timing_status, source_audio_sha256, production_segments, creative_sections, …}。结构不符则以 VALIDATION_FAILED 失败。这条命令不带 source-lock 与人声实测上下文，所以 context_checked 恒为 false。',
    examples: [{ description: '离线校验一份 v2 导演方案的结构', args: ['production-media', 'validate-mv', '--input-file', 'mv-plan.json'] }],
    recovery: ['只读校验，可随时重跑；按错误里的字段路径改方案。要对照 source-lock、窗口和实测人声校验，用 acp mv plan（它会冻结方案）。'],
  },
  'production-media mv-excerpt-render': {
    request_required: true, request_description: 'body 是 MVExcerptRequest（schema 固定 music-mv-excerpt-v1）：purpose（technical_rehearsal|release_candidate）、audio{path,sha256}、audio_start_seconds、duration_seconds（20..35，默认 30）、segments[{source{path,sha256},start_seconds,end_seconds}]（连续覆盖目标时长）、可选 subtitles{path,sha256}、width/height（偶数，9:16）、fps（24|30）、title、artist、post_copy、topics。路径相对 job-root，SHA 须是真实文件的 sha256。',
    response_description: '返回回执 {schema:"music-mv-excerpt-receipt-v1", request, video, cover, pcm（各为 {path,sha256}）, verified:{full_decode, one_audio_track, dimensions, duration, sources_sha_verified}, actual_duration_seconds, source_audio_samples, audio_processing, paid_inference:false, external_submission:false, content_review:"pending_human_review", handoff:"douyin-draft-handoff.json"}；输出目录里同时有 video.mp4、封面、receipt.json 和仅存草稿的交接包，没有任何上传、发布或付费。失败时写 failure.json 并以错误退出。',
    examples: [{ description: '在 job-root 下装配一个新的 30 秒竖屏 MV 目录', args: ['production-media', 'mv-excerpt-render', '--job-root', 'D:/ACP/jobs/demo', '--out', 'mv-excerpt-v1', '--input-file', 'excerpt.json'] }],
    recovery: ['输出目录不可覆盖；失败可能留下 failure.json，先读它，修正输入后换一个新的 --out 目录重跑。成片只是技术装配，内容仍待用户审看，不代表已发布。'],
  },
  'production-media promo-render': {
    request_required: true, request_description: 'body 是 PromoVideoRequest（schema_version 固定 1）：image{path,sha256}（排版图）、audio{path,sha256}（冻结母带）、subtitles{path,sha256}（ASS）、start_seconds（默认 0）、end_seconds（可选，须晚于起点且不超过音频时长）、width/height（偶数）、motion（still|slow_pullback，默认 still）、可选 fonts_dir 与 fonts[{file,sha256}]（两者同时给或同时省略）。路径相对 job-root。',
    response_description: '返回回执 {schema:"acp-promo-video-v1", request, source_duration_seconds, duration_seconds, output:"video.mp4", sha256, verified:{full_decode, one_audio_track, dimensions, duration}, audio_processing, content_review:"pending_user_review", paid_inference:false, fonts?}，并在输出目录写 video.mp4 与 receipt.json；失败写 failure.json。不提交推理、不公开发布。',
    examples: [{ description: '用排版图、母带和 ASS 字幕装配一个宣传片目录', args: ['production-media', 'promo-render', '--job-root', 'D:/ACP/jobs/demo', '--out', 'promo-v1', '--input-file', 'promo.json'] }],
    recovery: ['输出目录不可覆盖；失败时读 failure.json，修正后换新的 --out 目录重跑。内容待用户审看。'],
  },
  'h3 check-prompt': {
    request_required: true, request_description: promptInput, response_description: promptResult,
    examples: [
      { description: '离线列出语法目录', args: ['h3', 'check-prompt', '--input-file', '-'], input: { grammar: true } },
      { description: '只检查自然语言中的H3标签与真实数量边界', args: ['h3', 'check-prompt', '--input-file', '-'], input: { text: '画面从<Picture 1>开始，人物缓慢转身。', prompt_format: 'natural_language', reference_counts: { Picture: 1, Video: 0, Audio: 0 } } },
    ], recovery: ['只读校验无resume；按errors修正提示词。strict失败也要检查warnings，不能只看error_count。语法通过后仍需实际工作流绑定、素材身份及真实媒体审查。'],
  },
  'h3 preflight': {
    request_required: true, request_description: preflightInput,
    response_description: workerEnvelope + 'identity:{contract_sha256:string,scope:"structural_preflight_not_media_acceptance"}。result 正常形状为 {schema:"drama-segment-consistency-v1",mode:"preflight",status:"valid"|"invalid",segment_count:integer,checked_file_count:integer,error_count:integer,warning_count:integer,errors:Array<{code:string,segment:string,message:string}>,warnings:Array<{code:string,segment:string,message:string}>}；读取/解析异常则为 {schema,mode:"preflight",status:"error",error:string}。只有valid的worker退出码为0，invalid/error为2。',
    examples: [{ description: '核对本地分段连续性契约与引用文件', args: ['h3', 'preflight', '--job-root', 'D:/ACP/jobs/demo', '--input-file', '-'], input: { contract: 'segment-consistency.json' } }],
    recovery: ['根据errors中的segment/code核对原契约和文件，显式重跑；不生成媒体，不写验收状态。此入口只执行preflight，无法用body切换postflight或skip-files。'],
  },
};

for (const command of ['frames', 'contact']) {
  PRODUCTION_MEDIA_HELP[`production-media ${command}`] = {
    request_required: true, request_description: framesInput, response_description: framesResult,
    examples: [{ description: '以2秒间隔抽原始帧并生成最多4张联系表', args: ['production-media', command, '--job-root', 'D:/ACP/jobs/demo', '--input-file', '-'], input: { source: 'source.mp4', output: `${command}-v1`, mode: 'uniform', interval: 2, max_frames_per_sheet: 10, max_sheets: 4 } }],
    recovery: ['输出目录不可覆盖；失败可能保留failure.json，没有resume。先用verify-frames检查原目录，失败后查回执并显式选新目录重跑。worker没有stdout JSON的失败会转为VALIDATION_FAILED，不能据缺少result认为输出目录未产生。'],
  };
}
