import { machineConfig } from './machine-config.ts';
/** Runtime maintenance from the CLI: `acp service drain | resume | maintenance-status | restart`. `restart` is scripts/runtime-maintenance-restart.ps1 in TypeScript, step
 * for step: bind the task instance, drain, wait until the restart is safe, stop its verified process tree, wait for its host lease to expire, `schtasks /Run`,
 * wait for /healthz. "Safe" is the Runtime's `restart_safe` (everything in flight resumes by itself after the restart: queued jobs stay queued, a running job that has
 * not ordered anything is started over, a cloud job holding its task id is collected from that id; anything else is listed in `restart_blockers`), at most 3 minutes;
 * `--wait-idle` keeps the old wait for a completely idle Runtime (`--timeout-min`, default 60). Each poll logs what the restart still waits for.
 * The drain carries a purpose: "restart" (the queue is fenced, the restart carries it over) by default, "idle" with --wait-idle; an older Runtime answers 400 to the
 * unknown key and is asked again without it. The stop helper reads /runtime/maintenance once more right before it stops anything: when the restart is no longer safe
 * it exits 3 (nothing stopped) and the CLI goes back to waiting until the original deadline. Whatever fails before the stop (a drain that does not get there in time,
 * the helper's identity check, a poll that throws) resumes the Runtime again (unless --keep-draining-on-timeout or --skip-drain), restarts nothing, and says in its
 * message which state the Runtime is in and which command to run next.
 * `runtime-start` brings up a Runtime that is DOWN (nothing answers /healthz): the stop helper's BeforeColdStart check (the task runs scripts/start-runtime.ps1, has no
 * running instance, nothing listens on the port), `schtasks /Run`, wait for /healthz, then bind the new instance the same way restart does. A Runtime that answers is
 * left alone (already_running). Agents may run it themselves (user decision 2026-11-05).
 * The existing `service start | inspect | status | stop` (ComfyUI processes) are untouched. */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { join } from 'node:path';
import { PlatformError, RuntimeMaintenanceStatus, RuntimeRestartResult, RuntimeStartResult } from '@acp/contract';
import type { SystemApi } from '@acp/sdk/system';
import { failFastRuntimeApi } from './runtime-client.ts';
import { connectionError } from './music/views.ts';

export const MAINTENANCE_SUBS = ['drain', 'resume', 'maintenance-status', 'restart', 'runtime-start'] as const;
export const DEFAULT_TASK = machineConfig().runtimeTaskName;
const TASK_NAME = /^[A-Za-z0-9_][A-Za-z0-9_. \\-]{0,127}$/;

function defaultRuntimeTaskName(env?: NodeJS.ProcessEnv): string {
  return env ? machineConfig(env).runtimeTaskName : DEFAULT_TASK;
}

/** The Runtime calls of the maintenance commands: a typed subset of the SDK client. */
export interface MaintenanceApi { system: Pick<SystemApi, 'getHealthz' | 'getMaintenance' | 'setMaintenance'> }
/** One request, a timeout, no retry: a draining or restarting Runtime must be seen as it is. */
export function maintenanceApi(baseUrl: string, fetchImpl?: typeof fetch): MaintenanceApi {
  return failFastRuntimeApi(baseUrl.replace(/\/+$/, ''), 15000, fetchImpl);
}
/** A connection failure is ADAPTER_UNAVAILABLE (exit 6) that names the request; any other error stays what the Runtime answered. */
const named = async <T>(what: string, call: () => Promise<T>): Promise<T> => { try { return await call(); } catch (e) { throw connectionError(e, what); } };

/** /healthz is a liveness probe: a 200 whose body is not the current contract (an older or newer Runtime) is still a Runtime that answers, so it is never mistaken for a stopped one. */
export const answeredOffContract = (error: unknown): boolean => error instanceof PlatformError && error.code === 'INTERNAL_ERROR' && /violates the contract: GET \/healthz/.test(error.message);
const idle = (value: RuntimeMaintenanceStatus) => value.idle && Object.values(value.in_flight).every(count => count === 0);
/** What the restart waits for: `restart_safe` by default; a Runtime that predates the field cannot say, so it is held to the stricter `idle`. */
const ready = (value: RuntimeMaintenanceStatus, o: Pick<RestartOptions, 'waitIdle'>) => (o.waitIdle ? idle(value) : (value.restart_safe ?? idle(value)));
const waitingFor = (o: Pick<RestartOptions, 'waitIdle'>) => (o.waitIdle ? 'idle' : 'restart_safe');
/** What a restart still waits for, from `restart_blockers` (empty text for a Runtime that predates the field or has none): the count and the first `limit` reasons. */
export function blockersText(value: Pick<RuntimeMaintenanceStatus, 'in_flight' | 'restart_blockers'>, limit = 3): string {
  const list = value.restart_blockers ?? [];
  if (!list.length) return '';
  const total = Math.max(list.length, value.in_flight.submitting ?? 0);
  return `${total} 项阻塞重启：${list.slice(0, limit).map(b => `${b.kind} ${b.id}（${b.reason}）`).join('；')}${total > limit ? `；另有 ${total - limit} 项` : ''}`;
}
/** POST /runtime/maintenance {action:drain}: new GraphJobs, native audio reviews, plan approvals and admission leases are refused until resume or a restart.
 * No purpose: the Runtime treats it as "idle" (what `acp service drain` has always done). */
