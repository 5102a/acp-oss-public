import type { CommandSpec, Effect, FlagSpec } from '../command-spec.ts';
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
type DomainSpec = (usage: string, description: string, effect?: Effect, extra?: Partial<CommandSpec>) => CommandSpec;
type ObjectSpec = (value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>) => CommandSpec;

const optionalPos = (name: string) => ({ min: 0, max: 1, names: [name] });
const int = (description: string): FlagSpec => ({ type: 'int', description });
const bool = (description: string): FlagSpec => ({ type: 'bool', description });
/** Fix text of the human_only refusals of the LLM settings (save, connectivity test). */
export const SYSTEM_HUMAN_ONLY_FIX: Record<string, string> = {
  'service save-prompt-asset': '提示词选入资产由用户在生成器、AI润色或增强记录中点击“保存提示词资产”；Agent可用service prompt-enhancement读取回执，用material-library list读取已保存的提示词，不代选或伪造页面凭据。',
  'service llm-save': 'LLM 设置（含 API 密钥）和连通性测试只能由用户在页面的「LLM 配置」里完成；先用 acp service llm-settings（只读，密钥不会返回，只给 has_api_key）读出当前 Provider、默认模型和 revision，讲给用户，请用户去页面点。',
  'service llm-test': 'LLM 设置（含 API 密钥）和连通性测试只能由用户在页面的「LLM 配置」里完成；先用 acp service llm-settings（只读，密钥不会返回，只给 has_api_key）读出当前 Provider、默认模型和 revision，讲给用户，请用户去页面点。',
};

export function systemProfileSpecs(spec: DomainSpec): Record<string,CommandSpec> {
  return {
  'profiles list': spec('profiles list', '列出执行配置数组，元素为 ExecutionProfile'),
  'profiles get': spec('profiles get <profile_id>', '读取指定执行配置的完整参数和后端策略', 'read', { positional: pos('profile_id'), output_schema: 'ExecutionProfile' }),
  'scheduler state': spec('scheduler state', '读取调度器队列、容量与正在执行的任务状态', 'read', { output_schema: 'SchedulerStateResponse' }),
  };
}

export function systemHealthSpecs(spec: ObjectSpec): Record<string,CommandSpec> {
  return {
  'health backends': spec({ usage: 'health backends', description: '只读探测已配置后端及本地 GPU、云端账户可达性；不启动服务。退出 0 仅表示取得有效健康报告，仍需检查 ok 和各后端状态。', effect: 'read', output_schema: 'BackendsHealthResponse' }),
  'health balance': spec({ usage: 'health balance', description: '只读查询 RunningHub 国际站和国内站的账户余额（Runtime 服务端缓存 60 秒，同一时刻只查一次）；没有配置密钥的站点 configured:false，查询失败时保留上次成功读数并标 stale:true，余额未知时是 null 而不是 0。退出 0 仅表示取得有效报告，仍需检查各站 ok。', effect: 'read', output_schema: 'RunningHubBalance' }),
  'health rh-usage': spec({ usage: 'health rh-usage [--days <n>] [--project <project_id>]', effect: 'read', since: '2026-11-07', output_schema: 'RunningHubUsage', flags: { days: int('统计最近几天完成的任务，默认 30；0 = 全部回执'), project: str('只统计此项目，省略为全账号已保存的成功任务回执') },
    description: '只读：按 RunningHub 现行计费口径统计 ACP 的 RH 币消耗（按站点、档位、用途、费率时期），核对最新回执是否仍符合费率表（status:drift 表示 RunningHub 可能又调价），给出各档位单价排序和每个工作流的档位优先级（效率优先：只比较跑成功过、运行时长与最快档相差 10% 以内的档位，再选现价最低的）。只读已保存的回执，不访问 RunningHub。' }),
  'health gpu': spec({ usage: 'health gpu', description: '只读查询 ComfyUI 的 GPU 状态；有效的 degraded/ok:false 报告也退出 0，不表示 GPU 已就绪。', effect: 'read', output_schema: 'GpuHealthResponse' }),
  };
}

