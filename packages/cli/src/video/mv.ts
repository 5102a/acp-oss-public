import { machineConfig } from '../machine-config.ts';
/** `acp mv` command group: dispatch, production dependencies (MvDeps), error -> exit-code mapping.
 * stdout carries JSON only (the poll modes add one NDJSON line per poll before the final result); errors are {code,message,fix}.
 * Exit codes are MV_EXIT: 0 reached, 2 refused / blocked, 21 awaiting a human, 22 human-only, 24 in progress, 25 unknown outcome, 27/28/29 paid refusals.
 * Server-side PAID_* denials use the same named mapping as the other CLI groups. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statfsSync } from 'node:fs';
import { constants as osConstants, setPriority } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { MV_EXIT } from '@acp/contract/video';
import { PlatformError } from '@acp/contract';
import { EXIT_RETRY_LATER, EXIT_RUNTIME_UNREACHABLE, RuntimeUnavailable, createRuntimeFetch } from '../runtime-retry.ts';
import { HttpCreativePlatformApi } from '@acp/sdk/client';
import { createSongApi } from '@acp/sdk/music';
import * as media from '@acp/runtime/production-media';
import { runACPTool } from '@acp/runtime/acp-tools';
import { MvLeased, MvLocked, MvRefusal, isTransportError, leasedResult, lockedResult, memoizedByFile, refusalResult, errorText, sameCommand, type Flags, type MvDeps, type MvEngine, type MvResult } from './mv-core.ts';
import { paidDenialCode, paidDenialRefusal } from './mv-gate.ts';
import type { MvApi, MvSongs } from './mv-api.ts';
import { renderResult } from '../result-protocol.ts';
import { runMvDoctor } from './mv-doctor.ts';
import { runMvSourceLock } from './mv-source-lock.ts';
import { runMvWindow } from './mv-window-cmd.ts';
import { runMvPlan } from './mv-plan.ts';
import { runMvPrepare } from './mv-prepare.ts';
import { runMvConfirm } from './mv-confirm.ts';
import { runMvResume } from './mv-resume.ts';
import { runMvStatus } from './mv-status.ts';
import { runMvReconcile } from './mv-reconcile.ts';
import { runMvFetch } from './mv-fetch.ts';
import { runMvSyncnet } from './mv-syncnet.ts';
import { runMvReview } from './mv-review.ts';
import { runMvRework } from './mv-rework.ts';
import { runMvSubtitles } from './mv-subtitles.ts';
import { runMvAssemble } from './mv-assemble.ts';
import { runMvQc } from './mv-qc.ts';
import { runMvPropose } from './mv-propose.ts';
import { runMvApprove, runMvConfirmation } from './mv-confirmation.ts';
import { runMvAttach } from './mv-attach.ts';
import { runMvAuto } from './mv-auto.ts';
import { runMvSample } from './mv-sample.ts';
import { runMvApplyReject, runMvFinal } from './mv-final.ts';
import { runMvClips } from './mv-clips.ts';
import { runMvDrafts } from './mv-drafts.ts';
import { runMvSinger } from './mv-singer.ts';
import { runMvPipeline, runMvSubtitleStyle } from './mv-pipeline.ts';
import { runMvClose } from './mv-close.ts';
import { runMvStoryboardEdits } from './mv-edits.ts';

export const MV_SUBCOMMANDS = ['doctor', 'source-lock', 'window', 'plan', 'prepare', 'confirm', 'resume', 'status', 'reconcile', 'fetch', 'syncnet', 'review', 'rework', 'subtitles', 'assemble', 'qc', 'propose', 'confirmation', 'approve', 'attach', 'sample', 'final', 'apply-reject', 'clips', 'drafts', 'singer', 'pipeline', 'subtitle-style', 'close', 'storyboard-edits', 'auto'] as const;
export type MvSub = typeof MV_SUBCOMMANDS[number];
type Handler = (flags: Flags, deps: MvDeps) => Promise<MvResult>;
export const MV_HANDLERS: Record<string, Handler> = {
  doctor: runMvDoctor, 'source-lock': runMvSourceLock, window: runMvWindow, plan: runMvPlan, prepare: runMvPrepare, confirm: runMvConfirm, resume: runMvResume, status: runMvStatus, reconcile: runMvReconcile, fetch: runMvFetch,
  syncnet: runMvSyncnet, review: runMvReview, rework: runMvRework, subtitles: runMvSubtitles, assemble: runMvAssemble, qc: runMvQc, propose: runMvPropose, confirmation: runMvConfirmation, approve: runMvApprove, attach: runMvAttach,
  sample: runMvSample, final: runMvFinal, 'apply-reject': runMvApplyReject, clips: runMvClips, drafts: runMvDrafts, singer: runMvSinger, pipeline: runMvPipeline, 'subtitle-style': runMvSubtitleStyle, close: runMvClose, 'storyboard-edits': runMvStoryboardEdits,
  // `auto` runs the other commands through runMvWith (a late-bound reference, so mv-auto.ts does not import this module).
  auto: (flags, deps) => runMvAuto(flags, deps, runMvWith),
};
export const MV_EXIT_CODES = MV_EXIT;

// ---- production dependencies ----------------------------------------------------------------------------------------------------------------------------------
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

const KEEP = 64 * 1024;
/** Subprocess without a shell, below normal priority (CPU-heavy children must never starve the Runtime). */
export async function runProcess(cmd: string, args: string[], options: { timeout_ms?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  // ffprobe (read-only) and ffmpeg with -y (overwrites its own output) that die with a Windows crash status and no message are run again, at most 4 more times, 0.25 s apart:
  // the installed build crashes on about 1 call in 20 and succeeds on the next try, which must not read as a bad film or a failed derive.
  const repeatable = cmd === 'ffprobe' || (cmd === 'ffmpeg' && args.includes('-y'));
  let result = await runProcessOnce(cmd, args, options);
  for (let again = 0; again < 4 && repeatable && result.code >= 0xC0000000 && !result.stderr.trim(); again++) { await new Promise(resolvePause => setTimeout(resolvePause, 250)); result = await runProcessOnce(cmd, args, options); }
  return result;
}
function runProcessOnce(cmd: string, args: string[], options: { timeout_ms?: number }): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    let stdout = '', stderr = '', settled = false;
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try { if (child.pid) setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* the child may already be gone */ }
    const finish = (code: number) => { if (!settled) { settled = true; clearTimeout(timer); resolvePromise({ code, stdout, stderr }); } };
    const timer = setTimeout(() => { stderr += '\n[timeout]'; child.kill(); finish(124); }, options.timeout_ms ?? 600_000);
    child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString('utf8')).slice(-8 * 1024 * 1024); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-KEEP); });
    child.on('error', error => { stderr += String(error.message); finish(127); });
    child.on('close', code => finish(code ?? 1));
  });
}
const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
const freeBytes = (path: string): number => { try { const s = statfsSync(path); return Number(s.bavail) * Number(s.bsize); } catch { try { const s = statfsSync(resolve(path, '..')); return Number(s.bavail) * Number(s.bsize); } catch { return 0; } } };