export const serviceDrain = (api: MaintenanceApi, reason: string) => named('POST /runtime/maintenance', () => api.system.setMaintenance({ action: 'drain', reason }));
/** The same drain with a purpose: "restart" fences the queue for a restart (the restart carries the queued jobs over), "idle" lets in-flight and queued work finish. */
export const serviceDrainFor = (api: MaintenanceApi, reason: string, purpose: 'restart' | 'idle') =>
  named('POST /runtime/maintenance', () => api.system.setMaintenance({ action: 'drain', reason, purpose }));
export const serviceResume = (api: MaintenanceApi, reason: string) => named('POST /runtime/maintenance', () => api.system.setMaintenance({ action: 'resume', reason }));
export const serviceMaintenanceStatus = (api: MaintenanceApi) => named('GET /runtime/maintenance', () => api.system.getMaintenance());

export interface RestartOptions {
  reason: string; task: string; timeoutMin: number; pollSeconds: number; stopTimeoutSeconds: number; leaseWaitSeconds: number; healthTimeoutSeconds: number;
  skipDrain: boolean; keepDrainingOnTimeout: boolean; dryRun: boolean; baseUrl: string;
  /** Wait for a completely idle Runtime (the old behavior) instead of `restart_safe`. */
  waitIdle: boolean;
}
export interface RestartDeps {
  api: MaintenanceApi;
  /** Starts the task only after its definition and absence of running instances are rechecked. */
  schtasks(args: string[]): { status: number; output: string };
  taskIdentity(o: RestartOptions): TaskIdentity;
  stopTask(o: RestartOptions, identity: TaskIdentity): { status: number; output: string };
  beforeStart(o: RestartOptions, identity: TaskIdentity): { status: number; output: string };
  sleep(ms: number): Promise<void>;
  now(): Date;
  /** Milliseconds on a clock that only moves forward (timeouts). */
  elapsedMs(): number;
  /** Human progress lines (stderr). */
  log(line: string): void;
}
export const TaskIdentity = z.object({
  task_path: z.string().startsWith('\\'), definition_sha256: z.string().regex(/^[a-f0-9]{64}$/), instance_id: z.string().min(1),
  engine_pid: z.number().int().positive(), engine_created_at: z.string().min(1), listener_pid: z.number().int().positive(), listener_created_at: z.string().min(1),
}).strict();
export type TaskIdentity = z.infer<typeof TaskIdentity>;
/** The powershell.exe arguments of one run of scripts/runtime-task-identity.ps1. The stop helper exits 0 (stopped), 2 (identity not proven; nothing stopped), 3 (the restart is not safe any more;
 * nothing stopped, keep waiting) or 25 (the action started, the outcome is unknown). `-RequireIdle` makes it check idle instead of restart_safe (--wait-idle). */
