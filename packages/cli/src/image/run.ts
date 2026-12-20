import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { IMAGE_ASPECT_MESSAGE, IMAGE_ASPECT_VALUES, ImageWorkspaceRunResult, PrepareImageCandidateInput, RunImageWorkspaceInput } from '@acp/contract/image';
import { PlatformError, type GraphJob, type PaidQuote } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk';
import { submitGraphJobWithPaidGate } from '../tasks/paid.ts';
import { EXIT_RETRY_LATER, EXIT_RUNTIME_UNREACHABLE, runtimeWaitKind } from '../runtime-retry.ts';
import { findReceipt, receiptDirs, writeOutcome } from '../run-receipts.ts';
import { EXHAUSTED_NOTE, observationExhausted, readFailureKeepsWaiting } from '../run-outcome.ts';
import { definitiveSiteRefusal, fallbackReason, planSites, type Region } from './site-order.ts';

type Api = Pick<HttpCreativePlatformApi, 'baseUrl' | 'image' | 'paidQuote' | 'createPaidAuthorization' | 'submitGraphJob' | 'getGraphJob' | 'tasks'>;
const Intent = z.object({
  task_id: z.string().uuid(), runtime_url: z.string().url(),
  request: z.object({ project_id: z.string().optional(), input: RunImageWorkspaceInput }).strict(),
  request_sha256: z.string().regex(/^[a-f0-9]{64}$/), project_id: z.string().nullable(),
  node_id: z.string().nullable(), job_id: z.string().nullable(), submission_started: z.boolean(),
  paid_gate: z.literal('would_deny').optional(),
  /** The confirm_token the user passed for this task: a resume after a restart does not ask again. */
  confirm: z.string().optional(),
  /** The quote's confirm_token while the task waits for the user (exit 27): the listing of unfinished runs names `--confirm <token>` from it. */
  pending_confirm: z.string().optional(),
  /** The site this task runs on and why (international first, cn fallback); the Runtime records the same reason on the candidate. */
  site: z.object({ region: z.enum(['cn', 'international', 'local']), binding_id: z.string(), reason: z.string() }).strict().optional(),
  /** Ready bindings of the other site, tried only if the Runtime definitively refuses the chosen one while preparing (nothing is created or paid by preparing). */
  fallbacks: z.array(z.object({ binding_id: z.string(), region: z.enum(['cn', 'international', 'local']) }).strict()).optional(),
  /** The idempotency key of the current prepare attempt: the task id first, a key that also names the binding after a fallback. */
  prepare_key: z.string().optional(),
}).strict();
/** A receipt written before the frame became required (no `aspect` in its request): it still resumes, so an image already ordered is collected, never ordered again. */
const LegacyIntent = Intent.extend({ request: z.object({ project_id: z.string().optional(), input: RunImageWorkspaceInput.partial({ aspect: true }) }).strict() });
const parseIntent = (raw: unknown): z.infer<typeof Intent> => { const current = Intent.safeParse(raw); return current.success ? current.data : LegacyIntent.parse(raw) as z.infer<typeof Intent>; };
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const invalid = (message: string, fix = '运行 acp image-workspace run --help，按提示修正参数。'): never => { throw new PlatformError('VALIDATION_FAILED', message, fix, 422); };

/** One recoverable CLI intent; all task status and generated assets remain owned by the Runtime.
 * `receiptDir` (tests) pins one folder; otherwise receiptDirs() decides: ACP_RUN_RECEIPTS_DIR, else <ACP_DATA_DIR>/run-receipts when ACP_DATA_DIR is set and writable, else ~/.acp/run-receipts. */