/** ffprobe answers and clean-decode verdicts of this process, one per file state (mv-core.ts memoizedByFile; a failure is never kept): the same raw clip or film is read by fetch, review, assemble and qc, and a long `mv auto` meets each of them many times. */
const fullDecodeOnce = memoizedByFile((path: string) => media.fullDecode(path) as Promise<void>);
const probeMediaOnce = memoizedByFile<Awaited<ReturnType<MvEngine['probeMedia']>>>((path, options) => media.probeMedia(path, options) as never);

export function createEngine(): MvEngine {
  return {
    analyzeSongForWindows: input => media.analyzeSongForWindows(input as never), enumerateWindows: (analysis, options) => media.enumerateWindows(analysis, options) as never, fullSongWindow: media.fullSongWindow,
    parseSrt: text => media.parseSrt(text) as never, measureVocalEnvelope: media.measureVocalEnvelope, vocalSegmentsInFrames: envelope => media.vocalSegmentsInFrames(envelope),
    prepareAudioBundle: (root, input, output) => media.prepareAudioBundle(root, input, output), decodeCanonicalAudio: (source, target) => media.decodeCanonicalAudio(source, target) as never, mediaFileSHA: media.mediaFileSHA,
    probeMedia: probeMediaOnce, fullDecode: fullDecodeOnce, verifyPcmEqual: (a, b) => media.verifyPcmEqual(a, b), pcmDigest: slice => media.pcmDigest(slice),
    resolveCrop: (width, height, aspect) => media.resolveCrop(width, height, aspect),
    checkPrompt: async input => (await runACPTool('check-prompt', input)).result as never,
    pinSyncNetTool: root => media.pinSyncNetTool(root), readSyncNetToolConfig: path => media.readSyncNetToolConfig(path), verifySyncNetTool: config => media.verifySyncNetTool(config) as never,
    scoreShotVersion: input => media.scoreShotVersion(input as never) as never, scoreAssemblySegments: input => media.scoreAssemblySegments(input as never) as never,
    shiftSubtitles: input => media.shiftSubtitles(input as never) as never, renderMVAssembly: (root, input, output) => media.renderMVAssembly(root, input, output), verifyCuts: input => media.verifyCuts(input as never) as never,
    measureLoudness: path => media.measureLoudness(path) as never, renderPromoVideo: (root, input, output) => media.renderPromoVideo(root, input, output) as never,
    scanContent: (path, size, pieces) => media.scanAssemblyContent(path, size, pieces) as never,
  };
}

