import * as Contract from '@acp/contract/system';
import { RuntimeRestartResult, RuntimeStartResult } from '@acp/contract';
import { z } from 'zod';
import type { GeneralHelpNote } from '../general-help-types.ts';

type DomainHelpExample = NonNullable<GeneralHelpNote['examples']>[number];
const example = (description: string, args: string[], input?: Record<string, unknown>): DomainHelpExample => ({ description, args, ...(input ? { input } : {}) });
const read = (args: string[]): DomainHelpExample[] => [example('替换示例 ID 后读取现有状态，不创建任务', args)];

export const SYSTEM_DOMAIN_RESPONSE_SCHEMAS: Record<string,z.ZodTypeAny> = {
  'profiles list': Contract.ExecutionProfile.array(),
};

export const SYSTEM_DOMAIN_HELP: Record<string,GeneralHelpNote> = {
  'profiles list': { response_description: '裸ExecutionProfile数组，含profile_id、pipeline_id、locked_fields、tunable_fields、模型与工作流修订、资产包、version；locked_fields不应由调用者擅自覆盖。', examples: read(['profiles', 'list']) },
};

export const SYSTEM_COMMON_HELP: Record<string,GeneralHelpNote> = {
  'health backends': {
    response_description: '返回 ok、localGpu、runninghub、music 等健康字段。报告可读取即退出 0；ok:false 或某后端不可用不等于 CLI 调用失败。',
    recovery: ['读取报告中不可用后端的状态后再排障；本命令不启动服务，也不证明模型已成功执行。'],
  },
  'health balance': {
    response_description: '返回 sites 数组，国际站（runninghub.ai）在前、国内站（runninghub.cn）在后；每站有 configured、ok、remain_coins、remain_money（原样，不加货币符号）、remain_points（积分余额，1 积分 = ¥0.01，RH 币用完后扣积分；国内站 2026-11 起报告，国际站也会报告；不报告时为 null）。remain_coins 或 remain_points 为负数表示该站已欠费，先充值，再往这个站提交云端任务、running_tasks、stale、fetched_at、error。余额未知时为 null，不是 0；stale:true 表示数字是上次成功读数、最近一次查询失败。',
    recovery: ['某站 configured:false 表示 Runtime 没有它的密钥（RUNNINGHUB_INTERNATIONAL_API_KEY / RUNNINGHUB_CN_API_KEY）；error 是中文原因，不含密钥。'],
  },
  'health rh-usage': {
    response_description: '返回 rate_card（current 现行费率与 previous 旧费率，币/秒，按 ceil(费率×运行秒数) 收费）、rate_check（最近回执对费率表：matches / drift / no_recent）、totals / by_tier / by_purpose / by_epoch（tasks、run_seconds、coins 实际花费、coins_at_current_rates 按现价折算、tasks_charged_elsewhere 扣积分或钱包而没扣 RH 币的任务数）、tiers（档位按现价从低到高，含相对标准档的倍数）、workloads（每个工作流和站点的档位优先级：priority 1 即 recommended_tier）和 notes。',
    recovery: ['--project 限定项目；coverage 明示成功任务中可读币值与缺费用数量。缺费用不等于免费；积分、钱包和失败任务费用另核，不由 RH 币或余额推算本片总费用。', 'rate_check.status 为 drift 时，RunningHub 可能又调价了：估算会偏差，读官网会员页的每秒价格并更新 packages/contract/src/system/runninghub-usage.ts 的费率表。', 'workloads 里只有一个档位实测过的，不要凭单价盲目换档：先实测速度和显存。'],
  },
  'health gpu': {
    response_description: '返回 ok/status 与可用时的显存字段；服务端 HTTP 503 携带合法 degraded 报告时仍输出该 JSON 并退出 0。',
  },
};

const jsonValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.unknown()), z.record(z.string(), z.unknown())]);
const compat = (description: string) => jsonValue.optional().describe(description);
const port = compat('推荐整数端口，默认 8188；实际对 flag/body/位置参数选中的值调用 Number()，body null 视为未提供；此帮助不新增端口范围校验');
const host = compat('推荐主机名或 IP 字符串，默认 127.0.0.1；非 null 值实际调用 String()');
const stringOnly = (description: string) => compat(`${description}；只有 string 值生效，其他 JSON 类型被忽略`);
const systemStats = z.record(z.string(), z.unknown()).nullable().describe('ComfyUI /system_stats 的原 JSON 对象或 null；内部字段由服务版本决定，CLI 不作运行时结构验证');
const processInfo = z.object({ pid: z.number(), name: z.string().optional(), commandLine: z.string().optional(), creationDate: z.string().optional() }).passthrough().nullable();
const serviceAddress = { host: z.string().describe('返回值包含端口，例如 127.0.0.1:8188'), port: z.number() };
const serviceInput = 'JSON body 可省略，默认 {}；未知键被忽略。这里描述现有兼容解析，不新增运行时校验：flag 优先于 body，null 通过 ?? 回退；数值调用 Number()、布尔调用 Boolean()，路径只有字符串生效。建议传正常数字/布尔/字符串，避免类型强制转换。';
const serviceError = '查询成功直接输出结果，不带 data 信封；offline/unresponsive 也可退出 0。异常为 {code,message,fix}，结合退出码处理，不能仅凭退出 0 推断服务在线。';
export const SYSTEM_RESOURCE_SERVICE_REQUEST_SCHEMAS: Record<string,z.ZodTypeAny> = {
  'service status': z.object({ port, host }).passthrough(),
  'service inspect': z.object({
    receipt: stringOnly('已有服务回执 JSON 路径；有有效字符串时优先检查回执'), port, host,
    dir: stringOnly('兼容字段；当前 inspect 实现接收但不使用，不能靠它限定服务目录'),
  }).passthrough(),
  'service start': z.object({
    dir: stringOnly('ComfyUI 根目录；默认 ACP_LOCAL_GPU_DIR（兼容 COMFYUI_DIR），否则仓库上两级的 ComfyUI'),
    python: stringOnly('Python 可执行文件；默认 ACP_PYTHON（兼容 COMFYUI_PYTHON），否则系统 Python'),
    port, host,
    'vram-mode': compat('推荐 highvram|normalvram|lowvram|novram|cpu，默认 normalvram；String() 转换后必须属于该枚举'),
    vram_mode: compat('vram-mode 的 body 兼容别名；同来源同时给出时连字符键优先'),
    'reserve-vram-gib': compat('推荐 number，默认 1；Number() 转换后必须有限且在 0..16，支持小数'),
    reserve_vram_gib: compat('reserve-vram-gib 的 body 兼容别名'),
    'attention-backend': compat('推荐 sage|sdpa，默认 sage；当前仅 sage 添加 --use-sage-attention，其他值均不添加，未做枚举校验'),
    attention_backend: compat('attention-backend 的 body 兼容别名'),
    'disable-dynamic-vram': compat('推荐 boolean，默认 false；实际 Boolean() 转换，字符串 "false" 也为 true'),
    disable_dynamic_vram: compat('disable-dynamic-vram 的 body 兼容别名'),
    'wait-seconds': compat('推荐非负有限 number，默认 60；实际 Number() 转换，支持小数，当前没有范围校验'),
    wait_seconds: compat('wait-seconds 的 body 兼容别名'),
    'receipt-dir': stringOnly('回执和日志目录；默认 ACP_SERVICE_RECEIPT_DIR 或 ACP_DATA_DIR/service_runs；创建失败时回退 <数据目录>/service_runs（数据目录 = ACP_DATA_DIR，默认仓库 runtime-data/canvas-node-v2-real）'),
  }).passthrough(),
  'service stop': z.object({
    pid: compat('推荐整数 PID >4；选中值调用 Number()，最终须为大于 4 的整数；有效回执内的 number 型 pid 会覆盖显式 PID，仅目标仍为 null 时才按 port 查历史回执'),
    receipt: stringOnly('已有服务回执路径；只要文件可读且含 number 型 pid，该值就覆盖显式 PID；读取失败保留原目标，仅目标仍为 null 时才按 port 查找'),
    port: compat('推荐整数端口；仅在显式 PID 与回执处理后目标仍为 null 时查找既有启动回执的 PID，不直接按端口杀进程'),
    force: compat('推荐 boolean，默认 false；实际 Boolean() 转换，字符串 "false" 也为 true'),
  }).passthrough(),
};

