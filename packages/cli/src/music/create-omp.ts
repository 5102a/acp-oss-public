/** `acp music-create omp`: ONE OMP session (the lead writer, no tools) for one prompt label.
 * The Runtime owns the process, stdout/stderr files and original run receipt; progress follows the event file's real growth, and its
 * whole tree is killed on timeout/stall (taskkill /T /F on Windows). run.json is written whatever happens; a reply is accepted only when OMP proves
 * the expected model, a closed turn without tool calls, usage, and exactly the prompt it was given. */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { MusicCreateOmpRunRecord } from '@acp/contract/music';
import { PlatformError } from '@acp/contract';
import { closeOrphanedCreativeOmp, creativeOmpTerminalEvidence, ompArgv, resolveOmpCli, executeCreativeOmp, type OmpDeps } from '@acp/runtime/music-tools';
import { runRuntimeCreativeOmp } from './model-runtime.ts';
import {
  type LabelInfo, type Target, designOf, ensureDirs, eventsClosed, labelInfo, labelsOf, listLabels, ompPaths, parseLabel, pidAlive, resolveTarget,
} from './create-core.ts';
import { nextLabels } from './create-prompt.ts';
import { policyOf } from './create-policy.ts';
import {
  type Flags, type MusicCreateDeps, flagBool, flagInt, flagString, loadDefaults, localIsoSeconds, nowOf, pyStrip, readJson, refuse, rel, repoOf, requireFlag, sha256, sha256File, tryReadJson,
  writeFileAtomic, writeJsonAtomic,
} from './create-util.ts';

export { OMP_SYSTEM, ompOverlay, ompArgv, killTree, resolveOmpCli } from '@acp/runtime/music-tools';
export type { OmpDeps } from '@acp/runtime/music-tools';
export interface OmpCreateDeps extends MusicCreateDeps { omp?: OmpDeps }

import { validateOmpEvents, type OmpCheck } from '@acp/contract/music';
export { validateOmpEvents, wrappedPrompt, type OmpCheck } from '@acp/contract/music';

const result = (ok: boolean, state: 'responded' | 'recovered' | 'failed' | 'in_progress' | 'unknown' | 'dry_run', label: string, extra: Record<string, unknown> = {}) =>
  ({ schema: 'music-create-omp-result-v1' as const, ok, state, label, ...extra });

function failureResult(target: Target, label: string, reason: string, extra: Record<string, unknown> = {}) {
  const parsed = parseLabel(label)!, next = nextLabels(listLabels(target), parsed.kind, target);
  return result(false, 'failed', label, { reason, next_label: next.retry, ...(next.retry ? {} : { next_round_label: next.new_round }), ...extra });
}

/** Writes a reply (response.json + model-proof.json) from a stream that passed validateOmpEvents. */
function acceptReply(target: Target, label: string, check: Extract<OmpCheck, { ok: true }>, promptSha: string): string {
  const p = ompPaths(target, label);
  writeJsonAtomic(p.response, check.parsed);
  writeJsonAtomic(p.proof, {
    executor: 'local_OMP', provider: check.provider, observed_model: check.model, session_id: check.session, stop_reason: check.stopReason, usage: check.usage,
    response_sha256: sha256File(p.response), source_events_sha256: sha256File(p.events), tools_enabled: false, prompt_sha256: promptSha,
  });
  return p.response;
}

/** For a retry label `<round>-k`: copy the round's prompt (and meta, with retry_of) so the same words are asked again. */
function prepareRetry(target: Target, parsed: ReturnType<typeof parseLabel> & {}, deps: OmpCreateDeps | undefined, write: boolean): string | null {
  const p = ompPaths(target, parsed.label);
  if (existsSync(p.prompt)) return null;
  if (parsed.attempt === 1) return refuse(`${rel(p.prompt, target.repo)} 不存在`, `先运行 acp music-create prompt --kind ${parsed.kind}`);
  const baseLabel = parsed.round > 1 ? `${parsed.kind}-r${parsed.round}` : parsed.kind, base = ompPaths(target, baseLabel);
  if (!existsSync(base.prompt)) return refuse(`本轮的 prompt ${rel(base.prompt, target.repo)} 不存在`, `先运行 acp music-create prompt --kind ${parsed.kind}`);
  const previousLabel = parsed.attempt === 2 ? baseLabel : `${baseLabel}-${parsed.attempt - 1}`, previous = labelsOf(listLabels(target), parsed.kind).find(l => l.label === previousLabel);
  if (!previous || previous.state !== 'failed') return refuse(`重试 ${parsed.label} 的前提是 ${previousLabel} 技术失败（现在是 ${previous?.state ?? '不存在'}）`, '只有失败的 OMP 尝试才能重试；已有回复的 label 不再调用');
  if (write) {
    copyFileSync(base.prompt, p.prompt);
    const meta = tryReadJson(base.meta);
    if (meta) writeJsonAtomic(p.meta, { ...meta, label: parsed.label, attempt: parsed.attempt, retry_of: previousLabel, created_at: localIsoSeconds(nowOf(deps)) });
  }
  return previousLabel;
}

