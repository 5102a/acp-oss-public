import { ERROR_EXIT_CODES } from './exit-codes.ts';
import { systemServiceSpecs } from './system/specs.ts';
import { sopEvaluationSpecs, sopMediaSpecs, sopActionSpecs, sopExitCodes } from './sop/specs.ts';
import { taskBatchSpecs } from './tasks/specs.ts';
import { assetsForgeSpecs } from './assets/specs.ts';
import { videoMotionSpecs } from './video/specs.ts';
import type { CommandSpec, Effect, FlagSpec } from './command-spec.ts';

// Keep this module data-only: the registry can load help without importing Runtime tools.
const none = { min: 0, max: 0, names: [] as string[] };
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
const bool = (description: string): FlagSpec => ({ type: 'bool', description });
const validation = 'VALIDATION_FAILED：未知、重复、缺失参数，位置参数数量不符，或输入契约/业务规则未通过';
const exits = { '0': '命令完成；生产、审核是否通过仍读取结果状态', ...ERROR_EXIT_CODES, '2': validation };
const localExits = { '0': '工具执行成功；不代表实际媒体审美验收通过', '10': '非 PlatformError 异常；stdout 为 INTERNAL_ERROR 信封', '2': `${validation}；本地文件、媒体或 worker 检查失败` };
const sopExits = sopExitCodes(exits);
function spec(value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>): CommandSpec {
  return { flags: {}, positional: none, mode: 'sync', resumable: false, dry_run: false, exit_codes: exits, ...value };
}
const jobRoot = str('本地制作根目录；素材相对路径与输出均限制在此目录内', true);
const out: FlagSpec = { ...str('job-root 内尚不存在的相对输出目录，父目录须已存在', true), aliases: ['output'] };

