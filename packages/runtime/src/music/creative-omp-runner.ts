import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { MusicCreateOmpRunRecord, PlatformError, type SongMaterialIdentity } from '@acp/contract';
import { assertZeroPaidAllowed } from '../execution/zero-paid-guard.ts';
import { defaultOmpOmniOptions } from '../media/omp-omni-transport.ts';
const writeJsonAtomic = (path: string, value: unknown) => { mkdirSync(dirname(path), {recursive:true}); const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n'); renameSync(tmp, path); };
export const OMP_SYSTEM = '你是中文音乐创作主创，当前只进行文字推敲。所有资料已完整嵌入用户消息。不得使用任何工具、读取文件、调查代码或修理运行环境。'
  + '即使看到文件名也只把它当资料标签，不要打开。直接输出用户要求的完整合法JSON，不输出思维链，不假装完成查重、媒体生成或发布。';
/** run-overlay.yml: OMP's own safety nets are off so that a retry or fallback can never replace the verified lead model. */
export const ompOverlay = (selector: string): string => `advisor:
  enabled: false
autoResume: false
recap:
  enabled: false
features:
  unexpectedStopDetection: false
contextPromotion:
  enabled: false
mcp:
  enableProjectConfig: false
enabledModels:
  - ${selector}
retry:
  enabled: false
  maxRetries: 0
  usageAwareFallback: false
  modelFallback: false
  fallbackChains: {}
`;

/** Test seams. Production uses the defaults. */
export interface OmpDeps {
  /** executable and leading args (tests run a fake OMP script through node) */
  command?: { file: string; prefixArgs?: string[] };
  env?: NodeJS.ProcessEnv;
  pollMs?: number; timeoutMs?: number; stallMs?: number;
  kill?(pid: number): void;
  log?(line: string): void;
  spawnImpl?: typeof spawn;
}
/** Whole process tree: taskkill /T /F on Windows (a plain kill leaves OMP's children running), SIGKILL elsewhere. */
export function killTree(pid: number): void {
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    try { spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 20000 }); return; } catch { /* fall through */ }
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

export function resolveOmpCli(env: NodeJS.ProcessEnv = process.env): string {
  const own = defaultOmpOmniOptions(env).cliPath;
  if (env.ACP_OMP_CLI) return existsSync(env.ACP_OMP_CLI) ? env.ACP_OMP_CLI : unavailable(`ACP_OMP_CLI 指向的文件不存在：${env.ACP_OMP_CLI}`);
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    for (const name of process.platform === 'win32' ? ['omp.exe', 'omp.cmd', 'omp'] : ['omp']) { const p = join(dir, name); if (dir && existsSync(p)) return p; }
  }
  return existsSync(own) ? own : unavailable('找不到 OMP CLI（omp）；设置 ACP_OMP_CLI 或安装 OMP');
}
const unavailable = (message: string): never => { throw new PlatformError('ADAPTER_UNAVAILABLE', message, '核对 OMP 安装；不要改用别的模型。', 503); };

export function ompArgv(cli: string, selector: string, overlay: string, sessions: string, prompt: string, timeoutMs: number): string[] {
  return [cli, '--model', selector, '--thinking', 'high', '--config', overlay, '--system-prompt', OMP_SYSTEM, '--no-tools', '--no-extensions', '--no-skills', '--no-rules', '--no-lsp',
    '--no-pty', '--no-title', '--no-prewalk', '--session-dir', sessions, '--max-time', `${Math.ceil(timeoutMs / 1000)}s`, '--mode', 'json', '-p', '@' + prompt];
}

type Outcome = 'ok' | 'exit_nonzero' | 'timeout' | 'stall' | 'interrupted';