/** Extras the caller supplies. `api`: the SDK client the CLI entry already built (index.ts: one Runtime transport for the whole command); without it createDeps builds the same client itself.
 * `fetch` replaces the network under that client (tests); the Runtime wait (restart / drain) is always put in front of it. */
export interface MvCliExtras { api?: MvApi; songs?: MvSongs; fetch?: typeof fetch }
export function createDeps(flags: Flags, extras: MvCliExtras = {}): MvDeps {
  const baseUrl = (typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined) ?? machineConfig().runtimeUrl;
  const dataDir = resolve(typeof flags['data-dir'] === 'string' ? flags['data-dir'] : machineConfig().dataDir);
  const resourceRoot = existsSync(join(dataDir, 'config')) ? dataDir : resolve(dataDir, '..');
  // Every Runtime call waits through a restarting or draining Runtime (ACP_RUNTIME_RETRY_MAX_MIN); the mv writes are not blindly resent after a reset.
  const transport = createRuntimeFetch({ runtimeUrl: baseUrl, ...(extras.fetch ? { fetch: extras.fetch } : {}) });
  return {
    api: extras.api ?? new HttpCreativePlatformApi({ baseUrl, fetch: transport }), songs: extras.songs ?? createSongApi(baseUrl, transport), engine: createEngine(), run: runProcess,
    now: () => new Date().toISOString(), sleep: ms => new Promise(done => setTimeout(done, ms)),
    emit: line => { process.stdout.write(JSON.stringify(line) + '\n'); }, pid: process.pid, pidAlive, token: () => randomUUID(), freeBytes,
    // `mv auto` holds the run's Runtime drive lease through these (heartbeat and release repeat safely, so they wait through a restarting Runtime like the rest).
    leases: new HttpCreativePlatformApi({ baseUrl, fetch: createRuntimeFetch({ runtimeUrl: baseUrl, idempotentWrites: true, ...(extras.fetch ? { fetch: extras.fetch } : {}) }) }).system,
    paths: { dataDir, configDir: join(resourceRoot, 'config'), releasesDir: process.env.ACP_RELEASES_DIR?.trim() || join(resourceRoot, 'releases'), repoRoot: REPO_ROOT, syncnetToolRoot: machineConfig().syncnetDir, fontsDir: join(process.env.WINDIR ?? 'C:/Windows', 'Fonts') },
  };
}

// ---- errors -> results ----------------------------------------------------------------------------------------------------------------------------------------