export const SYSTEM_RESOURCE_SERVICE_RESPONSE_SCHEMAS: Record<string,z.ZodTypeAny> = {
  'service status': z.object({
    status: z.enum(['online', 'unresponsive', 'offline']), ...serviceAddress,
    tcp_connected: z.boolean(), online: z.boolean(), system_stats: systemStats,
  }).strict(),
  'service inspect': z.object({
    status: z.literal('inspected'), target: z.enum(['receipt', 'port']), ...serviceAddress,
    tcp_connected: z.boolean(), online: z.boolean(), pid: z.number().nullable(), process_alive: z.boolean().nullable(),
    process_info: processInfo.optional(), command: z.union([z.array(z.string()), z.string(), z.null()]),
    directory: z.string().nullable(), log: z.string().nullable(), receipt_path: z.string().nullable(),
    receipt: z.record(z.string(), z.unknown()).nullable(), system_stats: systemStats,
  }).strict(),
  'service start': z.discriminatedUnion('status', [
    z.object({ status: z.literal('already_online'), ...serviceAddress, system_stats: systemStats, message: z.string() }).strict(),
    z.object({ status: z.literal('started'), ...serviceAddress, pid: z.number().optional(), receipt: z.string(), log: z.string(), command: z.array(z.string()), system_stats: systemStats }).strict(),
  ]),
  'service stop': z.discriminatedUnion('status', [
    z.object({ status: z.literal('already_stopped'), pid: z.number(), stopped: z.literal(false), message: z.string(), receipt: z.string().nullable() }).strict(),
    z.object({ status: z.literal('stopped'), pid: z.number(), stopped: z.literal(true), receipt: z.string().nullable() }).strict(),
  ]),
};

export const SYSTEM_RESOURCE_SERVICE_HELP: Record<string,GeneralHelpNote> = {
  'service status': {
    request_required: false,
    request_description: `${serviceInput} body 字段为 port（推荐整数，默认 8188）、host（推荐字符串，默认 127.0.0.1）。port 优先级为 --port → body.port → 位置参数 → 默认值。`,
    response_description: `${serviceError} 结果含 status:"online"|"offline"|"unresponsive"、host（含 :port）、port:number、tcp_connected:boolean、online:boolean、system_stats:object|null。TCP 不通为 offline；TCP 通而 system_stats 未取得为 unresponsive。system_stats 内部结构由 ComfyUI 决定。`,
    examples: [{ description: '读取指定 ComfyUI 的 TCP 和 HTTP 健康', args: ['service', 'status', '--input-file', 'service.json'], input: { port: 8188, host: '127.0.0.1' } }],
    recovery: ['查询不会推进启动或停止；出现 offline/unresponsive 时检查已有回执、进程和日志，再决定后续操作。'],
  },
  'service inspect': {
    request_required: false,
    request_description: `${serviceInput} body 可含 receipt:string、port（推荐整数，默认 8188）、host（推荐字符串，默认 127.0.0.1）、dir:string。receipt 优先于端口检查，回执内 host 决定实际查询地址；位置参数只有以 .json 结尾时才作为 receipt。dir 目前接收但未使用。`,
    response_description: `${serviceError} 返回 status:"inspected"、target:"receipt"|"port"、host（含 :port）、port、tcp_connected/online 布尔；pid:number|null、process_alive:boolean|null、process_info?:{pid,name?,commandLine?,creationDate?}|null；command:string[]|string|null、directory/log/receipt_path:string|null、receipt:object|null、system_stats:object|null。回执与 system_stats 内字段为原数据，不能把回执旧状态当作实时健康。`,
    examples: [{ description: '结合原启动回执检查进程与实时健康', args: ['service', 'inspect', '--input-file', 'inspect.json'], input: { receipt: 'D:/ACP-evidence/service/comfyui-receipt.json' } }],
    recovery: ['只读核对。通过 port 查找只覆盖默认回执目录和 <数据目录>/service_runs；自定义回执目录应明确给 --receipt。缺失或损坏回执返回错误，不自动重建或启动服务。'],
  },
  'service start': {
    request_required: false,
    request_description: `${serviceInput} 可选 dir/python 字符串；host/port 默认 127.0.0.1/8188；vram-mode 或 vram_mode 默认 normalvram，转换后枚举 highvram|normalvram|lowvram|novram|cpu；reserve-vram-gib 或 reserve_vram_gib 默认 1，转换后有限且在 0..16；attention-backend 或 attention_backend 推荐 sage|sdpa、默认 sage，实际未校验枚举；disable-dynamic-vram 或 disable_dynamic_vram 默认 false；wait-seconds 或 wait_seconds 默认 60，当前无范围校验；receipt-dir 为可选字符串。各兼容字段的优先级为 flag → 连字符 body → 下划线 body → 默认；flag 的下划线写法（--vram_mode 等）和 --timeout（wait-seconds 的别名）由命令行解析器先映射成连字符名，与连字符名同时给出报参数重复。JSON 的 receipt_dir 和 timeout 不生效。`,
    response_description: '成功结果按 status 分支：already_online 返回 {status,host:string,port:number,system_stats:object,message:string}，没有新 pid/receipt/log；started 返回 {status,host,port,pid?:number,receipt:string,log:string,command:string[],system_stats:object}。host 包含 :port。system_stats 是 ComfyUI 原对象。启动提前退出为 INTERNAL_ERROR/退出 10；等待超时为 RUNTIME_BUSY/退出 7，stdout 是 {code,message,fix} 错误信封而非 started；fix 含保留的日志路径。',
    examples: [{ description: '按显式配置启动 ComfyUI 并等待健康；帮助仅展示，不执行', args: ['service', 'start', '--input-file', 'service-start.json'], input: { dir: '/opt/ComfyUI', python: '/usr/bin/python3', port: 8188, host: '127.0.0.1', vram_mode: 'normalvram', reserve_vram_gib: 1, attention_backend: 'sdpa', disable_dynamic_vram: false, wait_seconds: 60, 'receipt-dir': 'D:/ACP-evidence/service' } }],
    recovery: [
      '启动超时将回执标为 starting_unverified 并保留进程，不自动终止或重新提交启动。先用原回执 inspect、status 与日志核对，避免重复服务。',
      '已在线时直接复用，但仍先校验 dir/main.py 和 python 路径存在。端口已占用却不能返回 system_stats 时拒绝启动。',
      '默认路径来自 COMFYUI_DIR/COMFYUI_PYTHON/ACP_SERVICE_RECEIPT_DIR；回执目录创建失败可回退 <数据目录>/service_runs。回执不是 task_id，也没有 Runtime 任务续跑接口。',
    ],
  },
  'service stop': {
    request_required: false,
    request_description: `${serviceInput} body 可含 pid（推荐整数 >4）、receipt:string、port（推荐整数）、force:boolean=false。先取 flag/body/位置 PID；显式receipt必须存在且是带number型pid的有效JSON，回执 PID 会覆盖显式 PID；坏回执直接拒绝，不回退另一个PID。仅目标仍为 null 时才按 port 查找历史回执，并核对实际--port参数；最终目标必须为整数PID >4。port不是直接按端口结束进程。`,
    response_description: '直接返回两种结果：{status:"already_stopped",pid:number,stopped:false,message:string,receipt:string|null}，或 {status:"stopped",pid:number,stopped:true,receipt:string|null}。停止前按原回执和实际启动时间、执行路径、命令行核验精确进程身份，并再次核对身份未变化；只有实际进程退出且回执未被其他操作改写才返回stopped:true。仍存活时RUNTIME_BUSY退出7并保留原回执；身份/目标校验失败退出2。',
    examples: [{ description: '按原启动回执发出停止请求；帮助仅展示，不停止服务', args: ['service', 'stop', '--input-file', 'service-stop.json'], input: { receipt: 'D:/ACP-evidence/service/comfyui-receipt.json', force: false } }],
    recovery: ['Windows默认不使用/F；仅force经既有Boolean转换为true时使用/F，普通停止失败不会自动强杀；JSON请使用布尔true/false，字符串"false"仍会转为true。/T针对已核验目标的子进程树。失败后保留原回执并inspect实际身份；PID可能复用，不能沿用旧PID猜测目标。进程已退出但回执被并发改写时返回RUNTIME_BUSY，不覆盖别人的回执。'],
  },
};