export function systemServiceSpecs(spec: ObjectSpec): Record<string,CommandSpec> {
  return {
  'service status': spec({ usage: 'service status [port] [--port <port>] [--host <host>] [--input-file <service.json>]', description: '读取 ComfyUI TCP 与 system_stats 健康状态；默认 127.0.0.1:8188，offline/unresponsive 仍是成功查询，需读取结果状态。', effect: 'read', positional: optionalPos('port'), flags: { port: int('ComfyUI 端口；优先于请求体和位置参数'), host: str('ComfyUI 主机名或 IP') } }),
  'service inspect': spec({ usage: 'service inspect [receipt.json] [--receipt <file>] [--port <port>] [--host <host>] [--dir <directory>] [--input-file <service.json>]', description: '核对指定服务回执或端口、进程、日志路径和健康信息，不启动/停止服务。', effect: 'read', positional: optionalPos('receipt.json'), flags: { receipt: str('已有启动回执 JSON；优先于请求体和位置参数'), port: int('待检查端口'), host: str('ComfyUI 主机名或 IP'), dir: str('ComfyUI 根目录') } }),
  'service start': spec({ usage: 'service start [--dir <directory>] [--python <executable>] [--port <port>] [--host <host>] [--vram-mode <mode>] [--reserve-vram-gib <number>] [--attention-backend <sage|sdpa>] [--disable-dynamic-vram] [--wait-seconds <seconds>] [--receipt-dir <directory>] [--input-file <service.json>]', description: '启动已配置本地 ComfyUI 并写回执/日志，等待健康检查；已在线则复用。启动超时保留进程，以 inspect 核对回执，不能据超时重复启动。旧的 underscore 写法（--vram_mode 等）和 --timeout 仍作为别名可用，请改用连字符名 --wait-seconds 等。', effect: 'local_write', mode: 'job', flags: {
    dir: str('ComfyUI 根目录；默认 COMFYUI_DIR 或既有安装路径'), python: str('Python 可执行文件；默认 COMFYUI_PYTHON 或既有安装路径'), port: int('监听端口，默认 8188'), host: str('监听地址，默认 127.0.0.1'),
    'vram-mode': { ...str('highvram|normalvram|lowvram|novram|cpu，默认 normalvram'), aliases: ['vram_mode'] },
    'reserve-vram-gib': { ...str('预留显存 GiB，允许 0..16 的小数，默认 1'), aliases: ['reserve_vram_gib'] },
    'attention-backend': { ...str('sage 或 sdpa，默认 sage'), aliases: ['attention_backend'] },
    'disable-dynamic-vram': { ...bool('禁用动态显存'), aliases: ['disable_dynamic_vram'] },
    'wait-seconds': { ...str('健康检查等待秒数，可给小数；默认 60'), aliases: ['wait_seconds', 'timeout'] }, 'receipt-dir': str('服务回执和日志目录'),
  } }),
  'service stop': spec({ usage: 'service stop [pid] [--pid <pid>|--receipt <file>|--port <port>] [--force] [--input-file <service.json>]', description: '按 PID、回执或指定端口的既有回执停止本地服务并更新回执；Windows 普通停止失败时也可能强制结束进程树。完成后可用 inspect/status 核对。', effect: 'local_write', positional: optionalPos('pid'), flags: { pid: int('目标 PID，必须大于 4'), receipt: str('服务启动回执 JSON'), port: int('从该端口的既有回执寻找 PID'), force: bool('强制终止目标进程；Windows 包含子进程树') } }),
  };
}