/** A result for every error that is a rule, a lock or the Runtime saying no; null for a genuine bug (index.ts prints the INTERNAL_ERROR envelope, exit 10). */
export function classifyMvError(sub: string, error: unknown, flags: Flags = {}): MvResult | null {
  const schema = `mv-${sub}-result-v1`;
  if (error instanceof MvRefusal) return refusalResult(schema, error);
  if (error instanceof MvLocked) return lockedResult(schema, error);
  if (error instanceof MvLeased) return leasedResult(schema, error, sameCommand(sub, flags));
  if (error instanceof ZodError) return refusalResult(schema, new MvRefusal('VALIDATION_FAILED', error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('；'), '按契约修正输入；acp help mv。'));
  // The Runtime stayed unreachable or draining for the whole wait budget: ADAPTER_UNAVAILABLE, exit 6. The command is idempotent; the same command continues.
  if (error instanceof RuntimeUnavailable) {
    const again = sameCommand(sub, flags);
    return { schema, ok: false, state: 'runtime_unreachable', code: error.code, message: error.message, fix: `${error.fix}恢复后重跑同一条命令：${again}`, exit_code: EXIT_RUNTIME_UNREACHABLE,
      next: { actor: 'agent', action: 'rerun_when_runtime_is_back', detail: `Runtime 恢复后重跑同一条命令；台账和幂等键保证不重复提交、不重复付费。`, command: again } };
  }
  // The Runtime refused the call while draining and the wait budget is 0 (or the caller did not wait): run the same command later.
  if (error instanceof PlatformError && error.code === 'RUNTIME_MAINTENANCE') {
    const again = sameCommand(sub, flags);
    return { schema, ok: false, state: 'retry_later', code: error.code, message: error.message, fix: `${error.fix}稍后重跑同一条命令：${again}`, exit_code: EXIT_RETRY_LATER,
      next: { actor: 'agent', action: 'retry_later', detail: 'Runtime 正在维护排空：稍后重跑同一条命令；acp service maintenance-status 看何时回到 normal。', command: again } };
  }
  if (isTransportError(error)) {
    const submitting = sub === 'resume';
    return { schema, ok: false, state: 'runtime_unreachable', code: 'MV_RUNTIME_UNREACHABLE', message: `Runtime 不可达或超时：${errorText(error)}`, fix: submitting ? 'Runtime 进程不在线时用 acp service runtime-start 拉起（已在线时它什么都不做）；提交用同一个幂等键，恢复后重跑 acp mv resume 只会重放原任务，不会重复付费。' : '检查 Runtime 是否在运行、--base-url；Runtime 进程不在线时用 acp service runtime-start 拉起（已在线时它什么都不做）；命令是幂等的，恢复后重跑。',
      exit_code: submitting ? MV_EXIT.unknown_outcome : MV_EXIT.refused, next: { actor: 'agent', action: submitting ? 'rerun_mv_resume' : 'check_runtime', detail: submitting ? 'Runtime 恢复后重跑 acp mv resume（幂等重放）；仍异常则 acp mv reconcile。' : 'Runtime 恢复后重跑同一条命令。' } };
  }
  if (error instanceof PlatformError) {
    const denied = paidDenialCode(error) ? paidDenialRefusal(error, { shot: '（见 message）' }) : null;
    if (denied) return refusalResult(schema, denied);
    return { schema, ok: false, state: 'refused', code: error.code, message: error.message, fix: error.fix, exit_code: MV_EXIT.refused, next: { actor: 'agent', action: 'fix_and_retry', detail: error.fix || error.message } };
  }
  return null;
}

/** Runs one subcommand with the given dependencies (the testable entry; `mv auto` calls it for each step). */
export async function runMvWith(sub: string, flags: Flags, deps: MvDeps): Promise<MvResult> {
  const handler = MV_HANDLERS[sub];
  if (!handler) throw new PlatformError('VALIDATION_FAILED', `未知 mv 子命令 ${sub}`, `acp help mv：${Object.keys(MV_HANDLERS).join('|')}`, 422);
  try { return await handler(flags, deps); }
  catch (error) { const result = classifyMvError(sub, error, flags); if (result) return result; throw error; }
}
export async function runMvCLI(sub: string | undefined, flags: Flags, extras: MvCliExtras = {}): Promise<MvResult> {
  if (!sub) throw new PlatformError('VALIDATION_FAILED', '缺少 mv 子命令', `acp help mv：${Object.keys(MV_HANDLERS).join('|')}`, 422);
  return runMvWith(sub, flags, createDeps(flags, extras));
}
/** Streaming modes (poll loops) print the final result as one compact line so stdout stays NDJSON; the CLI prints every result through the central emit, which renders the same way. */
export const printMvResult = (result: MvResult, write: (text: string) => void): void => write(renderResult(result));