export type CreativeOmpPaths = { prompt: string; overlay: string; sessions: string; events: string; stderr: string; run: string; lock: string };
export function eventsClosed(path: string): boolean {
  try { return readFileSync(path, 'utf8').split(/\r?\n/).some(line => { try { return JSON.parse(line)?.type === 'agent_end'; } catch { return false; } }); } catch { return false; }
}
export function creativeOmpTerminalEvidence(run: Partial<ReturnType<typeof MusicCreateOmpRunRecord.parse>> | null | undefined, events: string): boolean {
  return !!run && (run.process_exited === true || typeof run.exit_code === 'number' || run.validation?.code === 'spawn_error' || run.recovered === true && eventsClosed(events));
}
const processAlive = (pid: unknown): boolean => {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException)?.code === 'EPERM'; }
};
/** true while the host that holds the label's lock, or the OMP child it started, is still running (the child may outlive a crashed host and finish). */
export function creativeOmpLockAlive(lock: { pid?: unknown; child_pid?: unknown } | null | undefined): boolean {
  return processAlive(lock?.pid) || processAlive(lock?.child_pid);
}
/**
 * A label whose host ended while OMP was running (a Runtime restart or crash, a power loss): the lock is left behind, no run receipt was written, neither the
 * host nor the OMP child (recorded in the lock) is alive and the event stream never closed. Nothing can finish that request any more, so it is closed as an interrupted technical
 * attempt with the original lock kept in the receipt; the review status then offers the next attempt label. A closed stream is not an orphan: `--recover`
 * extracts its reply. Returns the receipt, or null when the label is not such an orphan.
 */