export function systemMaintenanceSpecs(spec: ObjectSpec, p4Exit: (two: string, extra?: Record<string,string>) => Record<string,string>, E2: string, E6: string, E1: string): Record<string,CommandSpec> {
  return {
  'service drain': spec({ effect: 'runtime_write', output_schema: 'RuntimeMaintenanceStatus',
    usage: 'service drain [--reason <原因>]',
    description: 'POST /runtime/maintenance {action:drain}：Runtime 进入排空——新的 GraphJob、听审、计划批准和准入租约被拒绝（503 RUNTIME_MAINTENANCE，未创建任务，平台恢复后用同一幂等键重试即可），在途任务与全部读取继续。命令不带 purpose，等同 purpose=idle：在途和排队的任务继续跑完，只拒绝新工作（restart 目的的排空由 service restart 自己带 purpose=restart 发出，它冻结队列并拦下首次付费创建）。只接受本机回环地址的请求。幂等；重启后进程自动回到 normal。输出排空状态与在途计数。',
    flags: { reason: str('原因，默认 maintenance') }, exit_codes: p4Exit('Runtime 拒绝排空请求') }),
  'service resume': spec({ effect: 'runtime_write', output_schema: 'RuntimeMaintenanceStatus',
    usage: 'service resume [--reason <原因>]', description: 'POST /runtime/maintenance {action:resume}：结束排空，Runtime 回到 normal，重新接受新任务。只接受本机回环地址的请求。',
    flags: { reason: str('原因，默认 maintenance finished') }, exit_codes: p4Exit('Runtime 拒绝请求') }),
  'service maintenance-status': spec({ effect: 'read', output_schema: 'RuntimeMaintenanceStatus',
    usage: 'service maintenance-status', description: 'GET /runtime/maintenance：Runtime 是 normal 还是 draining、原因、起始时间，以及在途计数（排队与运行中的 GraphJob、正在发送的听审、活跃的音乐云任务、submitting=阻塞重启的项数）、idle（排队、运行、听审、音乐云任务全部为 0）、restart_safe（在途的一切重启后都能自己接着跑，此时重启不丢任务）和 restart_blockers（restart_safe 为 false 时列出阻塞项 {kind,id,reason}，最多 50 条）和 purpose（排空目的 restart 或 idle，normal 时为 null）；旧 Runtime 不返回 restart_safe、restart_blockers、purpose，此时按 idle 判断。idle 为 true 时 restart_safe 一定为 true。',
    exit_codes: p4Exit('Runtime 返回了错误') }),
  'service restart': spec({ effect: 'runtime_write', mode: 'job', dry_run: true, output_schema: 'RuntimeRestartResult',
    usage: 'service restart [--task <计划任务名>] [--reason <原因>] [--timeout-min <分钟>] [--interval <秒>] [--wait-idle] [--skip-drain] [--keep-draining-on-timeout] [--stop-timeout-s <秒>] [--lease-wait-s <秒>] [--health-timeout-s <秒>] [--dry-run]',
    description: '安全重启本机 Runtime（与 scripts/runtime-maintenance-restart.ps1 步骤相同，共用目标核验）：先核对监听进程属于唯一计划任务实例，再 drain（默认 purpose=restart：冻结队列并拦下首次付费创建；--wait-idle 用 purpose=idle；旧 Runtime 对 purpose 回 400 时去掉 purpose 重发）并等到 restart_safe（在途的一切重启后都能自己接着跑：排队的保持排队，还没下单的运行中任务重来，已拿到云端任务号的按号接回，最长 3 分钟；排队和运行中的任务不必等完；--wait-idle 才等全部结束）；每次轮询把阻塞重启的项（restart_blockers 的数量和前 3 条原因）写到 stderr，超时的 message 里也列出；停止前重核实例与进程出生时间，并再读一次 /runtime/maintenance：restart_safe（--wait-idle 或旧 Runtime 为 idle）在最后一次轮询之后变成 false 时，停止助手以退出码 3 拒绝（什么都没停止），命令回到轮询直到原来的超时；通过才只停止该实例的进程树；等旧宿主和租约结束，核对任务定义后 /Run，再验新宿主。停止之前的任何失败（等待超时、停止前身份核验不过、轮询出错）都会 resume 恢复接单（--keep-draining-on-timeout 或 --skip-drain 除外，此时 message 写明仍在排空和 acp service resume --base-url …），message 里带重试命令。--skip-drain 仍要求已排空且 restart_safe（--wait-idle 时为空闲）。步骤写 stderr，结果 JSON。--dry-run 仅列计划，不访问 Runtime 或操作系统。',
    flags: { task: str('计划任务名，默认 ACP_RUNTIME_TASK_NAME 或 ACP-Runtime-<ACP_PORT>'), reason: str('排空原因，默认 maintenance restart'), 'timeout-min': int('等 restart_safe 的最长分钟数，默认 3；加 --wait-idle 时等 idle，默认 60'), 'wait-idle': bool('等 Runtime 完全空闲（排队、运行、云任务全部结束）再重启，旧行为；默认只等 restart_safe'), interval: { ...int('轮询间隔秒，默认 15'), aliases: ['poll-seconds'] },
      'skip-drain': bool('不排空，要求 Runtime 已处于排空且 restart_safe（--wait-idle 时为空闲）'), 'keep-draining-on-timeout': bool('等待超时后不自动 resume'), 'stop-timeout-s': int('/End 后等旧进程停止的最长秒数，默认 120'),
      'lease-wait-s': int('等旧进程 host lease 过期的秒数，默认 35'), 'health-timeout-s': int('/Run 后等 /healthz 的最长秒数，默认 300'), 'dry-run': bool('只输出计划步骤，不访问 Runtime、不执行 schtasks') },
    exit_codes: { '0': 'restarted，或 dry_run', '2': `${E2}；drain_timeout（等 restart_safe 或 idle 超时，未重启）、refused（--skip-drain 的前提不成立，或停止前身份核验不过）或 failed（停止之前就失败，例如轮询出错）：这些都没有停止 Runtime，已 resume 恢复接单（--keep-draining-on-timeout / --skip-drain 时仍在排空），message 写明状态和下一条命令（重试或 acp service resume）`, '25': 'failed：/End 后结果未知——schtasks 失败、旧进程仍在应答、/Run 失败或 /healthz 超时（stdout 的 failed_step 与 message 说明，人工确认）', '6': E6, '10': E1 } }),
  'service runtime-start': spec({ effect: 'local_write', mode: 'job', dry_run: true, output_schema: 'RuntimeStartResult',
    usage: 'service runtime-start [--task <计划任务名>] [--reason <原因>] [--health-timeout-s <秒>] [--interval <秒>] [--dry-run]',
    description: '拉起宕掉的本机 Runtime（Agent 可以自己执行，用户 2026-11-05 决定）：先 GET /healthz，已经在回答就什么都不做（state=already_running，退出码 0）；不回答才核对计划任务（本机回环地址、任务已启用且运行 scripts/start-runtime.ps1、没有正在运行的实例、Runtime 端口没有别的进程监听），任何一条不满足就拒绝（refused，退出码 2，什么都没启动）；通过后 schtasks /Run，每 --interval 秒（默认 3）探测 /healthz 并把进度写到 stderr，最长 --health-timeout-s 秒（默认 300；上一个进程的宿主租约要先过期，宿主脚本会自己重试）；应答后用与 service restart 相同的身份核验确认监听进程属于这个任务，并报告 instance_role 和维护状态。不排空、不停止任何进程；要重启在线的 Runtime 用 service restart。结果里的 log_file 是宿主日志。--dry-run 只列计划，不访问 Runtime 或操作系统。',
    flags: { task: str('计划任务名，默认 ACP_RUNTIME_TASK_NAME 或 ACP-Runtime-<ACP_PORT>；必须是运行 start-runtime.ps1 的任务'), reason: str('写进步骤记录的原因，默认 runtime down'), 'health-timeout-s': int('/Run 后等 /healthz 的最长秒数，默认 300'), interval: { ...int('探测 /healthz 的间隔秒，默认 3'), aliases: ['poll-seconds'] }, 'dry-run': bool('只输出计划步骤，不访问 Runtime、不执行 schtasks') },
    exit_codes: { '0': 'started（已启动并通过身份核验）、already_running（本来就在线，什么都没做）或 dry_run', '2': `${E2}；refused：启动前核验不过（任务不存在或已禁用、不是 Runtime 任务、任务的宿主脚本已在运行、端口被别的进程占用），或 schtasks /Run 失败——Runtime 都没有启动，message 写明原因`, '25': 'failed：已 /Run 但 /healthz 在时限内没有应答，或应答的进程没有通过任务身份核验——结果未知，不要重复启动，先 acp service maintenance-status，再看 log_file', '10': E1 } }),
  };
}

