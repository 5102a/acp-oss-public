import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { MusicWorkspaceRunResult, PrepareSimpleMusicCandidateInput, RunMusicWorkspaceInput, SongBrief } from '@acp/contract/music';
import { PlatformError, type GraphJob, type PaidQuote } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk';
import { submitGraphJobWithPaidGate } from '../tasks/paid.ts';
import { EXIT_RETRY_LATER, EXIT_RUNTIME_UNREACHABLE, runtimeWaitKind } from '../runtime-retry.ts';
import { findReceipt, receiptDirs, writeOutcome } from '../run-receipts.ts';
import { EXHAUSTED_NOTE, observationExhausted, readFailureKeepsWaiting } from '../run-outcome.ts';
import { definitiveSiteRefusal, planSites, type Region } from '../image/site-order.ts';

type Api = Pick<HttpCreativePlatformApi, 'baseUrl' | 'music' | 'listProjectGraphJobs' | 'paidQuote' | 'createPaidAuthorization' | 'submitGraphJob' | 'getGraphJob' | 'tasks'>;
const Intent = z.object({
  task_id: z.string().uuid(), runtime_url: z.string().url(),
  request: z.object({ project_id: z.string().min(1), input: RunMusicWorkspaceInput }).strict(),
  request_sha256: z.string().regex(/^[a-f0-9]{64}$/), project_id: z.string(), song_id: z.string().nullable(),
  node_id: z.string().nullable(), job_id: z.string().nullable(), submission_started: z.boolean(),
  paid_gate: z.literal('would_deny').optional(),
  /** The confirm_token the user passed for this task: a resume after a restart does not ask again. */
  confirm: z.string().optional(),
  /** The quote's confirm_token while the task waits for the user (exit 27): the listing of unfinished runs names `--confirm <token>` from it. */
  pending_confirm: z.string().optional(),
  /** The site this run uses and why (docs/product-spec.md 4.4: international first, cn only as the fallback); also stored on the registered version as site_reason. */
  site: z.object({ region: z.enum(['cn', 'international']), binding_id: z.string().min(1), reason: z.string().min(1) }).strict().optional(),
  /** The other site, tried only after a definitive refusal of the first one (never after an unknown outcome). */
  fallbacks: z.array(z.object({ binding_id: z.string().min(1), region: z.enum(['cn', 'international']) }).strict()).optional(),
  /** Idempotency key of the prepare call once the run moved to another site (the first site used the task id). */
  prepare_key: z.string().min(1).max(160).optional(),
  /** The version registered for this run (set once the render is registered): `acp music-workspace auto` finds the render of a handed-over version through it. */
  version_id: z.string().min(1).optional(),
}).strict();
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const invalid = (message: string, fix = '运行 acp music-workspace run --help，按提示修正参数。'): never => { throw new PlatformError('VALIDATION_FAILED', message, fix, 422); };
const canonical = (value: unknown): string => JSON.stringify(value, (_key, inner) => inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : inner);

/** Song-production rules (docs/product-spec.md section 1): a render carries exactly the song's latest creative freeze. */
export const FROZEN_REFUSALS = ['CREATIVE_NOT_FROZEN', 'CREATIVE_MISMATCH'] as const;
/** The Runtime's round limits: a render is refused because the user (not the agent) has to act. */
export const ROUND_REFUSALS = ['SONG_ROUND_RENDER_CAP', 'SONG_ROUND_HANDED_OVER'] as const;
/** Refusals that do not depend on the site: switching to the other site would only repeat them. */
const SITE_INDEPENDENT = new Set<string>([...FROZEN_REFUSALS, ...ROUND_REFUSALS, 'HUMAN_ONLY', 'GRAPH_CONFLICT', 'IDEMPOTENCY_CONFLICT', 'TASK_NOT_FOUND']);
/** A refusal of the chosen site before any provider task existed (nothing created, nothing paid). */
export const definitiveMusicSiteRefusal = (error: unknown): boolean => definitiveSiteRefusal(error) && !(error instanceof PlatformError && SITE_INDEPENDENT.has(error.code));
/** The provider refused to start the render because the account cannot pay for it (a definitive refusal; the job failed without a provider task). */
const BALANCE_REFUSAL = /insufficient|balance|余额|额度不足|不足以|金币|RH\s*币|coins?\b/i;