export async function runOmp(flags: Flags, deps?: OmpCreateDeps): Promise<ReturnType<typeof result>> {
  const target = resolveTarget(flags, deps), repo = repoOf(deps), design = designOf(target), defaults = loadDefaults(repo), od = deps?.omp ?? {};
  const label = requireFlag(flags, 'label'), parsed = parseLabel(label);
  if (!parsed) return refuse(`label「${label}」不符合 <draft|final|revise>[-rN][-k]`, '用 acp music-create review-status 看下一步该用哪个 label');
  if (target.revision !== null ? parsed.kind !== 'revise' : parsed.kind === 'revise') return refuse(`${label} 与 ${target.revision !== null ? '返修目录' : '首版目录'}不匹配`, '返修用 --revision K 和 revise 标签');
  if (parsed.attempt > defaults.omp.max_attempts_per_round) return refuse(`本轮 OMP 尝试已用满 ${defaults.omp.max_attempts_per_round} 次（${label}）`, '技术失败反复出现：检查 OMP 与已配置的评审网关，不要换模型');
  const recover = flagBool(flags, 'recover'), dry = flagBool(flags, 'dry-run');
  if (recover && dry) return refuse('--recover 与 --dry-run 不能同用', '--recover 只解析已有事件，--dry-run 只显示命令行');
  const timeoutMs = od.timeoutMs ?? (flagInt(flags, 'timeout-s') ?? defaults.omp.timeout_s) * 1000, stallMs = od.stallMs ?? (flagInt(flags, 'stall-s') ?? defaults.omp.stall_s) * 1000;
  const policy = policyOf(design, repo), selector = policy.selector, p = ompPaths(target, label);
  if (policy.hostAgent && !recover) return refuse('当前创作策略禁用OMP主创与改稿', '由当前Agent直接创作，使用music-create author登记；旧回执仅可用--recover对账');

  const info: LabelInfo = labelInfo(target, parsed);
  if (info.state === 'in_progress') return result(false, 'in_progress', label, { reason: 'OMP 正在运行（锁文件对应的进程还活着）' });
  if (info.state === 'unknown' && !recover) return result(false, 'unknown', label, { reason: info.reason ?? 'unknown', next: `acp music-create omp --label ${label} --recover` });

  if (recover) {
    const releaseOrphan = () => { if (info.has.lock) rmSync(p.lock, { force: true }); };
    if (info.state === 'unknown' && (!eventsClosed(p.events) || !existsSync(p.prompt))) {
      // The host ended mid-run (Runtime restart, crash, power loss) and neither it nor the OMP child is alive: the request can never finish, so it is
      // closed as an interrupted technical attempt and the next attempt label may follow. Anything else stays unknown.
      const closed = info.reason === 'lock_orphaned' && existsSync(p.prompt)
        ? closeOrphanedCreativeOmp(p, { selector, promptSha: sha256(readFileSync(p.prompt, 'utf8')), now: () => localIsoSeconds(nowOf(deps)) }) : null;
      if (closed) return failureResult(target, label, 'interrupted', { message: `${label} 的 OMP 运行中所在进程已结束（Runtime 重启、崩溃或断电），没有回复；已记为一次技术失败，不占评审轮次`, host_ended: true });
      return result(false, 'unknown', label, { reason: info.reason, next: '原请求没有终态证据；保留原事件和锁，只对账原请求，不能改为失败或换label重试' });
    }
    if (info.state === 'responded') return result(true, 'recovered', label, { response: rel(p.response, repo), note: '已有回复，没有改动' });
    if (!existsSync(p.events) || !existsSync(p.prompt)) return refuse(`${label} 没有可恢复的事件流或 prompt`, '--recover 只解析已有的 events，不会再调用 OMP');
    const prompt = readFileSync(p.prompt, 'utf8'), check = validateOmpEvents(readFileSync(p.events, 'utf8'), { selector, prompt });
    const previousRun = tryReadJson(p.run);
    const run = MusicCreateOmpRunRecord.parse({
      ...(previousRun ?? { executor: 'local_OMP', model_selector: selector, exit_code: null, elapsed_seconds: 0, prompt_sha256: sha256(prompt), tools_enabled: false, media_generation: false }),
      schema: 'music-create-omp-run-v1', label, outcome: previousRun?.outcome ?? (eventsClosed(p.events) ? 'ok' : 'interrupted'), recovered: true, finished_at: localIsoSeconds(nowOf(deps)),
      validation: check.ok ? { ok: true } : { ok: false, code: check.code, message: check.message },
    });
    if (!check.ok) { if (check.text !== undefined) writeFileAtomic(p.raw, check.text); writeJsonAtomic(p.run, run); releaseOrphan(); return failureResult(target, label, check.code, { message: check.message }); }
    if (run.outcome !== 'ok') run.outcome = 'ok';
    writeJsonAtomic(p.run, run);
    releaseOrphan();
    acceptReply(target, label, check, sha256(prompt));
    return result(true, 'recovered', label, { response: rel(p.response, repo), session_id: check.session });
  }

  if (info.state === 'responded') return refuse(`${rel(p.response, repo)} 已存在；同一 label 不重复调用`, `要再来一次：${JSON.stringify(nextLabels(listLabels(target), parsed.kind, target))}`);
  if (info.state === 'failed') {
    return failureResult(target, label, info.reason ?? 'failed', { message: `${label} 已经失败过，不能原地重跑`, ...(info.recoverable ? { recoverable: true, hint: `事件流是完整的：acp music-create omp --label ${label} --recover` } : {}) });
  }

  const pending = listLabels(target).labels.find(other => other.label !== label && ['unknown', 'in_progress'].includes(other.state));
  if (pending) return result(false, 'unknown', label, { reason: `原label ${pending.label} 尚未对账，不能换label重试`, next: `acp music-create omp --label ${pending.label} --recover` });

  const retryOf = prepareRetry(target, parsed, deps, !dry);
  const cli = od.command?.file ?? ((!dry && !deps?.omp) ? 'Runtime OMP' : (() => { try { return resolveOmpCli(od.env); } catch (e) { if (dry) return 'omp'; throw e; } })());
  const argvTail = ompArgv('', selector, p.overlay, p.sessions, p.prompt, timeoutMs).slice(1);
  const argv = [cli, ...(od.command?.prefixArgs ?? []), ...argvTail];
  if (dry) return result(true, 'dry_run', label, { argv, cwd: rel(target.omp, repo), selector, timeout_s: timeoutMs / 1000, stall_s: stallMs / 1000, ...(retryOf ? { retry_of: retryOf, would_copy_prompt_from: retryOf } : {}) });
  const prompt = readFileSync(p.prompt, 'utf8'), promptSha = sha256(prompt);

  ensureDirs(target);
  const execution = deps?.omp
    ? await executeCreativeOmp({ directory: target.omp, p, cli, selector, label, promptSha, timeoutMs, stallMs, pollMs: defaults.omp.poll_s * 1000, retryOf, now: () => localIsoSeconds(nowOf(deps)), od })
    : await runRuntimeCreativeOmp(target, label, promptSha, policy.path, flags, timeoutMs, stallMs);
  if (!execution) return result(false, 'in_progress', label, { reason: '目标 Runtime 正在处理原 label' });
  if (execution === 'unknown') return result(false, 'unknown', label, { next: `acp music-create omp --label ${label} --recover` });
  const { outcome, exit_code: exitCode, validation } = execution;
  const spawnError = validation?.code === 'spawn_error' ? validation.message : null;

  const run = readJson(p.run);
  if (!creativeOmpTerminalEvidence(run, p.events)) return result(false, 'unknown', label, { next: `acp music-create omp --label ${label} --recover` });
  if (outcome !== 'ok') {
    const hint = eventsClosed(p.events) ? { recoverable: true, hint: `事件流是完整的：acp music-create omp --label ${label} --recover` } : {};
    return failureResult(target, label, spawnError ? 'spawn_error' : outcome ?? 'interrupted', { message: spawnError ?? `OMP ${outcome === 'timeout' ? '超时' : outcome === 'stall' ? '长时间无输出' : outcome === 'interrupted' ? '被中断' : `退出码 ${exitCode}`}，已终止；看 ${rel(p.stderr, repo)}`, ...hint });
  }
  const check = validateOmpEvents(readFileSync(p.events, 'utf8'), { selector, prompt });
  writeJsonAtomic(p.run, MusicCreateOmpRunRecord.parse({ ...run, validation: check.ok ? { ok: true } : { ok: false, code: check.code, message: check.message } }));
  if (!check.ok) {
    if (check.text !== undefined) writeFileAtomic(p.raw, check.text);
    return failureResult(target, label, check.code, { message: check.message, ...(check.text !== undefined ? { raw: rel(p.raw, repo) } : {}) });
  }
  acceptReply(target, label, check, promptSha);
  return result(true, 'responded', label, { response: rel(p.response, repo), model: `${check.provider}/${check.model}`, session_id: check.session, elapsed_seconds: run.elapsed_seconds, ...(retryOf ? { retry_of: retryOf } : {}) });
}
void pidAlive; void mkdirSync;