export const SYSTEM_EXTRA_RESPONSE_SCHEMAS: Record<string,z.ZodTypeAny> = {
  'service drain': Contract.RuntimeMaintenanceStatus,
  'service resume': Contract.RuntimeMaintenanceStatus,
  'service maintenance-status': Contract.RuntimeMaintenanceStatus,
  'service restart': RuntimeRestartResult,
  'service runtime-start': RuntimeStartResult,
};

export const SYSTEM_EXTRA_HELP: Record<string,GeneralHelpNote> = {
  'service runtime-start': { response_description: '返回 RuntimeStartResult：state=started（已启动并核验）、already_running（本来就在线，什么都没做）、dry_run、refused（启动前核验不过，什么都没启动）或 failed（已 /Run，结果未知）；instance_role 是 /healthz 报告的实例角色，maintenance_after 是启动后的维护状态，log_file 是宿主日志，steps 是每一步的时间和说明。',
    examples: [{ description: '只列出启动步骤，零外部执行', args: ['service', 'runtime-start', '--dry-run'] }],
    recovery: ['退出码 6、acp service maintenance-status 也退出 6 时用它拉起 Runtime；已经在线时它什么都不做，可以放心重跑。', 'refused 且提示任务的宿主脚本已在运行：Runtime 多半正在启动（等宿主租约过期）或子进程反复退出，先等一会再 maintenance-status，反复失败时看 log_file，交工程会话；不要再启动第二份。', 'failed（退出码 25）：不要重复启动，先 acp service maintenance-status 看是否已经起来，再看 log_file。'] },
  'service drain': { response_description: '以 --reason（默认 maintenance）排空后返回 RuntimeMaintenanceStatus；draining 表示停止接受新工作，idle=true 才表示所有在途计数为零，restart_safe=true 表示在途的一切重启后都会自己接着跑（排队的保持排队，还没下单的运行中任务重来，已拿到云端任务号的按号接回），阻塞项见 restart_blockers（此时重启不丢任务）。本命令不带 purpose，等同 purpose=idle：在途和排队的任务继续跑完，只拒绝新工作；service restart 自己的排空带 purpose=restart（冻结队列、拦下首次付费创建），--wait-idle 时带 idle，旧 Runtime 对 purpose 回 400 时去掉 purpose 重发。仅接受本机回环地址（127.0.0.1 或 ::1）的请求，其它来源返回 403。',
    recovery: ['使用 service maintenance-status 等待 restart_safe（或 --wait-idle 时等 idle）；准备放弃维护时执行 service resume。', '排空期间新的图任务得到 503 RUNTIME_MAINTENANCE：未创建任务，平台恢复后用同一幂等键重试即可。'] },
  'service resume': { response_description: '以 --reason（默认 maintenance finished）恢复后返回 RuntimeMaintenanceStatus；state=normal 表示重新接受新工作，不证明旧任务已经完成。',
    recovery: ['若 Runtime 不可达，先核实对应宿主健康，避免误操作不同 --base-url 的实例。'] },
  'service maintenance-status': { response_description: 'GET /runtime/maintenance 返回 state/reason/since/in_flight/idle/restart_safe/restart_blockers/purpose；restart_safe=true 表示在途的一切重启后都会自己接着跑，restart_blockers 列出不能这样接着跑的项（kind:id 和原因，最多 50 条）；in_flight.submitting 就是阻塞重启的项数（restart_blockers 的长度：例如图任务已开始向提供方提交但还没有外部任务号，或正在发送的模型审查）；purpose 是排空目的（restart 或 idle，normal 时为 null）。idle 为 true 时 restart_safe 一定为 true。旧 Runtime 不返回 restart_safe、restart_blockers、purpose、submitting，此时只能按 idle 判断。维护状态属于当前进程内存，重启后回 normal。',
    recovery: ['查询失败不等于 idle；核实宿主状态后再决定重启。'] },
  'service restart': { response_description: '返回 RuntimeRestartResult。dry-run 分支 state=dry_run、dry_run=true、steps[].at=null、maintenance_after=null、resumed=false、failed_step/message/exit_code；不发 HTTP 也不执行 schtasks。真实分支 state=restarted/drain_timeout/refused/failed，steps 记录时间；查看 failed_step 与 message，exit_code 为0/2/25（停止之前的失败、排空超时、refused 都是 2，且没有停止 Runtime、已 resume 恢复接单；--keep-draining-on-timeout 或 --skip-drain 时 message 写明仍在排空并给出 acp service resume 命令）。停止助手在最后一次复核发现 restart_safe 已变 false 时以退出码 3 拒绝，命令回到轮询直到原超时。--task 默认为 ACP_RUNTIME_TASK_NAME 或 ACP-Runtime-<ACP_PORT>；默认等 restart_safe=true（最长 3 分钟，--timeout-min 可改）：排队和运行中的任务不必等完，重启后按原外部任务号继续查询云任务，未提交的排队任务重新排队；--wait-idle 才等 Runtime 完全空闲（--timeout-min 默认 60）。--skip-drain 要求已 draining 且 restart_safe（--wait-idle 时为 idle）。',
    examples: [{ description: '只显示维护步骤，零外部执行', args: ['service', 'restart', '--dry-run'] }, { description: '显示等完全空闲的旧流程步骤，零外部执行', args: ['service', 'restart', '--wait-idle', '--dry-run'] }],
    recovery: ['仅支持本机loopback HTTP origin；排空前核对监听进程属于唯一计划任务实例，停止前重核实例/进程出生时间，启动前后核对任务定义。verify_target拒绝时不降级为按任务名停止。', 'drain_timeout 以及停止之前的任何失败默认自动 resume（message 写“已恢复接单”）；指定 --keep-draining-on-timeout（或用 --skip-drain 接手别人的排空）才保持排空，message 写“仍在排空，需要 acp service resume --base-url …”。message 末尾带重试命令。仍有任务在提交时稍后重试；重启前后在途的云任务按原外部任务号继续，不会重复提交。', 'failed 或退出码25时核对旧进程、host lease、计划任务和健康响应；禁止盲目重复启动第二个宿主。'] },
};