export function taskCheckArgs(o: Pick<RestartOptions, 'task' | 'baseUrl' | 'waitIdle'>, action: 'Inspect' | 'Stop' | 'BeforeStart' | 'BeforeColdStart', identity?: TaskIdentity): string[] {
  return ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', fileURLToPath(new URL('../../../scripts/runtime-task-identity.ps1', import.meta.url)),
    '-TaskName', o.task, '-BaseUrl', o.baseUrl, '-Action', action, ...(action === 'Stop' && o.waitIdle ? ['-RequireIdle'] : []), ...(identity ? ['-ExpectedIdentityJson', JSON.stringify(identity)] : [])];
}
export function nativeTaskCheck(o: Pick<RestartOptions, 'task' | 'baseUrl' | 'waitIdle'>, action: 'Inspect' | 'Stop' | 'BeforeStart' | 'BeforeColdStart', identity?: TaskIdentity) {
  if (process.platform !== 'win32') return { status: 2, output: 'Scheduled task identity checks require Windows.' };
  const run = spawnSync('powershell.exe', taskCheckArgs(o, action, identity), { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return { status: run.status ?? -1, output: `${run.stdout ?? ''}${run.stderr ?? ''}${run.error?.message ?? ''}`.trim() };
}
export function realTaskIdentity(o: Pick<RestartOptions, 'task' | 'baseUrl' | 'waitIdle'>): TaskIdentity {
  const result = nativeTaskCheck(o, 'Inspect');
  if (result.status !== 0) throw new Error(result.output);
  return TaskIdentity.parse(JSON.parse(result.output));
}
export function realSchtasks(args: string[]): { status: number; output: string } {
  const run = spawnSync('schtasks.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return { status: run.status ?? -1, output: `${run.stdout ?? ''}${run.stderr ?? ''}${run.error ? String(run.error.message) : ''}`.trim() };
}

export function restartOptions(flags: Record<string, string | boolean>, baseUrl: string, env?: NodeJS.ProcessEnv): RestartOptions {
  const int = (name: string, fallback: number) => (typeof flags[name] === 'string' ? Number(flags[name]) : fallback);
  const fallbackTask = defaultRuntimeTaskName(env);
  const task = typeof flags.task === 'string' ? flags.task : fallbackTask;
  if (!TASK_NAME.test(task)) throw new PlatformError('VALIDATION_FAILED', `--task 不是合法的计划任务名：${task}`, `默认 ${fallbackTask}；任务名只含字母数字、下划线、点、空格、连字符和反斜杠。`, 422);
  const waitIdle = flags['wait-idle'] === true;
  const opts: RestartOptions = { reason: typeof flags.reason === 'string' ? flags.reason : 'maintenance restart', task, timeoutMin: int('timeout-min', waitIdle ? 60 : 3), pollSeconds: int('interval', 15),
    stopTimeoutSeconds: int('stop-timeout-s', 120), leaseWaitSeconds: int('lease-wait-s', 35), healthTimeoutSeconds: int('health-timeout-s', 300),
    skipDrain: flags['skip-drain'] === true, keepDrainingOnTimeout: flags['keep-draining-on-timeout'] === true, dryRun: flags['dry-run'] === true, baseUrl: baseUrl.replace(/\/+$/, ''), waitIdle };
  for (const [name, value, min] of [['timeout-min', opts.timeoutMin, 1], ['interval', opts.pollSeconds, 1], ['stop-timeout-s', opts.stopTimeoutSeconds, 1], ['health-timeout-s', opts.healthTimeoutSeconds, 1], ['lease-wait-s', opts.leaseWaitSeconds, 0]] as const)
    if (!Number.isSafeInteger(value) || value < min) throw new PlatformError('VALIDATION_FAILED', `--${name} 须为 ≥${min} 的整数`, `acp help service restart`, 422);
  return opts;
}

/** The plan, in the order the script runs it. Nothing is sent. */
export function restartPlan(o: RestartOptions) {
  return [
    { step: 'verify_target', detail: '核对本机HTTP监听进程属于唯一计划任务实例，固定实例、进程创建时间和任务定义摘要' },
    ...(o.skipDrain ? [{ step: 'check_drained', detail: `GET ${o.baseUrl}/runtime/maintenance：要求 state=draining 且 ${waitingFor(o)}=true，否则拒绝（--skip-drain）` }]
      : [{ step: 'drain', detail: `POST ${o.baseUrl}/runtime/maintenance {action:drain, reason:"${o.reason}", purpose:"${drainPurpose(o)}"}（旧 Runtime 对 purpose 回 400 时去掉 purpose 重发）` },
        { step: 'wait_idle', detail: `每 ${o.pollSeconds} 秒 GET /runtime/maintenance，直到 ${o.waitIdle ? 'idle=true（排队、运行中的任务和云任务全部结束，--wait-idle）' : 'restart_safe=true（在途的一切重启后都能自己接着跑：排队的保持排队，还没下单的运行中任务重来，已拿到云端任务号的按号接回；其它情况列在 restart_blockers，每次轮询写到 stderr）'}，最长 ${o.timeoutMin} 分钟；超时${o.keepDrainingOnTimeout ? '保持排空（--keep-draining-on-timeout）' : '自动 resume'}并停止，不重启` }]),
    { step: 'schtasks_end', detail: `重新核验 ${o.task} 的已固定实例，并再读一次 /runtime/maintenance：${o.waitIdle ? 'idle' : 'restart_safe（旧 Runtime 为 idle）'} 已变 false 时退出码 3、什么都没停止，回到等待直到原超时；通过才仅停止该实例的进程树（taskkill /PID /T）` },
    { step: 'wait_stopped', detail: `等旧进程不再回答 ${o.baseUrl}/healthz，最长 ${o.stopTimeoutSeconds} 秒；仍在回答则停止，不启动第二个宿主` },
    { step: 'wait_lease', detail: `等旧进程的宿主租约过期：${o.leaseWaitSeconds} 秒` },
    { step: 'schtasks_run', detail: `核对任务定义未变且无活跃实例，再 schtasks /Run /TN ${o.task}` },
    { step: 'wait_health', detail: `等 ${o.baseUrl}/healthz 应答，最长 ${o.healthTimeoutSeconds} 秒` },
    { step: 'verify', detail: '读 /runtime/maintenance（重启后进程从 normal 开始，排空状态只在内存里）' },
  ].map(s => ({ ...s, at: null as string | null }));
}

/** The command that runs this restart again (the Runtime stays where it is: with --skip-drain it is still draining from before). */
export const restartCommand = (o: Pick<RestartOptions, 'baseUrl' | 'task' | 'waitIdle' | 'skipDrain'>): string =>
  `acp service restart --base-url ${JSON.stringify(o.baseUrl)}${o.task !== DEFAULT_TASK ? ` --task ${JSON.stringify(o.task)}` : ''}${o.waitIdle ? ' --wait-idle' : ''}${o.skipDrain ? ' --skip-drain' : ''}`;
export const resumeCommand = (o: Pick<RestartOptions, 'baseUrl'>): string => `acp service resume --base-url ${JSON.stringify(o.baseUrl)}`;
/** The stop helper's answer in words: the `message` of its JSON line, else the raw text. */
const helperMessage = (output: string): string => {
  try { const parsed = JSON.parse(output); if (typeof parsed?.message === 'string') return parsed.message; } catch { /* plain text */ }
  return output.trim();
};
/** Why the Runtime drains for this restart: "restart" fences the queue (the restart carries the queued jobs over); --wait-idle waits for a completely idle Runtime, so its queue keeps running ("idle"). */
export const drainPurpose = (o: Pick<RestartOptions, 'waitIdle'>): 'restart' | 'idle' => (o.waitIdle ? 'idle' : 'restart');

export async function serviceRestart(o: RestartOptions, deps: RestartDeps): Promise<RuntimeRestartResult> {
  const base = { schema: 'acp-runtime-restart-v1' as const, dry_run: o.dryRun, task: o.task, base_url: o.baseUrl };
  if (o.dryRun) return RuntimeRestartResult.parse({ ...base, state: 'dry_run', steps: restartPlan(o), maintenance_after: null, resumed: false, failed_step: null, message: '只列出计划，未发送任何请求，未执行 schtasks', exit_code: 0 });
  const steps: Array<{ step: string; detail: string; at: string | null }> = [];
  const add = (step: string, detail: string) => { steps.push({ step, detail, at: deps.now().toISOString() }); deps.log(`[${steps.at(-1)!.at!.slice(11, 19)}] ${step}: ${detail}`); };
  const finish = async (state: RuntimeRestartResult['state'], exit_code: 0 | 2 | 25, extra: { failed_step?: string; message?: string; resumed?: boolean } = {}) => {
    let after: string | null = null;
    try { after = (await deps.api.system.getMaintenance()).state ?? null; } catch { /* the Runtime may be down; maintenance_after stays unknown */ }
    return RuntimeRestartResult.parse({ ...base, state, steps, maintenance_after: after, resumed: extra.resumed ?? false, failed_step: extra.failed_step ?? null, message: extra.message ?? null, exit_code });
  };
  const healthy = async () => { try { await deps.api.system.getHealthz({ timeoutMs: 5000 }); return true; } catch (error) { return answeredOffContract(error); } };

  let identity: TaskIdentity;
  try { identity = TaskIdentity.parse(deps.taskIdentity(o)); }
  catch (error) { return finish('refused', 2, { failed_step: 'verify_target', message: `未能证明目标Runtime属于计划任务；未排空或停止：${String((error as Error).message).slice(0, 500)}` }); }
  add('verify_target', `Bound ${identity.task_path} instance=${identity.instance_id} listener=${identity.listener_pid}`);

  // ---- everything before the stop ---------------------------------------------------------------------------------------------------------------
  // A failure here has stopped nothing, so the Runtime must not be left draining by accident: it is resumed (unless the caller asked to keep the drain, or
  // the drain is not ours: --skip-drain) and the message says which state it is in and which command moves on.
  const retry = `重试：${restartCommand(o)}`;
  const undo = async (why: string): Promise<{ resumed: boolean; text: string }> => {
    if (o.keepDrainingOnTimeout || o.skipDrain)
      return { resumed: false, text: `仍在排空，需要 ${resumeCommand(o)} 恢复接单（${o.skipDrain ? '--skip-drain：排空不是本命令发起的，没有代为恢复' : '--keep-draining-on-timeout'}）` };
    try {
      await serviceResume(deps.api, why.slice(0, 480));
      add('resume', `${why.slice(0, 120)}; Runtime resumed (normal).`);
      return { resumed: true, text: '已恢复接单' };
    } catch (error) {
      add('resume', `Resume failed: ${String((error as Error).message).slice(0, 200)}`);
      return { resumed: false, text: `恢复接单失败（${String((error as Error).message).slice(0, 200)}），Runtime 可能仍在排空，需要 ${resumeCommand(o)}` };
    }
  };
  let step = 'drain';
  let lastRefusal = '';
  let deadline = 0;
  const timedOut = async (current: RuntimeMaintenanceStatus) => {
    const blockers = o.waitIdle ? '' : blockersText(current);
    const settled = ready(current, o);
    const tail = await undo(`drain timed out after ${o.timeoutMin} min: ${o.reason}`);
    const head = settled ? `Runtime 在 ${o.timeoutMin} 分钟内没能稳定在 ${waitingFor(o)}（每次停止前的复核都不通过：${lastRefusal}）` : `Runtime 在 ${o.timeoutMin} 分钟内没有变 ${waitingFor(o)}`;
    return finish('drain_timeout', 2, { resumed: tail.resumed, failed_step: 'wait_idle', message: `${head}；in_flight=${JSON.stringify(current.in_flight)}${blockers ? `；${blockers}` : ''}。没有重启，${tail.text}${o.waitIdle ? '' : `。${blockers || lastRefusal ? '重启在等上面列出的任务' : '仍有任务在途'}，稍后重试，或用 --wait-idle 等全部结束`}；${retry}` });
  };
  const attemptStop = (): { status: number; output: string } => {
    try { return deps.stopTask(o, identity); }
    catch (error) { return { status: -1, output: String((error as Error).message) }; }
  };

  let stop = { status: -1, output: '' };
  try {
    let current: RuntimeMaintenanceStatus;
    if (!o.skipDrain) {
      add('drain', `draining ${o.baseUrl} (${o.reason}; purpose ${drainPurpose(o)})`);
      current = await drainForRestart(o, deps, add);
    } else {
      step = 'check_drained';
      current = await serviceMaintenanceStatus(deps.api);
      if (current.state !== 'draining' || !ready(current, o))
        return finish('refused', 2, { failed_step: 'check_drained', message: `--skip-drain 要求 Runtime 已排空且${o.waitIdle ? '空闲' : '可安全重启'}；state=${current.state} idle=${current.idle} restart_safe=${current.restart_safe ?? 'unknown'}${!o.waitIdle && blockersText(current) ? `；${blockersText(current)}` : ''}` });
      add('check_drained', `Runtime is draining and ${waitingFor(o)} (--skip-drain; drain purpose ${(current as { purpose?: string | null }).purpose ?? 'unknown'}).`);
    }
    deadline = deps.elapsedMs() + o.timeoutMin * 60000;
    step = 'wait_idle';
    for (;;) {
      while (!ready(current, o)) {
        const blockers = o.waitIdle ? '' : blockersText(current);
        if (deps.elapsedMs() >= deadline) return await timedOut(current);
        add('wait_idle', `Waiting for ${waitingFor(o)}: ${JSON.stringify(current.in_flight)}${blockers ? ` | ${blockers}` : ''}`);
        await deps.sleep(o.pollSeconds * 1000);
        current = await serviceMaintenanceStatus(deps.api);
      }
      if (current.state !== 'draining') return finish('refused', 2, { failed_step: 'check_drained', message: 'Runtime 已不在排空状态；未停止实例。' });
      if (!o.skipDrain)
        add('idle', o.waitIdle ? 'Runtime is drained and idle.' : `Runtime is drained and restart-safe; ${current.in_flight.graph_jobs_queued} queued and ${current.in_flight.graph_jobs_running} running job(s) and ${current.in_flight.music_provider_tasks_active} cloud task(s) resume after the restart.`);
      // Preserve the historical result step key while replacing task-name-only termination.
      add('schtasks_end', `Stopping verified instance ${identity.instance_id} of ${o.task}`);
      stop = attemptStop();
      // Exit 3: the helper read /runtime/maintenance again and it is no longer safe (a job started, a submission opened). Nothing was stopped: back to waiting, until the original deadline.
      if (stop.status !== 3) break;
      lastRefusal = helperMessage(stop.output);
      add('wait_idle', `Stop refused, nothing stopped: ${lastRefusal}`);
      if (deps.elapsedMs() >= deadline) return await timedOut(current);
      await deps.sleep(o.pollSeconds * 1000);
      current = await serviceMaintenanceStatus(deps.api);
    }
    if (stop.status === 2) {
      const tail = await undo('stop refused: identity not verified');
      return finish('refused', 2, { resumed: tail.resumed, failed_step: 'verify_target', message: `停止前身份核验未通过；未停止实例：${helperMessage(stop.output).slice(0, 500)}。${tail.text}；${retry}` });
    }
  } catch (error) {
    const reason = String((error as Error)?.message ?? error).slice(0, 300);
    const tail = await undo(`restart failed before the stop (${step}): ${reason}`);
    return finish('failed', 2, { resumed: tail.resumed, failed_step: step, message: `停止前失败（${step}）：${reason}。没有停止 Runtime，${tail.text}；${retry}` });
  }

  if (stop.status !== 0) return finish('failed', 25, { failed_step: 'schtasks_end', message: `已核验实例的停止结果未确认（退出码 ${stop.status}）：${stop.output.slice(0, 200)}。核对进程和原实例状态，不自动启动第二个宿主。` });
  const stopDeadline = deps.elapsedMs() + o.stopTimeoutSeconds * 1000;
  while (await healthy()) {
    if (deps.elapsedMs() >= stopDeadline)
      return finish('failed', 25, { failed_step: 'wait_stopped', message: `旧 Runtime 在停止后 ${o.stopTimeoutSeconds} 秒仍在回答 ${o.baseUrl}/healthz；不启动第二个宿主。先核对进程与原实例状态。` });
    await deps.sleep(2000);
  }
  add('wait_lease', `Old Runtime stopped; waiting ${o.leaseWaitSeconds} s for its host lease to expire`);
  await deps.sleep(o.leaseWaitSeconds * 1000);

  add('schtasks_run', `Starting scheduled task ${o.task}`);
  const beforeStart = deps.beforeStart(o, identity);
  if (beforeStart.status !== 0) return finish('refused', 2, { failed_step: 'verify_target', message: `启动前任务定义或实例核验未通过；未调用/Run：${beforeStart.output.slice(0, 500)}` });
  const start = deps.schtasks(['/Run', '/TN', o.task]);
  if (start.status !== 0) return finish('failed', 25, { failed_step: 'schtasks_run', message: `schtasks /Run 失败（退出码 ${start.status}）：${start.output.slice(0, 200)}。旧 Runtime 已停止，新的没有启动：人工启动 ${o.task}` });
  const healthDeadline = deps.elapsedMs() + o.healthTimeoutSeconds * 1000;
  while (!(await healthy())) {
    if (deps.elapsedMs() >= healthDeadline)
      return finish('failed', 25, { failed_step: 'wait_health', message: `Runtime 在 /Run 后 ${o.healthTimeoutSeconds} 秒内没有应答 ${o.baseUrl}/healthz；查看 runtime-data 日志` });
    await deps.sleep(3000);
  }
  const after = await serviceMaintenanceStatus(deps.api);
  try {
    const started = TaskIdentity.parse(deps.taskIdentity(o));
    if (started.task_path !== identity.task_path || started.definition_sha256 !== identity.definition_sha256 || started.instance_id === identity.instance_id) throw new Error('Task identity does not match a new instance of the frozen task definition');
  } catch (error) { return finish('failed', 25, { failed_step: 'verify_target', message: `新宿主身份未通过核验：${String((error as Error).message).slice(0, 500)}` }); }
  add('verify', `Runtime is up: maintenance state=${after.state}`);
  return finish('restarted', 0);
}

// ---- runtime-start: bring up a Runtime that is down ---------------------------------------------------------------------------------------------------
export interface StartOptions { task: string; baseUrl: string; healthTimeoutSeconds: number; pollSeconds: number; dryRun: boolean; reason: string }
export interface StartDeps {
  api: MaintenanceApi;
  /** The stop helper's BeforeColdStart check: exit 0 with {task_path, definition_sha256, action, working_directory}, else exit 2 and why. */
  coldStartCheck(o: StartOptions): { status: number; output: string };
  schtasks(args: string[]): { status: number; output: string };
  taskIdentity(o: StartOptions): TaskIdentity;
  sleep(ms: number): Promise<void>;
  now(): Date;
  elapsedMs(): number;
  log(line: string): void;
  /** Where start-runtime.ps1 writes the Runtime host's output. */
  logFile: string | null;
}
const ColdStartProof = z.object({ task_path: z.string().startsWith('\\'), definition_sha256: z.string().regex(/^[a-f0-9]{64}$/), action: z.string(), working_directory: z.string() }).strict();

export function startOptions(flags: Record<string, string | boolean>, baseUrl: string, env?: NodeJS.ProcessEnv): StartOptions {
  const int = (name: string, fallback: number) => (typeof flags[name] === 'string' ? Number(flags[name]) : fallback);
  const fallbackTask = defaultRuntimeTaskName(env);
  const task = typeof flags.task === 'string' ? flags.task : fallbackTask;
  if (!TASK_NAME.test(task)) throw new PlatformError('VALIDATION_FAILED', `--task 不是合法的计划任务名：${task}`, `默认 ${fallbackTask}；任务名只含字母数字、下划线、点、空格、连字符和反斜杠。`, 422);
  const opts: StartOptions = { task, baseUrl: baseUrl.replace(/\/+$/, ''), healthTimeoutSeconds: int('health-timeout-s', 300), pollSeconds: int('interval', 3), dryRun: flags['dry-run'] === true,
    reason: typeof flags.reason === 'string' ? flags.reason : 'runtime down' };
  for (const [name, value] of [['health-timeout-s', opts.healthTimeoutSeconds], ['interval', opts.pollSeconds]] as const)
    if (!Number.isSafeInteger(value) || value < 1) throw new PlatformError('VALIDATION_FAILED', `--${name} 须为 ≥1 的整数`, 'acp help service runtime-start', 422);
  return opts;
}
export function startPlan(o: StartOptions) {
  return [
    { step: 'probe', detail: `GET ${o.baseUrl}/healthz：已经在回答就什么都不做（already_running）` },
    { step: 'check_task', detail: `核对 ${o.task}：本机回环地址、任务已启用且运行 scripts/start-runtime.ps1、没有正在运行的实例、端口 ${new URL(o.baseUrl).port || '80'} 没有别的进程监听；不满足就拒绝，什么都不启动` },
    { step: 'schtasks_run', detail: `schtasks /Run /TN ${o.task}` },
    { step: 'wait_health', detail: `每 ${o.pollSeconds} 秒 GET /healthz，最长 ${o.healthTimeoutSeconds} 秒（上一个进程的宿主租约要先过期，宿主脚本会自己重试）` },
    { step: 'verify', detail: '核对监听进程属于这个任务的新实例（与 restart 相同的身份核验），读 /runtime/maintenance' },
  ].map(s => ({ ...s, at: null as string | null }));
}
export const runtimeStartCommand = (o: Pick<StartOptions, 'baseUrl' | 'task'>): string =>
  `acp service runtime-start --base-url ${JSON.stringify(o.baseUrl)}${o.task !== DEFAULT_TASK ? ` --task ${JSON.stringify(o.task)}` : ''}`;

export async function serviceRuntimeStart(o: StartOptions, deps: StartDeps): Promise<RuntimeStartResult> {
  const base = { schema: 'acp-runtime-start-v1' as const, dry_run: o.dryRun, task: o.task, base_url: o.baseUrl, log_file: deps.logFile };
  const steps: Array<{ step: string; detail: string; at: string | null }> = [];
  const add = (step: string, detail: string) => { steps.push({ step, detail, at: deps.now().toISOString() }); deps.log(`[${steps.at(-1)!.at!.slice(11, 19)}] ${step}: ${detail}`); };
  const done = (state: RuntimeStartResult['state'], exit_code: 0 | 2 | 25, extra: { failed_step?: string; message?: string; instance_role?: string | null; maintenance_after?: string | null } = {}) =>
    RuntimeStartResult.parse({ ...base, state, steps, instance_role: extra.instance_role ?? null, maintenance_after: extra.maintenance_after ?? null, failed_step: extra.failed_step ?? null, message: extra.message ?? null, exit_code });
  if (o.dryRun) return RuntimeStartResult.parse({ ...base, state: 'dry_run', steps: startPlan(o), instance_role: null, maintenance_after: null, failed_step: null, message: '只列出计划，未访问 Runtime，未执行 schtasks', exit_code: 0 });
  const logHint = deps.logFile ? `；看 ${deps.logFile}` : '';
  /** One /healthz: the role it reports, 'answering' for a 200 off the current contract, null when nothing answers. */
  const probe = async (): Promise<{ role: string | null } | null> => {
    try { const health = await deps.api.system.getHealthz({ timeoutMs: 5000 }) as { instance_role?: unknown }; return { role: typeof health.instance_role === 'string' ? health.instance_role : null }; }
    catch (error) { return answeredOffContract(error) ? { role: null } : null; }
  };
  const maintenance = async () => { try { return (await deps.api.system.getMaintenance()).state ?? null; } catch { return null; } };

  const before = await probe();
  if (before) {
    add('probe', `${o.baseUrl}/healthz already answers (instance_role ${before.role ?? 'unknown'}); nothing started`);
    return done('already_running', 0, { instance_role: before.role, maintenance_after: await maintenance(), message: 'Runtime 已经在线，没有启动任何东西' });
  }
  add('probe', `${o.baseUrl}/healthz does not answer (${o.reason})`);
  const check = deps.coldStartCheck(o);
  if (check.status !== 0) {
    let why = check.output.trim();
    try { const parsed = JSON.parse(why); if (typeof parsed?.message === 'string') why = parsed.message; } catch { /* plain text */ }
    const crashLoop = /already has a running instance/.test(why);
    return done('refused', 2, { failed_step: 'check_task', message: `启动前核验未通过，什么都没启动：${why.slice(0, 400)}${crashLoop ? `。任务的宿主脚本还在运行却没有 Runtime 应答：多半正在启动（等宿主租约过期），或子进程反复退出${logHint}；不要再启动第二份` : ''}` });
  }
  let proof: z.infer<typeof ColdStartProof>;
  try { proof = ColdStartProof.parse(JSON.parse(check.output)); }
  catch (error) { return done('refused', 2, { failed_step: 'check_task', message: `启动前核验的输出无法解析，什么都没启动：${String((error as Error).message).slice(0, 300)}` }); }
  add('check_task', `${proof.task_path} runs ${proof.action.slice(0, 200)}; no running instance, port free`);

  add('schtasks_run', `Starting scheduled task ${o.task}`);
  const run = deps.schtasks(['/Run', '/TN', o.task]);
  if (run.status !== 0) return done('failed', 2, { failed_step: 'schtasks_run', message: `schtasks /Run 失败（退出码 ${run.status}）：${run.output.slice(0, 200)}。Runtime 仍未启动；核对计划任务后重试：${runtimeStartCommand(o)}` });

  const deadline = deps.elapsedMs() + o.healthTimeoutSeconds * 1000;
  let up = await probe();
  while (!up) {
    if (deps.elapsedMs() >= deadline)
      return done('failed', 25, { failed_step: 'wait_health', message: `/Run 之后 ${o.healthTimeoutSeconds} 秒内 ${o.baseUrl}/healthz 没有应答${logHint}。任务可能还在启动，先 acp service maintenance-status 再看；不要重复启动` });
    add('wait_health', `Waiting for /healthz (${Math.round((deadline - deps.elapsedMs()) / 1000)} s left)`);
    await deps.sleep(o.pollSeconds * 1000);
    up = await probe();
  }
  try {
    const started = TaskIdentity.parse(deps.taskIdentity(o));
    if (started.task_path !== proof.task_path || started.definition_sha256 !== proof.definition_sha256) throw new Error('the listener belongs to a different task or a changed task definition');
    add('verify', `Runtime is up: instance ${started.instance_id}, listener ${started.listener_pid}, instance_role ${up.role ?? 'unknown'}`);
  } catch (error) {
    return done('failed', 25, { failed_step: 'verify', instance_role: up.role, maintenance_after: await maintenance(), message: `Runtime 已应答，但监听进程没有通过任务身份核验：${String((error as Error).message).slice(0, 300)}。先核对是谁在监听 ${o.baseUrl}` });
  }
  return done('started', 0, { instance_role: up.role, maintenance_after: await maintenance(), message: `Runtime 已启动（${o.task}）` });
}

/** The drain of a restart: purpose "restart" (idle with --wait-idle). A Runtime that predates the purpose has a strict request schema and answers 400 to the unknown key:
 * it is asked again without `purpose` (it has no fence, so the stop helper's last check is all that protects the restart there). */
async function drainForRestart(o: RestartOptions, deps: RestartDeps, add: (step: string, detail: string) => void): Promise<RuntimeMaintenanceStatus> {
  try { return await serviceDrainFor(deps.api, o.reason, drainPurpose(o)); }
  catch (error) {
    if (!(error instanceof PlatformError) || error.httpStatus !== 400) throw error;
    add('drain', `Runtime answered 400 to purpose "${drainPurpose(o)}" (an older Runtime, no queue fence); draining again without purpose`);
    return serviceDrain(deps.api, o.reason);
  }
}

/** The real `acp service <sub>` for the maintenance subcommands (the Runtime URL is --base-url, ACP_URL or http://127.0.0.1:8789). */
export async function runServiceMaintenanceCLI(sub: string, flags: Record<string, string | boolean>, injected: Partial<RestartDeps> & Partial<Pick<StartDeps, 'coldStartCheck' | 'logFile'>> & { fetch?: typeof fetch; startIdentity?: StartDeps['taskIdentity']; env?: NodeJS.ProcessEnv } = {}): Promise<unknown> {
  const env = injected.env ?? process.env;
  const resolvedMachine = machineConfig(env);
  const baseUrl = (typeof flags['base-url'] === 'string' ? flags['base-url'] : resolvedMachine.runtimeUrl).replace(/\/+$/, '');
  const api = injected.api ?? maintenanceApi(baseUrl, injected.fetch);
  const reason = typeof flags.reason === 'string' ? flags.reason : undefined;
  switch (sub) {
    case 'drain': return serviceDrain(api, reason ?? 'maintenance');
    case 'resume': return serviceResume(api, reason ?? 'maintenance finished');
    case 'maintenance-status': return serviceMaintenanceStatus(api);
    case 'restart': {
      const start = performance.now();
      return serviceRestart(restartOptions(flags, baseUrl, env), { api, schtasks: injected.schtasks ?? realSchtasks,
        taskIdentity: injected.taskIdentity ?? realTaskIdentity, stopTask: injected.stopTask ?? ((o, identity) => nativeTaskCheck(o, 'Stop', identity)), beforeStart: injected.beforeStart ?? ((o, identity) => nativeTaskCheck(o, 'BeforeStart', identity)), sleep: injected.sleep ?? (ms => new Promise(r => setTimeout(r, ms))),
        now: injected.now ?? (() => new Date()), elapsedMs: injected.elapsedMs ?? (() => performance.now() - start), log: injected.log ?? (line => process.stderr.write(line + '\n')) });
    }
    case 'runtime-start': {
      const start = performance.now(), dataDir = resolvedMachine.dataDir;
      return serviceRuntimeStart(startOptions(flags, baseUrl, env), { api, schtasks: injected.schtasks ?? realSchtasks,
        coldStartCheck: injected.coldStartCheck ?? (o => nativeTaskCheck({ ...o, waitIdle: false }, 'BeforeColdStart')), taskIdentity: injected.startIdentity ?? (o => realTaskIdentity({ ...o, waitIdle: false })),
        sleep: injected.sleep ?? (ms => new Promise(r => setTimeout(r, ms))), now: injected.now ?? (() => new Date()), elapsedMs: injected.elapsedMs ?? (() => performance.now() - start),
        log: injected.log ?? (line => process.stderr.write(line + '\n')), logFile: injected.logFile !== undefined ? injected.logFile : (dataDir ? join(dataDir, 'logs', 'runtime-child.log') : null) });
    }
    default: throw new PlatformError('VALIDATION_FAILED', `未知的 service 维护子命令 ${sub}`, `可用：${MAINTENANCE_SUBS.join(' | ')}`, 422);
  }
}