/** What differs between the frozen brief + lyrics and the requested ones, named for the agent ("brief.style", "lyrics"). */
export function freezeDifferences(frozen: { brief: unknown; lyrics: string }, requested: { brief: unknown; lyrics: string }): string[] {
  const left = SongBrief.parse(frozen.brief) as Record<string, unknown>, right = SongBrief.parse(requested.brief) as Record<string, unknown>;
  const parts = [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(key => canonical(left[key] ?? null) !== canonical(right[key] ?? null)).map(key => `brief.${key}`);
  if (frozen.lyrics !== requested.lyrics) parts.push('lyrics');
  return parts;
}
export type MusicRunSite = NonNullable<MusicWorkspaceRunResult['site']>;

/** One recoverable CLI intent; all task status and generated assets remain owned by the Runtime.
 * `receiptDir` (tests) pins one folder; otherwise receiptDirs() decides: ACP_RUN_RECEIPTS_DIR, else <ACP_DATA_DIR>/run-receipts when ACP_DATA_DIR is set and writable, else ~/.acp/run-receipts. */
export async function runMusicWorkspace(api: Api, projectId: string, raw: unknown, flags: Record<string, string | boolean>,
  receiptDir?: string): Promise<MusicWorkspaceRunResult> {
  const dirs = receiptDir ? { write: resolve(receiptDir), read: [resolve(receiptDir)] } : receiptDirs('music');
  const minutes = flags['max-minutes'] === undefined ? 5 : Number(flags['max-minutes']);
  if (!Number.isSafeInteger(minutes) || minutes < 0) invalid('--max-minutes 须为非负整数；0只提交并立即返回任务。');
  let target: URL;
  try { target = new URL(api.baseUrl); } catch { return invalid('Runtime地址无效，用--base-url指定已启动Runtime的http/https地址。'); }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.search || target.hash) invalid('Runtime地址不能带凭据、查询或fragment');
  const runtimeUrl = api.baseUrl.replace(/\/+$/, '');
  let intent: z.infer<typeof Intent>, file: string;
  if (flags.resume !== undefined) {
    const taskId = z.string().uuid().parse(flags.resume);
    if (flags['input-file'] !== undefined) invalid('续跑使用原始请求，不接受新的--input-file；修改内容请发起新任务。');
    file = findReceipt(dirs.read, taskId) ?? resolve(dirs.write, taskId + '.json');
    try { intent = Intent.parse(JSON.parse(readFileSync(file, 'utf8'))); }
    catch { throw new PlatformError('TASK_NOT_FOUND', '原音乐任务回执缺失或无效', `核对 --resume ${taskId}；已知Job可用 acp graph job-get <job_id> --base-url ${JSON.stringify(runtimeUrl)} 查看。`, 404); }
    if (intent.task_id !== taskId || intent.runtime_url !== runtimeUrl || intent.request_sha256 !== sha({ runtime_url: runtimeUrl, request: intent.request })
      || intent.project_id !== intent.request.project_id || projectId !== intent.project_id)
      throw new PlatformError('GRAPH_CONFLICT', '续跑目标或原始请求已变化', `使用原Runtime ${intent.runtime_url} 和原task_id；不能修改回执后重提。`, 409);
  } else {
    if (!projectId?.trim()) invalid('普通音乐候选需要现有project_id；沿用项目内唯一歌曲，候选新增版本。');
    const input = RunMusicWorkspaceInput.parse(raw);
    input.seed ??= randomInt(0, 2 ** 32);
    // The render carries exactly the song's latest creative freeze: its digest is sent, and a brief or lyrics that differ are refused here, before any request exists.
    const listing = await api.music.production(projectId), songs = listing.songs.filter(view => view.project_id === projectId);
    const view = input.song_id ? songs.find(item => item.song_id === input.song_id) : songs.length === 1 ? songs[0] : undefined;
    const freeze = view?.freeze ?? null, wanted = typeof flags.freeze === 'string' ? flags.freeze : input.freeze_sha256;
    if (flags.freeze === true) invalid('--freeze 需要一个 freeze_sha256 值。', '值取自 acp music-workspace production <song_id> 里的 freeze.freeze_sha256。');
    if (freeze) {
      if (wanted !== undefined && wanted !== freeze.freeze_sha256) throw new PlatformError('CREATIVE_MISMATCH', `给定的冻结摘要 ${wanted.slice(0, 12)}… 不是这首歌最新的创作冻结（${freeze.freeze_sha256.slice(0, 12)}…）`,
        `用最新的冻结：acp music-workspace production ${freeze.song_id} 看 freeze.freeze_sha256；或省略 --freeze，由命令读取最新冻结。`, 409);
      const differences = freezeDifferences(freeze, { brief: input.brief, lyrics: input.lyrics });
      if (differences.length) throw new PlatformError('CREATIVE_MISMATCH', `要渲染的内容与这首歌最新的创作冻结（第 ${freeze.revision} 版）不一致：${differences.join('、')}`,
        `只渲染冻结的内容：acp music-workspace auto ${projectId} --song ${freeze.song_id}（自动取冻结的 brief 和歌词）；要改词或改风格先重新走 music-create 评审并 freeze。`, 409);
      input.song_id ??= freeze.song_id; input.freeze_sha256 = freeze.freeze_sha256;
    } else if (wanted !== undefined) input.freeze_sha256 = wanted;
    const catalog = await api.music.bindings();
    const explicit = input.binding_id ? catalog.bindings.find(binding => binding.binding_id === input.binding_id) : undefined;
    if (input.binding_id && !explicit) invalid('binding_id 不在当前音乐绑定中', `acp music-workspace bindings --base-url ${JSON.stringify(runtimeUrl)}`);
    if (explicit && input.region && input.region !== explicit.region) invalid('binding_id 与 region 不一致');
    // International sites first, cn only as the fallback; a pinned binding or region chooses the site and has no fallback.
    const toSite = (binding: (typeof catalog.bindings)[number]) => ({ binding_id: binding.binding_id, region: binding.region as Exclude<Region, 'local'>, ready: input.brief.kind === 'instrumental' ? binding.preparation_ready : binding.simple_candidate_ready === true, reason: binding.reason });
    const sites = catalog.bindings.map(toSite);
    let plan: ReturnType<typeof planSites<ReturnType<typeof toSite>>>;
    try { plan = planSites(sites, { explicit: explicit ? toSite(explicit) : undefined, region: input.region }, `acp music-workspace bindings --base-url ${JSON.stringify(runtimeUrl)}`, '普通音乐候选'); }
    catch (error) {
      if (!(error instanceof PlatformError) || error.code !== 'ADAPTER_UNAVAILABLE') throw error;
      throw new PlatformError('ADAPTER_UNAVAILABLE', `不能唯一确定普通音乐候选绑定：${error.message || catalog.unavailable_reason || ''}`,
        `运行 acp music-workspace bindings --base-url ${JSON.stringify(runtimeUrl)}；选择同模型同区域且simple_candidate_ready=true的绑定；不自动切换模型。`, 503);
    }
    const binding = plan.order[0]!;
    input.binding_id = binding.binding_id;
    const pinned = explicit !== undefined || input.region !== undefined;
    const site: MusicRunSite = { region: binding.region, binding_id: binding.binding_id, reason: !pinned && binding.region === 'cn' ? '国际站原生链路未启用，使用国内站' : plan.reason };
    const request = Intent.shape.request.parse({ project_id: projectId, input });
    const taskId = randomUUID(); file = resolve(dirs.write, taskId + '.json');
    intent = { task_id: taskId, runtime_url: runtimeUrl, request, request_sha256: sha({ runtime_url: runtimeUrl, request }),
      project_id: projectId, song_id: null, node_id: null, job_id: null, submission_started: false, site,
      ...(plan.order.length > 1 ? { fallbacks: plan.order.slice(1).map(item => ({ binding_id: item.binding_id, region: item.region })) } : {}) };
    mkdirSync(dirs.write, { recursive: true });
    writeFileSync(file, JSON.stringify(intent, null, 2), { flag: 'wx' });
  }
  const save = () => {
    const temporary = file + '.' + randomUUID() + '.tmp';
    writeFileSync(temporary, JSON.stringify(intent, null, 2), { flag: 'wx' }); renameSync(temporary, file);
  };
  const confirm = typeof flags.confirm === 'string' ? flags.confirm : intent.confirm;
  const resumeBase = `acp music-workspace run ${intent.project_id} --resume ${intent.task_id} --base-url ${JSON.stringify(runtimeUrl)}`;
  const resumeNow = () => resumeBase + (intent.confirm ? ` --confirm ${JSON.stringify(intent.confirm)}` : '');
  const bound = (command: string) => `${command} --base-url ${JSON.stringify(runtimeUrl)}`;
  const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, resumeNow(), 409); };
  let stage: MusicWorkspaceRunResult['stage'] = intent.job_id ? 'generate' : 'prepare';
  let job: GraphJob | undefined;
  let quote: PaidQuote | undefined;
  const result = (state: MusicWorkspaceRunResult['state'], exit: number, error: MusicWorkspaceRunResult['error'] = null,
    candidate: MusicWorkspaceRunResult['candidate'] = null, command: string | null = resumeNow(), detail = '沿用原任务继续，不重新生成。',
    actor: MusicWorkspaceRunResult['next']['actor'] = 'agent') => {
    // The last result goes to the outcome file beside the receipt; `acp workbench tasks` lists the runs that have not ended.
    try { writeOutcome(file, { state, exit_code: exit, at: new Date().toISOString() }); } catch { /* the result is still printed */ }
    return MusicWorkspaceRunResult.parse({ site: intent.site ?? null,
    task_id: intent.task_id, project_id: intent.project_id, song_id: intent.song_id, node_id: intent.node_id, job_id: intent.job_id,
    submission_key: intent.node_id ? `music-candidate:${intent.node_id}` : null, stage, state, candidate, error, creative_review: 'not_reviewed',
    output_url: candidate ? `${runtimeUrl}/materials/${encodeURIComponent((candidate.assets.find(a => a.role === 'audio') ?? candidate.assets.find(a => a.role === 'original_audio'))!.material_id)}/download` : null,
    ...(intent.paid_gate ? { paid_gate: intent.paid_gate } : {}),
    next: { command, detail, actor }, receipt_path: file, exit_code: exit,
    });
  };
  /** The first site was refused for certain (nothing created, nothing paid): move the run to the other site. The reason is stored on the receipt and on the registered version. */
  const switchSite = (cause: string): boolean => {
    const next = intent.fallbacks?.[0];
    if (!next || !intent.site) return false;
    const reason = `${intent.site.region === 'international' ? '国际站' : '国内站'}不可用（${cause.slice(0, 200)}），改用${next.region === 'cn' ? '国内站' : '国际站'}`;
    intent.request = { ...intent.request, input: { ...intent.request.input, binding_id: next.binding_id } };
    intent.request_sha256 = sha({ runtime_url: runtimeUrl, request: intent.request });
    intent.site = { region: next.region, binding_id: next.binding_id, reason };
    intent.fallbacks = intent.fallbacks!.slice(1); if (!intent.fallbacks.length) delete intent.fallbacks;
    intent.prepare_key = `${intent.task_id}:${next.binding_id}`.slice(0, 160);
    intent.node_id = null; intent.job_id = null; intent.submission_started = false; delete intent.pending_confirm;
    save(); progress(reason);
    return true;
  };
  const progress = (note?: string) => process.stderr.write(JSON.stringify({ task_id: intent.task_id, project_id: intent.project_id, node_id: intent.node_id, job_id: intent.job_id, stage, resume_command: resumeNow(), ...(note ? { note } : {}) }) + '\n');
  progress();
  try {
    const project = intent.project_id;
    let submitRefusal: unknown = null;
    // One pass per site. A definitive refusal of the chosen site (nothing created, nothing paid) moves the run to the other site; an unknown outcome never does.
    site: for (;;) {
      if (!intent.node_id) {
        stage = 'prepare'; progress();
        let prepared: Awaited<ReturnType<Api['music']['prepareSimple']>>;
        try {
          prepared = await api.music.prepareSimple(project, PrepareSimpleMusicCandidateInput.parse({ ...intent.request.input, ...(intent.site ? { site_reason: intent.site.reason } : {}), idempotency_key: intent.prepare_key ?? intent.task_id }));
        } catch (error) {
          if (runtimeWaitKind(error) || !definitiveMusicSiteRefusal(error) || !switchSite(`${(error as PlatformError).code}：${(error as PlatformError).message}`)) throw error;
          continue site;
        }
        if (prepared.song.project_id !== project || intent.song_id && prepared.song.song_id !== intent.song_id) conflict('Runtime候选归属与原任务不一致');
        intent.song_id = prepared.song.song_id; intent.node_id = prepared.node_id; save();
      }
      if (intent.request.input.brief.kind === 'instrumental') {
        for (const prefix of ['music_plan_', 'music_transfer_']) {
          const upstream = intent.node_id!.replace('music_simple_', prefix);
          const matches = (await api.listProjectGraphJobs(project)).filter(item => item.node_id === upstream);
          if (matches.length > 1) conflict('器乐上游存在多个任务，保留原记录核对');
          let part = matches[0];
          if (!part) {
            const submitted = await submitGraphJobWithPaidGate({ paidQuote: async (...args) => { quote = await api.paidQuote(...args); return quote; },
              createPaidAuthorization: api.createPaidAuthorization.bind(api), submitGraphJob: api.submitGraphJob.bind(api) }, project, upstream,
              { idempotency_key: `music-candidate:${upstream}` }, { dry_run: false, confirm });
            if (!('job_id' in submitted)) return conflict('器乐上游提交只返回预览');
            part = submitted;
          }
          const deadline = Date.now() + minutes * 60_000;
          for (;;) {
            part = await api.getGraphJob(part.job_id);
            if (part.project_id !== project || part.node_id !== upstream) conflict('器乐上游任务身份变化');
            if (part.status === 'succeeded') break;
            if (['failed', 'canceled', 'reconciling'].includes(part.status)) {
              const observed = await api.tasks.getWorkbenchTask('graph_job', part.job_id, project);
              if (observationExhausted(part) || observed.task.external_outcome_unknown || part.error?.code === 'PROVIDER_SUBMISSION_UNKNOWN')
                return result('unknown', 25, { code: part.error?.code ?? 'PROVIDER_OUTCOME_UNKNOWN', message: part.error?.message ?? '器乐上游结果未核实', fix: bound(`acp graph provider-tasks ${part.job_id}`) }, null,
                  bound(`acp graph provider-tasks ${part.job_id}`), '只读核对原写谱任务，不重新提交。');
              if (part.status !== 'reconciling') return result('failed', 2, { code: part.error?.code ?? 'GENERATION_FAILED', message: part.error?.message ?? '器乐上游已取消', fix: bound(`acp graph job-get ${part.job_id}`) }, null,
                bound(`acp graph job-get ${part.job_id}`), '保留原失败任务和曲谱，先修复具体原因。');
            }
            if (Date.now() >= deadline) return result('in_progress', 24, null, null, resumeNow(), `器乐${prefix === 'music_plan_' ? '写谱' : '声部转换'}仍在执行，沿用原任务续跑。`, 'system');
            await setTimeout(Math.min(2000, Math.max(0, deadline - Date.now())));
          }
        }
      }
      if (!intent.job_id) {
        const jobs = (await api.listProjectGraphJobs(project)).filter(item => item.node_id === intent.node_id);
        if (jobs.length > 1) throw new PlatformError('GRAPH_CONFLICT', '原候选存在多个Job，不能猜测续跑目标', bound(`acp graph job-list ${project}`), 409);
        if (jobs[0]) { job = jobs[0]; intent.job_id = job.job_id; save(); }
        else {
          // A submission that was started but left no readable Job is sent again with the same submission key: the Runtime answers a repeated key with the
          // original Job (graph_jobs is unique on project + idempotency_key), so this can never create a second Job or a second paid run.
          stage = 'submit'; progress(intent.submission_started ? '原提交结果未知且按node_id读不到Job：用同一提交键重新提交（Runtime按提交键去重）' : undefined);
          let submitted: Awaited<ReturnType<typeof submitGraphJobWithPaidGate>>;
          try {
            submitted = await submitGraphJobWithPaidGate({
              paidQuote: async (...args) => { quote = await api.paidQuote(...args); return quote; }, createPaidAuthorization: api.createPaidAuthorization.bind(api),
              submitGraphJob: async (...args) => {
                if (confirm !== undefined && intent.confirm !== confirm) { intent.confirm = confirm; delete intent.pending_confirm; }
                intent.submission_started = true; save();
                try { return await api.submitGraphJob(...args); }
                catch (error) {
                  // Refused outright (4xx), Runtime draining, or nobody answered: no Job was created. Only a lost answer after delivery stays "started".
                  if (error instanceof PlatformError && error.httpStatus < 500 && error.httpStatus !== 408 || runtimeWaitKind(error) || definitiveMusicSiteRefusal(error)) { intent.submission_started = false; save(); submitRefusal = error; }
                  throw error;
                } },
            }, project, intent.node_id, { idempotency_key: `music-candidate:${intent.node_id}` }, { dry_run: false, confirm });
          } catch (error) {
            // Only the Runtime's own refusal of the submit call counts (not the quote or a lost answer).
            if (error !== submitRefusal || runtimeWaitKind(error) || !definitiveMusicSiteRefusal(error) || !switchSite(`${(error as PlatformError).code}：${(error as PlatformError).message}`)) throw error;
            submitRefusal = null;
            continue site;
          }
          if (!('job_id' in submitted)) return conflict('提交接口意外返回预览，保留原任务核对');
          job = submitted;
          if ('paid_gate' in submitted && submitted.paid_gate === 'would_deny') intent.paid_gate = 'would_deny';
          if (job.project_id !== project || job.node_id !== intent.node_id) conflict('Runtime任务与原音乐候选不一致');
          intent.job_id = job.job_id; save();
        }
      }
      stage = 'generate'; progress();
      const deadline = Date.now() + minutes * 60_000;
      for (;;) {
        job = await api.getGraphJob(intent.job_id!);
        if (job.project_id !== project || job.node_id !== intent.node_id) conflict('原Job身份变化');
        if (job.status === 'succeeded') break site;
        if (['failed', 'canceled', 'reconciling'].includes(job.status)) {
          // A cloud job whose automatic observation budget ran out (PROVIDER_OBSERVATION_EXHAUSTED) is unknown by its code alone: no task row has to be read to know that.
          const exhausted = observationExhausted(job);
          const observed = exhausted ? null : await api.tasks.getWorkbenchTask('graph_job', job.job_id, project);
          // `reconciling` with its external task id saved is the Runtime collecting the cloud task after a restart: still in progress, the loop keeps waiting like for a running job.
          // Only a submission that never got a task id (PROVIDER_SUBMISSION_UNKNOWN) or an unknown outcome the task row reports stays unknown.
          const reconciling = job.status === 'reconciling';
          if (exhausted || observed!.task.external_outcome_unknown || reconciling && job.error?.code === 'PROVIDER_SUBMISSION_UNKNOWN') return result('unknown', 25,
            { code: job.error?.code ?? 'PROVIDER_OUTCOME_UNKNOWN', message: job.error?.message ?? '原提供方结果未闭合', fix: bound(`acp graph provider-tasks ${job.job_id}`) }, null,
            bound(`acp graph provider-tasks ${job.job_id}`), exhausted ? EXHAUSTED_NOTE : '读取原提供方身份并对账；不重新提交。');
          if (!reconciling) {
            // A known, definite failure of the site itself (the adapter was unavailable, or the account could not pay and the provider took no task) moves to the other site once.
            const code = job.error?.code ?? 'GENERATION_FAILED', text = job.error?.message ?? '';
            if (job.status === 'failed' && intent.fallbacks?.length && (code === 'ADAPTER_UNAVAILABLE' || BALANCE_REFUSAL.test(text)) && switchSite(`${code}：${text}`)) { job = undefined; continue site; }
            return result('failed', 2, { code, message: job.error?.message ?? '任务已取消', fix: bound(`acp graph provider-tasks ${job.job_id}`) }, null,
              bound(`acp graph provider-tasks ${job.job_id}`), '原失败任务保持；按实际错误修复后，新生成使用新任务。');
          }
        }
        if (Date.now() >= deadline) return result('in_progress', 24, null, null, resumeNow(), '任务仍在Runtime里执行；用此命令继续等待并取结果，不重新生成。', 'system');
        await setTimeout(Math.min(2000, Math.max(0, deadline - Date.now())));
      }
    }
    stage = 'register'; progress();
    const candidate = await api.music.completeSimple(project, intent.node_id!, { job_id: intent.job_id! });
    if (candidate.song_id !== intent.song_id || candidate.project_id !== project || JSON.stringify(candidate.brief) !== JSON.stringify(intent.request.input.brief)
      || !candidate.assets.some(asset => ['audio', 'original_audio'].includes(asset.role) && Object.values(job!.outputs).includes(asset.material_id)))
      conflict('来源登记版本与原歌曲、请求或Job产物不一致');
    intent.version_id = candidate.version_id; save();
    stage = 'result';
    return result('succeeded', 0, null, candidate, null, `歌曲候选已登记（${intent.site ? intent.site.reason : '站点未记录'}）；创作未审核，待真人试听；未自动选版、定稿或发行。`, 'user');
  } catch (error) {
    const waiting = runtimeWaitKind(error);
    const failure = { code: error instanceof PlatformError ? error.code : waiting ? 'ADAPTER_UNAVAILABLE' : 'OBSERVATION_UNAVAILABLE', message: error instanceof Error ? error.message : String(error),
      fix: error instanceof PlatformError ? `${error.fix}（Runtime ${runtimeUrl}；续跑：${resumeNow()}）` : waiting ? `acp service maintenance-status --base-url ${JSON.stringify(runtimeUrl)} 看 Runtime 是否在维护或重启；恢复后续跑：${resumeNow()}` : resumeNow() };
    // Song-production refusals (docs/product-spec.md section 1): not frozen / frozen content differs -> exit 2 with the fix; the round is full or handed over -> 21, the user decides on the page; HUMAN_ONLY -> 22.
    if (error instanceof PlatformError && (FROZEN_REFUSALS as readonly string[]).includes(error.code))
      return result('failed', 2, { ...failure, fix: error.code === 'CREATIVE_NOT_FROZEN'
        ? `先完成写词评审并 acp music-create freeze（会登记歌曲和创作冻结），再 acp music-workspace auto ${intent.project_id} --song <song_id>。${error.fix}`
        : `${error.fix}（用 acp music-workspace auto ${intent.project_id} --song <song_id> 渲染冻结的内容）` }, null, null, '没有创建任何渲染；按 fix 处理后重新开始。');
    if (error instanceof PlatformError && (ROUND_REFUSALS as readonly string[]).includes(error.code))
      return result('failed', 21, { ...failure, fix: '等用户在歌曲页面决定（确认定稿或不认可）；Agent 不要再渲染。' }, null, null, '等用户在歌曲页面决定；只有用户不认可才会开始新一轮。', 'user');
    if (error instanceof PlatformError && error.code === 'HUMAN_ONLY')
      return result('failed', 22, { ...failure, fix: '这是用户在页面上做的决定，Agent 不能代做；请用户在歌曲页面操作。' }, null, null, '这是用户的决定，只能在页面上做。', 'user');
    const paid: Record<string, number> = { PAID_AUTHORIZATION_REQUIRED: 27, PAID_CAP_EXCEEDED: 28, PAID_SAFETY_STOP: 29 };
    if (paid[failure.code]) {
      const command = failure.code === 'PAID_AUTHORIZATION_REQUIRED' && quote ? `${resumeBase} --confirm ${JSON.stringify(quote.confirm_token)}` : bound(`acp paid caps --project ${intent.project_id}`);
      // The receipt keeps the quote's token, so a later listing (`acp workbench tasks`) names the same `--confirm <token>` command as this result does.
      if (failure.code === 'PAID_AUTHORIZATION_REQUIRED' && quote && intent.pending_confirm !== quote.confirm_token) { intent.pending_confirm = quote.confirm_token; try { save(); } catch { /* the result is still printed */ } }
      return result(failure.code === 'PAID_AUTHORIZATION_REQUIRED' ? 'awaiting_confirmation' : 'blocked_by_paid_gate', paid[failure.code]!, { ...failure, fix: command }, null, command, '保留原任务；先核对报价/额度，确认后续跑。', 'user');
    }
    // The Runtime is draining (503 RUNTIME_MAINTENANCE, exit 26) or still unreachable after the wait budget (ADAPTER_UNAVAILABLE, exit 6): nothing was lost.
    if (waiting) return result('retry_later', waiting === 'maintenance' ? EXIT_RETRY_LATER : EXIT_RUNTIME_UNREACHABLE, failure, null, resumeNow(), 'Runtime 暂时不可用（重启或维护）：恢复后用此命令沿用原任务继续，不重新生成。', 'agent');
    if (failure.code === 'GRAPH_CONFLICT' && stage !== 'register' && !(intent.submission_started && !intent.job_id)) return result('failed', 2, failure);
    // A read that fails (4xx other than 409, 5xx, timeout) while the job was last seen queued, running or reconciling with its task id says nothing about the job: keep waiting.
    if (readFailureKeepsWaiting(error, job)) return result('in_progress', 24, failure);
    if (intent.submission_started && !intent.job_id || job && (['succeeded', 'failed', 'canceled'].includes(job.status) || job.status === 'reconciling' && job.error?.code === 'PROVIDER_SUBMISSION_UNKNOWN')) return result('unknown', 25, failure);
    if (intent.job_id && !(error instanceof PlatformError && error.httpStatus < 500)) return result('in_progress', 24, failure);
    if (!(error instanceof PlatformError && error.httpStatus < 500)) return result('unknown', 25, failure);
    return result('failed', 2, failure);
  }
}