export const GENERAL_MEDIA_SPECS: Record<string, CommandSpec> = {
  ...assetsForgeSpecs(exits, validation),
  'resources fetch-h3-control': spec({ usage: 'resources fetch-h3-control --input-file <{comfy_root,receipt_dir}>', description: '下载固定版本 H3 ControlNet safetensors 到 ComfyUI model_patches，校验头部和 SHA，写回执；保留 .download 支持 Range 续传，同输入显式重跑，不自动重试。', effect: 'local_write', mode: 'job', resumable: true, exit_codes: { '0': '校验后的资源就绪或复用已验证资源', '1': '请求对象、文件、网络或 SHA 校验错误；查看回执，保留原部分下载', '2': validation } }),
  'resources inspect-h3-cloud': spec({ usage: 'resources inspect-h3-cloud --input-file <{region:"international",receipt_dir}>', description: '读取 RunningHub 国际站节点目录及可选资源，写本地目录快照；不创建推理任务。', effect: 'local_write', mode: 'job' }),
  'resources inspect-owned-h3-cloud': spec({ usage: 'resources inspect-owned-h3-cloud --input-file <{region,workflow_id,receipt_dir,task_id?}>', description: '通过已配置区域客户端读取指定工作流保存图，或观察原 task_id 的状态和产物，写本地证据；支持 cn/international，不提交任务。', effect: 'local_write', mode: 'job' }),

  ...videoMotionSpecs(exits),

  'production-media validate-reference': spec({ usage: 'production-media validate-reference --job-root <directory> --input-file <reference.json>', description: '校验参考视频契约、源文件和观察证据 SHA；只证明结构和身份，不代替实际媒体观察。', effect: 'read', input_schema: 'ReferenceVideoContract', flags: { 'job-root': jobRoot }, exit_codes: localExits }),
  'production-media prepare-audio': spec({ usage: 'production-media prepare-audio --job-root <directory> --input-file <audio.json> --out <relative-directory>', description: '把冻结音源解码为 48kHz 双声道 PCM，按完整连续采样区间切片并输出 manifest；新目录不可覆盖，失败清理本次输出。', effect: 'local_write', mode: 'job', input_schema: 'AudioSliceRequest', flags: { 'job-root': jobRoot, out }, exit_codes: localExits }),
  'production-media validate-audio': spec({ usage: 'production-media validate-audio --job-root <directory> --input-file <audio-bundle.json>', description: '逐段核对冻结 PCM 主轨、切片 SHA 和完整时间轴，返回采样级一致性报告。', effect: 'read', input_schema: 'AudioBundleManifest', flags: { 'job-root': jobRoot }, exit_codes: localExits }),
  'production-media export-package': spec({ usage: 'production-media export-package --job-root <directory> --input-file <package.json> --out <relative-directory>', description: '核对并复制冻结素材、音频、提示词和参数，生成可验证交付包与 ZIP；不提交推理或批准内容。', effect: 'local_write', mode: 'job', input_schema: 'ProductionPackageRequest', flags: { 'job-root': jobRoot, out }, exit_codes: localExits }),
  'production-media verify-package': spec({ usage: 'production-media verify-package --job-root <package-directory>', description: '读取 package-index.json 及关联文件，核对交付包文件身份、结构和音频一致性；job-root 指向包目录。', effect: 'read', flags: { 'job-root': jobRoot }, exit_codes: localExits }),
  'production-media probe': spec({ usage: 'production-media probe --job-root <directory> --input-file <{source}>', description: '用 ffprobe 读取容器和轨道信息，返回源文件 SHA；不保证完整解码或语义质量。', effect: 'read', flags: { 'job-root': jobRoot }, exit_codes: localExits }),
  'production-media verify-frames': spec({ usage: 'production-media verify-frames --job-root <directory> --input-file <{output}>', description: '读取并核对 job-root 内已有抽帧目录的清单与文件；不重新抽帧。', effect: 'read', flags: { 'job-root': jobRoot }, exit_codes: localExits }),
  'production-media motion-contract': spec({ usage: 'production-media motion-contract --input-file <motion-inputs.json>', description: '校验 H3 RGB 动作迁移逻辑端口契约和预设；不探测素材文件、不验证真实工作流绑定。', effect: 'read', input_schema: 'H3RGBMotionInputs', exit_codes: localExits }),
  'production-media motion-geometry': spec({ usage: 'production-media motion-geometry --input-file <geometry.json>', description: '依据源尺寸、比例与目标像素量生成裁切和尺寸建议；人物安全裁切仍需确认。', effect: 'read', input_schema: 'H3MotionGeometryInput', exit_codes: localExits }),
  'production-media motion-preprocess': spec({ usage: 'production-media motion-preprocess --job-root <directory> --input-file <preprocess.json>', description: '按冻结裁切、尺寸和音源模式生成动作参考并核对真实帧数、比例及音轨；输出为请求中的新相对目录，不提交模型。', effect: 'local_write', mode: 'job', input_schema: 'H3MotionPreprocessInput', flags: { 'job-root': jobRoot }, exit_codes: localExits }),
  'production-media motion-backend': spec({ usage: 'production-media motion-backend [--input-file <{}>]', description: '只读检查 ACP_COMFYUI_URL 的健康、队列、节点和可选 H3 资源；不启动服务或提交推理。', effect: 'read', exit_codes: localExits }),
  'production-media motion-finalize-audio': spec({ usage: 'production-media motion-finalize-audio --job-root <directory> --input-file <{source,source_sha256,audio,audio_sha256,output,width,height,frames,fps:24,diagnostic_nonstandard_aspect?}>', description: '把已验证视频与独立原音无损装配到新目录，核对音频数据包、视频帧数并完整解码；保留技术回执，失败保留 failed.json，不代表视觉验收。', effect: 'local_write', mode: 'job', flags: { 'job-root': jobRoot }, exit_codes: localExits }),
  'production-media validate-mv': spec({ usage: 'production-media validate-mv --input-file <mv-direction-plan.json>', effect: 'read', input_schema: 'MVDirectionPlanV2', exit_codes: localExits,
    description: '离线校验 MV 导演方案的结构（schema_version 1 或 2；v2 的契约为 MVDirectionPlanV2）：镜头、窗口、驱动音和画幅等事实。只证明结构，不对照 source-lock 与实测人声（那是 mv plan 的检查），不证明媒体质量；不连 Runtime，不写文件' }),
  'production-media mv-excerpt-render': spec({ usage: 'production-media mv-excerpt-render --job-root <directory> --input-file <excerpt.json> --out <new-relative-directory>', effect: 'local_write', mode: 'job', input_schema: 'MVExcerptRequest', flags: { 'job-root': jobRoot, out }, exit_codes: localExits,
    description: '用已有镜头片段和正式音轨在本机装配约 30 秒竖屏 MV（9:16）：核验源 SHA 与完整解码，输出 video.mp4、封面、PCM 与仅存草稿的抖音交接包（douyin-draft-handoff.json）；无上传、发布或付费。输出目录须是 job-root 内尚不存在的新目录' }),
  'production-media promo-render': spec({ usage: 'production-media promo-render --job-root <directory> --input-file <request.json> --out <new-relative-directory>', effect: 'local_write', mode: 'job', input_schema: 'PromoVideoRequest', flags: { 'job-root': jobRoot, out }, exit_codes: localExits,
    description: '本机装配已有排版图、冻结母带和 ASS 字幕：静止或缓慢拉远，核验 SHA、区间、轨道数和完整解码，输出 video.mp4 与 receipt.json；不提交推理，不公开发布。输出目录须是 job-root 内尚不存在的新目录' }),
  'production-media motion-duration-plan': spec({ usage: 'production-media motion-duration-plan --input-file <{frames}>', description: '按真实 24fps 参考帧数规划片段窗口与 Latent 依赖；输入仅接受 frames，规划不证明已执行。', effect: 'read', exit_codes: localExits }),

  ...sopEvaluationSpecs(spec),
  'h3 check-prompt': spec({ usage: 'h3 check-prompt --input-file <{text?,grammar?,prompt_format?,duration_seconds?,reference_counts?,source_dialogues?,include_ast?,language_policy?,strict?,profile?,resources?}>', description: '离线检查 H3 提示词语法、AST、参考数量和可选固定模板；grammar:true 可列语法目录，结构通过不等于媒体质量通过。', effect: 'read', exit_codes: localExits }),
  'h3 preflight': spec({ usage: 'h3 preflight --job-root <directory> --input-file <{contract}>', description: '读取 job-root 内分段契约，执行来源和连续性结构预检；不生成媒体或授予验收。', effect: 'read', flags: { 'job-root': jobRoot }, exit_codes: localExits }),

  ...sopMediaSpecs(spec,exits),

  ...taskBatchSpecs(spec,exits,validation),

  'ops sop-operator': spec({ usage: 'ops sop-operator --input-file <operation.json> [--dry-run]', description: '通过指定 DPAPI 凭据执行允许的 SOP 管理动作，部分动作会调用评审模型；--dry-run 只返回命令参数，不解密、不执行。', effect: 'external_model', mode: 'job', input_schema: 'SopOperatorOperation', dry_run: true, flags: { 'dry-run': bool('只校验操作输入并输出将执行的程序与参数') }, exit_codes: { ...exits, 'other': '原 operator 子进程的非零退出码原样返回；非 JSON 输出为 INTERNAL_ERROR(10)，须先对账' } }),
  'ops sop-stage': spec({ usage: 'ops sop-stage --input-file <operation.json> [--dry-run]', description: '按指定项目、运行、阶段、节点及输出端口映射控制 SOP，等待原任务与审核状态并保存证据；保留原请求、execution 和幂等键恢复；--dry-run 只校验并展示命令。', effect: 'paid', mode: 'job', resumable: true, input_schema: 'SopStageOperation', dry_run: true, flags: { 'dry-run': bool('只生成阶段控制命令，不执行生产或审核') }, exit_codes: { ...sopExits, 'other': '阶段控制脚本的退出码原样返回；非 JSON 输出为 INTERNAL_ERROR(10)' } }),
  'ops sop-video-plan': spec({ usage: 'ops sop-video-plan --input-file <operation.json> [--dry-run]', description: '读取已验收阶段来源，按工作流目录及绑定生成 V1 云端执行计划文件；保留内容规格，不提交生成；--dry-run 只展示程序参数，尚未执行计划内容校验。', effect: 'local_write', input_schema: 'SopVideoPlanOperation', dry_run: true, flags: { 'dry-run': bool('只校验操作包装输入并展示命令，不写计划文件') }, exit_codes: { ...exits, 'other': '计划构建器退出码原样返回；非 JSON 输出为 INTERNAL_ERROR(10)' } }),
  'schema list': spec({ usage: 'schema list', description: '列出当前实际导出的 Zod 契约名，包括 CLI 批次和 ops 操作契约；无需 Runtime。', effect: 'read', exit_codes: localExits }),
  'schema get': spec({ usage: 'schema get <contract_name>', description: '把指定已导出的真实 Zod 契约转换为 JSON Schema；未知名称拒绝。', effect: 'read', positional: pos('contract_name'), exit_codes: localExits }),
  'schema example': spec({ usage: 'schema example <contract_name> [--optional] [--branch <n>]', description: '把指定契约生成最小 JSON 骨架：必填字段带类型占位值（字符串写成 <...>，数字取最小值，布尔为 false，数组放一个元素），联合契约默认取第 0 个分支。骨架只给形状，占位值不是有效数据，须替换后再用；无需 Runtime，不写文件。--optional 同时写出可选字段；--branch 选联合契约的分支（stderr 会提示分支数）', effect: 'read', positional: pos('contract_name'), since: '2026-11-05',
    flags: { optional: bool('同时写出可选字段（默认只写必填字段）'), branch: { type: 'int', description: '联合契约的分支序号（从 0 起），默认 0' } }, exit_codes: localExits }),

  ...systemServiceSpecs(spec),
};

for (const command of ['frames', 'contact']) {
  GENERAL_MEDIA_SPECS[`production-media ${command}`] = spec({
    usage: `production-media ${command} --job-root <directory> --input-file <{source,output,mode?,interval?,timestamps?,max_frames_per_sheet?,max_sheets?,balanced_pages?,analysis_fps?}>`,
    description: '使用共享抽帧器按 uniform/timestamps/adaptive 模式抽帧并生成分页联系表；只产生采样证据，不代替完整媒体观察。',
    effect: 'local_write', mode: 'job', flags: { 'job-root': jobRoot }, exit_codes: localExits,
  });
}

Object.assign(GENERAL_MEDIA_SPECS, sopActionSpecs(spec,exits));