export async function runImageWorkspace(api: Api, projectId: string | undefined, raw: unknown, flags: Record<string, string | boolean>,
  receiptDir?: string): Promise<ImageWorkspaceRunResult> {
  const dirs = receiptDir ? { write: resolve(receiptDir), read: [resolve(receiptDir)] } : receiptDirs('image');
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
    try { intent = parseIntent(JSON.parse(readFileSync(file, 'utf8'))); }
    catch { throw new PlatformError('TASK_NOT_FOUND', '原图片任务回执缺失或无效', `核对 --resume ${taskId}；已知Job可用 acp graph job-get <job_id> --base-url ${JSON.stringify(runtimeUrl)} 查看。`, 404); }
    if (intent.task_id !== taskId || intent.runtime_url !== runtimeUrl || intent.request_sha256 !== sha({ runtime_url: runtimeUrl, request: intent.request })
      || projectId && projectId !== intent.project_id && projectId !== intent.request.project_id)
      throw new PlatformError('GRAPH_CONFLICT', '续跑目标或原始请求已变化', `使用原Runtime ${intent.runtime_url} 和原task_id；不能修改回执后重提。`, 409);
  } else {
    // docs/product-spec.md 4.1: no frame, no image. The agent must ask the user for 9:16, 16:9 or 1:1 first; nothing is created or sent before that.
    if (!(IMAGE_ASPECT_VALUES as readonly unknown[]).includes((raw as { aspect?: unknown } | null | undefined)?.aspect)) {
      const refusal = ImageWorkspaceRunResult.parse({ task_id: randomUUID(), project_id: projectId ?? null, job_id: null, stage: projectId ? 'prepare' : 'create', state: 'failed', candidate: null, output_url: null, site: null,
        error: { code: 'VALIDATION_FAILED', message: IMAGE_ASPECT_MESSAGE, fix: '先问用户要 9:16、16:9 还是 1:1，把用户的回答写进输入的 aspect 再运行；不要替用户选。' },
        next: { command: null, detail: '没有创建作品、没有生成：先问用户画幅，再带 aspect 重新运行。', actor: 'agent' }, receipt_path: '', exit_code: 2 });
      return refusal;
    }
    const input = RunImageWorkspaceInput.parse(raw);
    if (projectId && input.name) invalid('已有项目不接受name；新作品时省略project_id。');
    if (input.mask_material_id && !input.source_material_id) invalid('局部编辑的 mask_material_id 必须同时提供 source_material_id');
    const catalog = await api.image.bindings();
    const explicit = input.binding_id ? catalog.bindings.find(binding => binding.binding_id === input.binding_id) : undefined;
    const mode = explicit?.mode ?? (input.mask_material_id ? 'local_edit' : input.source_material_id ? 'edit' : 'generate');
    if (input.binding_id && !explicit) invalid('binding_id 不在当前图片绑定中', `acp image-workspace bindings --base-url ${JSON.stringify(runtimeUrl)}`);
    if (explicit && ((explicit.mode !== 'generate') !== Boolean(input.source_material_id) || input.region && input.region !== explicit.region)) invalid('binding_id 与 source_material_id 的生成/编辑/放大模式或 region 不一致');
    if ((mode === 'local_edit') !== Boolean(input.mask_material_id)) invalid('局部编辑必须带 mask_material_id，其它模式不能带蒙版');
    // The Runtime orders qualified cloud bindings by current paid points; a pinned binding or region has no fallback.
    const capable = catalog.bindings.filter(binding => binding.mode === mode && binding.aspects.includes(input.aspect));
    // A pinned binding that cannot make the chosen frame is refused here, before a work is created (the Runtime would refuse it only after).
    if (explicit && !explicit.aspects.includes(input.aspect)) invalid(`执行方案 ${explicit.binding_id} 不能出 ${input.aspect} 的图（${explicit.aspect_note}）`,
      `换用支持 ${input.aspect} 的执行方案：acp image-workspace bindings --base-url ${JSON.stringify(runtimeUrl)} 的 aspects 列出每个方案能出的画幅；或让用户改选画幅。没有创建作品、没有生成。`);
    if (!explicit && !capable.length) throw new PlatformError('ADAPTER_UNAVAILABLE', `没有${{ generate: '生成', edit: '编辑', local_edit: '局部编辑', upscale: '超清放大' }[mode]}绑定能出 ${input.aspect} 的图`,
      `运行 acp image-workspace bindings --base-url ${JSON.stringify(runtimeUrl)}，看每个绑定的 aspects；让用户改选画幅，或为绑定配置 size_ports。`, 503);
    const plan = planSites(capable, { explicit, region: input.region }, `acp image-workspace bindings --base-url ${JSON.stringify(runtimeUrl)}`, '图片', true);
    const binding = plan.order[0]!;
    input.binding_id = binding.binding_id;
    const request = Intent.shape.request.parse({ ...(projectId ? { project_id: projectId } : {}), input });
    const taskId = randomUUID(); file = resolve(dirs.write, taskId + '.json');
    intent = { task_id: taskId, runtime_url: runtimeUrl, request, request_sha256: sha({ runtime_url: runtimeUrl, request }),
      project_id: projectId ?? null, node_id: null, job_id: null, submission_started: false,
      site: { region: binding.region, binding_id: binding.binding_id, reason: plan.reason },
      ...(plan.order.length > 1 ? { fallbacks: plan.order.slice(1).map(item => ({ binding_id: item.binding_id, region: item.region })) } : {}) };
    mkdirSync(dirs.write, { recursive: true });
    writeFileSync(file, JSON.stringify(intent, null, 2), { flag: 'wx' });
  }
  const save = () => {
    const temporary = file + '.' + randomUUID() + '.tmp';
    writeFileSync(temporary, JSON.stringify(intent, null, 2), { flag: 'wx' }); renameSync(temporary, file);
  };
  const confirm = typeof flags.confirm === 'string' ? flags.confirm : intent.confirm;
  const resumeBase = `acp image-workspace run --resume ${intent.task_id} --base-url ${JSON.stringify(runtimeUrl)}`;
  const resumeNow = () => resumeBase + (intent.confirm ? ` --confirm ${JSON.stringify(intent.confirm)}` : '');
  let stage: ImageWorkspaceRunResult['stage'] = intent.job_id ? 'generate' : intent.project_id ? 'prepare' : 'create';
  let job: GraphJob | undefined;
  let quote: PaidQuote | undefined;
  const result = (state: ImageWorkspaceRunResult['state'], exit: number, error: ImageWorkspaceRunResult['error'] = null,
    candidate: ImageWorkspaceRunResult['candidate'] = null, command: string | null = resumeNow(), detail = '沿用原任务继续，不重新生成。',
    actor: ImageWorkspaceRunResult['next']['actor'] = 'agent') => {
    // The last result goes to the outcome file beside the receipt; `acp workbench tasks` lists the runs that have not ended.
    try { writeOutcome(file, { state, exit_code: exit, at: new Date().toISOString() }); } catch { /* the result is still printed */ }
    return ImageWorkspaceRunResult.parse({
    task_id: intent.task_id, project_id: intent.project_id, job_id: intent.job_id, stage, state, candidate, error, site: intent.site ?? null,
    output_url: candidate ? `${runtimeUrl}/materials/${encodeURIComponent(candidate.material_id)}/download` : null,
    ...(intent.paid_gate ? { paid_gate: intent.paid_gate } : {}),
    next: { command, detail, actor }, receipt_path: file, exit_code: exit,
    });
  };
  const progress = (note?: string) => process.stderr.write(JSON.stringify({ task_id: intent.task_id, project_id: intent.project_id, job_id: intent.job_id, stage, resume_command: resumeNow(), ...(note ? { note } : {}) }) + '\n');
  progress();
  try {
    if (!intent.project_id) {
      const workspace = await api.image.create({ name: intent.request.input.name ?? intent.request.input.prompt.slice(0, 80), idempotency_key: intent.task_id, ...(intent.request.input.output_purpose ? { output_purpose: intent.request.input.output_purpose } : {}) });
      intent.project_id = workspace.project_id; save();
    }
    const project = intent.project_id;
    if (!intent.node_id) {
      stage = 'prepare'; progress();
      let prepared: Awaited<ReturnType<Api['image']['prepare']>>;
      for (;;) {
        const { name: _name, region: _region, output_purpose: _purpose, ...input } = intent.request.input;
        try {
          prepared = await api.image.prepare(project, PrepareImageCandidateInput.parse({ ...input, ...(intent.site ? { site_reason: intent.site.reason } : {}), idempotency_key: intent.prepare_key ?? intent.task_id }));
          break;
        } catch (error) {
          // Only a definitive refusal of the chosen binding while preparing (nothing created, nothing paid) moves to the other site; a lost answer or an unreachable Runtime never does.
          const next = intent.fallbacks?.[0];
          if (!next || !intent.site || runtimeWaitKind(error) || !definitiveSiteRefusal(error)) throw error;
          const reason = fallbackReason({ ...intent.site, ready: true, reason: '' }, { binding_id: next.binding_id, region: next.region as Region, ready: true, reason: '' }, error as PlatformError);
          intent.request = { ...intent.request, input: { ...intent.request.input, binding_id: next.binding_id } };
          intent.request_sha256 = sha({ runtime_url: runtimeUrl, request: intent.request });
          intent.site = { region: next.region, binding_id: next.binding_id, reason };
          intent.fallbacks = intent.fallbacks!.slice(1); if (!intent.fallbacks.length) delete intent.fallbacks;
          intent.prepare_key = `${intent.task_id}:${next.binding_id}`.slice(0, 160);
          save(); progress(reason);
        }
      }
      if (prepared.project_id !== project) throw new PlatformError('GRAPH_CONFLICT', 'Runtime候选归属与原任务不一致', `acp image-workspace get ${project} --base-url ${JSON.stringify(runtimeUrl)}`, 409);
      intent.node_id = prepared.node_id; save();
    }
    if (!intent.job_id) {
      const workspace = await api.image.get(project), jobs = workspace.jobs.filter(item => item.node_id === intent.node_id);
      if (jobs.length > 1) throw new PlatformError('GRAPH_CONFLICT', '原候选存在多个Job，不能猜测续跑目标', `acp graph job-list ${project} --base-url ${JSON.stringify(runtimeUrl)}`, 409);
      if (jobs[0]) { job = jobs[0]; intent.job_id = job.job_id; save(); }
      else {
        // A submission that was started but left no readable Job is sent again with the same submission key: the Runtime answers a repeated key with the
        // original Job (graph_jobs is unique on project + idempotency_key), so this can never create a second Job or a second paid run.
        stage = 'submit'; progress(intent.submission_started ? '原提交结果未知且按node_id读不到Job：用同一提交键重新提交（Runtime按提交键去重）' : undefined);
        const submitted = await submitGraphJobWithPaidGate({
          paidQuote: async (...args) => { quote = await api.paidQuote(...args); return quote; }, createPaidAuthorization: api.createPaidAuthorization.bind(api),
          submitGraphJob: async (...args) => {
            if (confirm !== undefined && intent.confirm !== confirm) { intent.confirm = confirm; delete intent.pending_confirm; }
            intent.submission_started = true; save();
            try { return await api.submitGraphJob(...args); }
            catch (error) {
              // Refused outright (4xx), Runtime draining, or nobody answered: no Job was created. Only a lost answer after delivery stays "started".
              if (error instanceof PlatformError && error.httpStatus < 500 && error.httpStatus !== 408 || runtimeWaitKind(error)) { intent.submission_started = false; save(); }
              throw error;
            } },
        }, project, intent.node_id, { idempotency_key: `image-candidate:${intent.node_id}` }, { dry_run: false, confirm });
        if (!('job_id' in submitted)) throw new Error('提交接口意外返回预览，保留原任务核对');
        job = submitted;
        if ('paid_gate' in submitted && submitted.paid_gate === 'would_deny') intent.paid_gate = 'would_deny';
        if (job.project_id !== project || job.node_id !== intent.node_id) throw new PlatformError('GRAPH_CONFLICT', 'Runtime任务与原图片候选不一致', `acp image-workspace get ${project} --base-url ${JSON.stringify(runtimeUrl)}`, 409);
        intent.job_id = job.job_id; save();
      }
    }
    stage = 'generate'; progress();
    const deadline = Date.now() + minutes * 60_000;
    for (;;) {
      job = await api.getGraphJob(intent.job_id!);
      if (job.project_id !== project || job.node_id !== intent.node_id) throw new PlatformError('GRAPH_CONFLICT', '原Job身份变化', `acp graph job-get ${intent.job_id} --base-url ${JSON.stringify(runtimeUrl)}`, 409);
      if (job.status === 'succeeded') break;
      if (['failed', 'canceled', 'reconciling'].includes(job.status)) {
        // A cloud job whose automatic observation budget ran out (PROVIDER_OBSERVATION_EXHAUSTED) is unknown by its code alone: no task row has to be read to know that.
        const exhausted = observationExhausted(job);
        const observed = exhausted ? null : await api.tasks.getWorkbenchTask('graph_job', job.job_id, project);
        // `reconciling` with its external task id saved is the Runtime collecting the cloud task after a restart: still in progress, the loop keeps waiting like for a running job.
        // Only a submission that never got a task id (PROVIDER_SUBMISSION_UNKNOWN) or an unknown outcome the task row reports stays unknown.
        const reconciling = job.status === 'reconciling';
        if (exhausted || observed!.task.external_outcome_unknown || reconciling && job.error?.code === 'PROVIDER_SUBMISSION_UNKNOWN') return result('unknown', 25,
          { code: job.error?.code ?? 'PROVIDER_OUTCOME_UNKNOWN', message: job.error?.message ?? '原提供方结果未闭合', fix: `acp graph provider-tasks ${job.job_id} --base-url ${JSON.stringify(runtimeUrl)}` }, null,
          `acp graph provider-tasks ${job.job_id} --base-url ${JSON.stringify(runtimeUrl)}`, exhausted ? EXHAUSTED_NOTE : '读取原提供方身份并对账；不重新提交。');
        if (!reconciling) return result('failed', 2, { code: job.error?.code ?? 'GENERATION_FAILED', message: job.error?.message ?? '任务已取消', fix: job.error?.fix ?? `acp graph provider-tasks ${job.job_id} --base-url ${JSON.stringify(runtimeUrl)}` }, null,
          `acp graph provider-tasks ${job.job_id} --base-url ${JSON.stringify(runtimeUrl)}`, '原失败任务保持；按实际错误修复后，新生成使用新任务。'
          + (intent.fallbacks?.length ? `提交之后不自动换站点：确认原任务确已失败且未计费后，可用 region:"${intent.fallbacks[0]!.region}" 发起新任务（${intent.fallbacks[0]!.region === 'local' ? '本机运行免费' : '会再次计费'}）。` : ''));
      }
      if (Date.now() >= deadline) return result('in_progress', 24, null, null, resumeNow(), '任务仍在Runtime里执行；用此命令继续等待并取结果，不重新生成。', 'system');
      await setTimeout(Math.min(2000, Math.max(0, deadline - Date.now())));
    }
    stage = 'result';
    const workspace = await api.image.get(project), candidate = workspace.candidates.find(item => item.node_id === intent.node_id
      && job!.run_ids.includes(item.node_run_id) && item.material_id === job!.outputs.image);
    if (!candidate || (candidate.original_prompt ?? candidate.prompt) !== intent.request.input.prompt || candidate.binding_id !== intent.request.input.binding_id
      || candidate.source_material_id !== (intent.request.input.source_material_id ?? null)
      || candidate.mask_material_id !== intent.request.input.mask_material_id) throw new Error('Job已成功，但当前尚不能核对对应候选产物与原请求');
    return result('succeeded', 0, null, candidate, null, '图片候选已生成；未自动选版。', 'user');
  } catch (error) {
    const waiting = runtimeWaitKind(error);
    const failure = { code: error instanceof PlatformError ? error.code : waiting ? 'ADAPTER_UNAVAILABLE' : 'OBSERVATION_UNAVAILABLE', message: error instanceof Error ? error.message : String(error),
      fix: error instanceof PlatformError ? (waiting ? `${error.fix}（续跑：${resumeNow()}）` : error.fix) : waiting ? `acp service maintenance-status --base-url ${JSON.stringify(runtimeUrl)} 看 Runtime 是否在维护或重启；恢复后续跑：${resumeNow()}` : resumeNow() };
    // The 13th image of a work (docs/product-spec.md 4.1, 5.1): a hard limit whatever the paid gate's mode. Nothing was sent; the user picks an existing image or starts a new work.
    if (failure.code === 'IMAGE_WORK_CAP') return result('blocked_by_paid_gate', 28, failure, null, intent.project_id ? `acp image-workspace get ${intent.project_id} --base-url ${JSON.stringify(runtimeUrl)}` : null,
      '本作品已成功生成 12 张：请用户从已有图片中挑选（image-workspace select），或新建作品（省略 project_id 再运行）。', 'user');
    const paid: Record<string, number> = { PAID_AUTHORIZATION_REQUIRED: 27, PAID_CAP_EXCEEDED: 28, PAID_SAFETY_STOP: 29 };
    if (paid[failure.code]) {
      const command = failure.code === 'PAID_AUTHORIZATION_REQUIRED' && quote ? `${resumeBase} --confirm ${JSON.stringify(quote.confirm_token)}` : `acp paid caps --project ${intent.project_id} --base-url ${JSON.stringify(runtimeUrl)}`;
      // The receipt keeps the quote's token, so a later listing (`acp workbench tasks`) names the same `--confirm <token>` command as this result does.
      if (failure.code === 'PAID_AUTHORIZATION_REQUIRED' && quote && intent.pending_confirm !== quote.confirm_token) { intent.pending_confirm = quote.confirm_token; try { save(); } catch { /* the result is still printed */ } }
      return result(failure.code === 'PAID_AUTHORIZATION_REQUIRED' ? 'awaiting_confirmation' : 'blocked_by_paid_gate', paid[failure.code]!, { ...failure, fix: command }, null, command, '保留原任务；先核对报价/额度，确认后续跑。', 'user');
    }
    // The Runtime is draining (503 RUNTIME_MAINTENANCE, exit 26) or still unreachable after the wait budget (ADAPTER_UNAVAILABLE, exit 6): nothing was lost.
    if (waiting) return result('retry_later', waiting === 'maintenance' ? EXIT_RETRY_LATER : EXIT_RUNTIME_UNREACHABLE, failure, null, resumeNow(), 'Runtime 暂时不可用（重启或维护）：恢复后用此命令沿用原任务继续，不重新生成。', 'agent');
    // A read that fails (4xx other than 409, 5xx, timeout) while the job was last seen queued, running or reconciling with its task id says nothing about the job: keep waiting.
    if (readFailureKeepsWaiting(error, job)) return result('in_progress', 24, failure);
    if (intent.submission_started && !intent.job_id || job && (['succeeded', 'failed', 'canceled'].includes(job.status) || job.status === 'reconciling' && job.error?.code === 'PROVIDER_SUBMISSION_UNKNOWN')) return result('unknown', 25, failure);
    if (intent.job_id && !(error instanceof PlatformError && error.httpStatus < 500)) return result('in_progress', 24, failure);
    if (!(error instanceof PlatformError && error.httpStatus < 500)) return result('unknown', 25, failure);
    return result('failed', 2, failure);
  }
}