export function systemConfigSpecs(spec: ObjectSpec, WORKBENCH_EXITS: Record<string,string>): Record<string,CommandSpec> {
  return {
  'service configure-syncnet': spec({ usage: 'service configure-syncnet --input-file <request.json>', description: '由目标Runtime核验同库宿主与排空后，按服务器固定工具根只建不覆盖SyncNet配置；data_root只核对目标，不接受客户端工具路径，不调用模型或重启服务', effect: 'runtime_write', stdin_mode: 'explicit', input_schema: 'ConfigureSyncNetInput', output_schema: 'ConfigureSyncNetResult', exit_codes: WORKBENCH_EXITS }),
  };
}

export function systemDiscoverySpecs(spec: ObjectSpec, WORKBENCH_EXITS: Record<string,string>): Record<string,CommandSpec> {
  return {
  'service enhance-prompt': spec({ usage: 'service enhance-prompt <project_id> --input-file <request.json>', description: '按点位实际绑定的模型增强人工提示词，保存原文、增强版、规则与模型身份及用量；成功缓存不重复调用。point为image.workspace、video.workspace、video.mv或music.style；音乐在评审与冻结前增强。不提交媒体生成、不更换生成模型。', effect: 'external_model', positional: { min: 1, max: 1, names: ['project_id'] }, input_schema: 'EnhancePromptInput', output_schema: 'PromptEnhancement', exit_codes: WORKBENCH_EXITS }),
  'service prompt-reverse-models': spec({ usage: 'service prompt-reverse-models', description: '读取图片、视频、音乐反推的目标模型、支持格式及限制；不调用模型。', effect: 'read', output_schema: 'PromptReverseCatalog', exit_codes: WORKBENCH_EXITS }),
  'service reverse-prompt': spec({ usage: 'service reverse-prompt --input-file <request.json>', description: '从实际图片、完整视频或音频反推目标模型提示词；请求包含source_material_id、model_id和idempotency_key，可附instruction。只生成文字，不能还原原始提示词或参数；原件交给已配置的主评审模型，加载对应Skill并校验H3标准三字段、Qwen单段或YuE2风格格式。失败先用service prompt-enhancement读取回执，不换键盲重投。', effect: 'external_model', input_schema: 'ReversePromptInput', output_schema: 'ReversedPrompt', exit_codes: WORKBENCH_EXITS }),
  'service prompt-library': spec({ usage: 'service prompt-library', description: '读取图片、视频、音乐的提示词模型、系列和分类词库；人物优先，其次场景、物品和补充。只读，不调用模型。', effect: 'read', output_schema: 'PromptGeneratorCatalog', exit_codes: WORKBENCH_EXITS }),
  'service generate-prompts': spec({ usage: 'service generate-prompts --input-file <request.json>', description: '从一句想法与风格词条按选中系列分别生成提示词，每套经过公共提示词增强。media_type为image/video/music，series_ids省略时自由创作；random_styles=true时count指定每系列套数（1–12且不超过风格池），每套随机一种不重复媒介/曲风，tag_ids可限定范围（含reference.*参考图画风）；单套参考画风不与其他媒介混用；不生成媒体。用原idempotency_key恢复，失败保留各套原因与增强回执。', effect: 'external_model', input_schema: 'GeneratePromptsInput', output_schema: 'GeneratedPrompts', exit_codes: WORKBENCH_EXITS }),
  'service save-prompt-asset': spec({ usage: 'service save-prompt-asset <project_id> <enhancement_id> --input-file <request.json>', description: '将成功增强回执保存为长期复用的提示词资产，保留原文、增强版及来源；请求包含name和可选category。同名同回执重复保存复用原资产，不调用模型、不生成媒体。通过material-library list读取（prompt_media_type为all/image/video/music），沿用资产库分类、移出和回收站。保存由用户在页面选择，CLI不代选。', effect: 'human_only', positional: { min: 2, max: 2, names: ['project_id', 'enhancement_id'] }, input_schema: 'SavePromptAssetInput', output_schema: 'MaterialDescriptor', exit_codes: WORKBENCH_EXITS }),
  'service prompt-enhancement': spec({ usage: 'service prompt-enhancement <project_id> <enhancement_id>', description: '只读原提示词增强回执，包括原请求、成功或失败状态、模型原输出及用量；不再次调用文本模型。', effect: 'read', positional: { min: 2, max: 2, names: ['project_id', 'enhancement_id'] }, output_schema: 'PromptEnhancementRecord', exit_codes: WORKBENCH_EXITS }),
  'service build-info': spec({ usage: 'service build-info', description: '读取目标 Runtime 初始化时的源码及契约指纹，不提交任务、不刷新进程源码', effect: 'read', output_schema: 'BuildFingerprint', exit_codes: WORKBENCH_EXITS }),
  'service operations': spec({ usage: 'service operations', description: '读取已纳入共享契约的 Runtime 操作目录；未迁移的旧命令仍保留', effect: 'read', output_schema: 'RuntimeOperationCatalog', exit_codes: WORKBENCH_EXITS }),
  'service llm-settings': spec({ usage: 'service llm-settings', description: '读取 Runtime 的 LLM 设置（GET /runtime/llm）：revision、默认 Provider 与模型、每个 Provider 的 id、名称、协议、地址和可用模型。API 密钥永远不会返回，只给 has_api_key；只读，不测试连接。修改设置和连通性测试只能由用户在页面的「LLM 配置」完成（service llm-save、service llm-test 被 CLI 拒绝）', effect: 'read', output_schema: 'LlmSettings', exit_codes: { '0': '请求完成；has_api_key 只说明密钥是否已保存，不证明连得通', '6': WORKBENCH_EXITS['6']!, '10': WORKBENCH_EXITS['10']!, '26': WORKBENCH_EXITS['26']! } }),
  'service llm-save': spec({ usage: 'service llm-save --input-file <settings.json>', description: '保存 LLM 设置（PUT /runtime/llm，输入含 API 密钥）：只有用户能在页面的「LLM 配置」点「保存 LLM 配置」完成，CLI 一律拒绝执行（退出码 22，不发出任何请求），密钥也不经过 CLI。先用 service llm-settings 读出当前设置和 revision，讲给用户，再请用户去页面改', effect: 'human_only', input_schema: 'SaveLlmSettings', output_schema: 'LlmSettings', exit_codes: { '22': 'AGENT_POLICY_VIOLATION：human_only 命令，CLI 一律拒绝执行（不发出任何请求）；用 acp service llm-settings 读设置' } }),
  'service llm-test': spec({ usage: 'service llm-test', description: '用已保存的默认模型发一次连通性测试（POST /runtime/llm/test）：只有用户能在页面的「LLM 配置」点「测试已保存的默认模型」完成，CLI 一律拒绝执行（退出码 22，不发出任何请求）。先用 service llm-settings 读出默认 Provider 与模型，讲给用户，再请用户去页面测', effect: 'human_only', output_schema: 'LlmTestResult', exit_codes: { '22': 'AGENT_POLICY_VIOLATION：human_only 命令，CLI 一律拒绝执行（不发出任何请求）；用 acp service llm-settings 读设置' } }),
  };
}