export function closeOrphanedCreativeOmp(p: CreativeOmpPaths, o: { selector: string; promptSha: string; now(): string }): ReturnType<typeof MusicCreateOmpRunRecord.parse> | null {
  if (!existsSync(p.lock) || existsSync(p.run) || eventsClosed(p.events)) return null;
  let lock: Record<string, unknown>;
  try { lock = JSON.parse(readFileSync(p.lock, 'utf8')); } catch { return null; }
  // Without the child's pid the spawn is not proven to have been recorded (the host may have died between spawn and the lock rewrite): stays unknown.
  if (typeof lock.child_pid !== 'number' || creativeOmpLockAlive(lock)) return null;
  const started = typeof lock.started_at === 'string' ? Date.parse(lock.started_at) : NaN;
  const record = MusicCreateOmpRunRecord.parse({
    ...(typeof lock.project_id === 'string' ? { project_id: lock.project_id } : {}), ...(lock.request_material ? { request_material: lock.request_material } : {}),
    schema: 'music-create-omp-run-v1', executor: 'local_OMP', model_selector: o.selector, exit_code: null, prompt_sha256: o.promptSha, tools_enabled: false, media_generation: false,
    elapsed_seconds: Number.isFinite(started) ? Math.max(0, Math.round((Date.parse(o.now()) - started) / 10) / 100) : 0,
    outcome: 'interrupted', label: typeof lock.label === 'string' ? lock.label : undefined, started_at: typeof lock.started_at === 'string' ? lock.started_at : undefined, finished_at: o.now(),
    signal: null, killed: false, process_exited: true, host_ended: { lock, reason: '运行该 label 的进程已结束（Runtime 重启、崩溃或断电），没有写回执，事件流未结束' },
  });
  try { writeFileSync(p.run, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' }); } catch { return null; }
  rmSync(p.lock, { force: true });
  return record;
}
/** The original one-session runner; the Runtime owns its intent lock and always writes the original run receipt. */
export async function executeCreativeOmp(o: { directory: string; p: CreativeOmpPaths; cli: string; selector: string; label: string; promptSha: string;
  timeoutMs: number; stallMs: number; pollMs: number; retryOf?: string | null; now(): string; od?: OmpDeps;
  binding?: { project_id: string; request_material: SongMaterialIdentity } }): Promise<ReturnType<typeof MusicCreateOmpRunRecord.parse> | null> {
  assertZeroPaidAllowed('omp_cli', 'executeCreativeOmp', o.od?.env ?? process.env);
  const { directory, p, cli, selector, label, promptSha, timeoutMs, stallMs, pollMs, retryOf, now, binding } = o, od = o.od ?? {};
  const argvTail = ompArgv('', selector, p.overlay, p.sessions, p.prompt, timeoutMs).slice(1);
  if (!existsSync(p.overlay)) writeFileSync(p.overlay, ompOverlay(selector), {flag:'wx'});
  // The lock proves "someone is running this label"; wx makes two starters impossible.
  try { writeFileSync(p.lock, JSON.stringify({ schema: 'music-create-omp-lock-v1', ...binding, pid: process.pid, label, started_at: now() }) + '\n', { flag: 'wx' }); }
  catch { return null; }

  const started = Date.now(), startedAt = now();
  const log = od.log ?? ((line: string) => process.stderr.write(line + '\n'));
  const out = openSync(p.events, 'w'), err = openSync(p.stderr, 'w');
  let child: ChildProcess | undefined, outcome = 'ok' as Outcome, killed = false, processExited = false, exitCode: number | null = null, signal: string | null = null, spawnError: string | null = null;
  const kill = od.kill ?? killTree;
  const onSignal = (sig: NodeJS.Signals) => () => { outcome = 'interrupted'; killed = true; signal = sig; if (child?.pid) kill(child.pid); };
  const handlers = (['SIGINT', 'SIGTERM'] as const).map(s => [s, onSignal(s)] as const);
  for (const [s, h] of handlers) process.on(s, h);
  try {
    child = (od.spawnImpl ?? spawn)(cli, [...(od.command?.prefixArgs ?? []), ...argvTail], { cwd: directory, stdio: ['ignore', out, err], windowsHide: true, shell: false, env: od.env ?? process.env });
    const exited = new Promise<void>(resolve => {
      child!.once('error', e => { spawnError = String((e as Error).message); resolve(); });
      child!.once('exit', (code, sig) => { processExited = true; exitCode = code; signal = signal ?? sig; resolve(); });
    });
    if (child.pid) writeFileSync(p.lock, JSON.stringify({ schema: 'music-create-omp-lock-v1', ...binding, pid: process.pid, child_pid: child.pid, label, started_at: startedAt }) + '\n');
    let finished = false;
    void exited.then(() => { finished = true; });
    let lastSize = -1, lastChange = Date.now();
    const pollingMs = od.pollMs ?? pollMs;
    while (!finished) {
      await Promise.race([exited, new Promise(r => setTimeout(r, pollingMs))]);
      if (finished) break;
      const size = statSync(p.events).size, now = Date.now(), elapsed = now - started;
      if (size !== lastSize) { lastSize = size; lastChange = now; }
      const lines = readFileSync(p.events, 'utf8').split('\n').length - 1, stalled = now - lastChange;
      log(JSON.stringify({ omp: label, elapsed_s: Math.round(elapsed / 1000), events: lines, bytes: size, ...(stalled >= 30000 ? { stalled_s: Math.round(stalled / 1000) } : {}) }));
      if (outcome === 'interrupted') { await exited; break; }
      if (elapsed > timeoutMs || stalled > stallMs) {
        outcome = elapsed > timeoutMs ? 'timeout' : 'stall'; killed = true;
        if (child.pid) kill(child.pid);
        await exited; // A kill request or elapsed timeout does not prove that the child exited.
        break;
      }
    }
    if (outcome === 'ok' && (spawnError || (exitCode !== null && exitCode !== 0) || (exitCode === null && signal))) outcome = 'exit_nonzero';
  } finally {
    for (const [s, h] of handlers) process.off(s, h);
    try { closeSync(out); } catch { /* closed */ }
    try { closeSync(err); } catch { /* closed */ }
    // run.json is the record of what happened, written before anything else can fail.
    const base = { ...binding, schema: 'music-create-omp-run-v1' as const, executor: 'local_OMP' as const, model_selector: selector, exit_code: exitCode, elapsed_seconds: Math.round((Date.now() - started) / 10) / 100,
      prompt_sha256: promptSha, tools_enabled: false as const, media_generation: false as const, outcome, label, started_at: startedAt, finished_at: now(), signal, killed, process_exited: processExited,
      ...(retryOf ? { retry_of: retryOf } : {}), ...(spawnError ? { validation: { ok: false, code: 'spawn_error', message: spawnError } } : {}) };
    writeJsonAtomic(p.run, MusicCreateOmpRunRecord.parse(base));
    if (processExited || spawnError) try { rmSync(p.lock, { force: true }); } catch { /* best effort */ }
  }

  return MusicCreateOmpRunRecord.parse(JSON.parse(readFileSync(p.run, 'utf8')));
}
