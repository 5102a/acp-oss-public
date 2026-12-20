import { randomUUID } from 'node:crypto';
import {
  IMAGE_2K_SIZES, ImageRefineView, ImageRefinement, PlatformError, StartImageRefineInput, isImage2K, mediaModelLabel, stripSiteSuffix,
  type ImageRefineAction, type ImageRefineOption, type ImageRefineState, type ImageRefineUnavailable, type MediaInfo,
} from '@acp/contract';
import { IMAGE_ASPECT_VALUES, ImageAspect, type ImageExecutionBinding } from '@acp/contract/image';
import type { Store } from '../db.ts';
import type { RuntimeService } from '../store.ts';
import type { GraphJobService, GraphJobView } from '../graph-job-service.ts';
import { bindingAspects, upscaleFactor } from '../features/image/workspace-service.ts';
import type { ImageWorkspaceService } from '../features/image/workspace-service.ts';
import { medianOf, readCoinHistory, roundCoins, type CoinSample } from '../execution/coin-history.ts';
import type { MediaInfoService } from './media-info-service.ts';
import { nodeTarget } from '../execution/local-inline.ts';

/**
 * Image refinement (docs/product-spec.md 4.9): a paid VOSR2 upscale of an image, or a 2K regeneration with exactly the prompt, seed and binding it was made with.
 * The Runtime answers from the image's own record (the frozen node that produced it, its measured size, the configured bindings) and the page or agent only
 * confirms. Every refinement gets its OWN image work (so the 12-image cap of the source's work never blocks it) and is submitted through the graph job path, so
 * the paid gate (assertJobSubmittable) applies exactly as for any other image run; a PAID_* refusal reaches the caller unchanged.
 */

type Size = { width: number; height: number };
type Row = {
  refinement_id: string; source_material_id: string; action: ImageRefineAction; idempotency_key: string; project_id: string | null; node_id: string | null; job_id: string | null;
  output_material_id: string | null; output_width: number | null; output_height: number | null; error: string | null; created_at: string; updated_at: string;
};
/** The frozen node that produced the image (from the run the output commit recorded), not today's editable canvas. */
interface Origin { project_id: string; node_id: string; title: string; params: Record<string, unknown> }
interface Source {
  material_id: string; image: boolean; project_id: string | null; label: string; size: Size | null; model: MediaInfo['model'] | null;
  upscaled: boolean; durable: boolean; debug: boolean; origin: Origin | null;
}
/** What `start` carries out: the bindings to try in order (the first ready one first), the frame and the request that goes to `prepare`. */
interface Run { bindings: ImageExecutionBinding[]; aspect: ImageAspect; prompt: string; seed?: number; size?: Size; reason: (binding: ImageExecutionBinding, index: number) => string }
type Plan = { option: ImageRefineOption; run: Run | null };
type Readiness = Map<string, { ready: boolean; reason: string; coins: number | null }>;

const UPSCALE_PROMPT = '超清放大';
const JOB_KEY_PREFIX = 'image-refine:';
const FRAME_TOLERANCE = 0.03;
const FRAME_RATIO: Record<ImageAspect, number> = { '9:16': 9 / 16, '16:9': 16 / 9, '1:1': 1 };
const MAX_EDGE = 8192;
const SEED_MAX = 2 ** 32 - 1;
/** A 2K estimate from runs of exactly that size needs this many of them; fewer and the catalog median is scaled by the pixel ratio instead. */
const SAME_SIZE_SAMPLES = 3;
const ACTIONS = ['upscale', 'regenerate_2k'] as const satisfies readonly ImageRefineAction[];

const REASONS: Record<ImageRefineUnavailable, string> = {
  NOT_IMAGE: '这不是图片，或者图片已过期被清理，不能精修。',
  ALREADY_UPSCALED: '这张图本身就是超分的结果，不再超分。',
  ALREADY_2K: '这张图已经是 2K 或更大。',
  NOT_GENERATED: '只有文生图直接出的图能按原提示词和种子生成 2K；这张图来自编辑、局部编辑、超分、参考图批次、后处理或外部导入。',
  NO_SEED: '这张图生成时没有记录随机种子，无法一模一样地重新生成。',
  NO_BINDING: '没有可用的执行方案。',
  SIZE_UNKNOWN: '读不出这张图的像素尺寸。',
};
const FIXES: Record<ImageRefineUnavailable, string> = {
  NOT_IMAGE: '换一张仍在保存期内的图片；已过期的产物只能重新生成。',
  ALREADY_UPSCALED: '需要更大的图时，对超分之前的那张图重新生成 2K。',
  ALREADY_2K: '这张图不需要再生成 2K；还想更大可以对它做超分（若它本身不是超分结果）。',
  NOT_GENERATED: '这张图仍可以超分；要 2K 的原图，请回到文生图的那一张。',
  NO_SEED: '这张图仍可以超分；要 2K 请用新的种子重新生成。',
  NO_BINDING: '核验图片绑定：acp image-workspace bindings 看每个绑定是否就绪。',
  SIZE_UNKNOWN: '稍后再试；文件损坏时换一张图。',
};

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const parseObject = (text: unknown): Record<string, unknown> => { try { const value = JSON.parse(String(text)); return isRecord(value) ? value : {}; } catch { return {}; } };
const nowIso = () => new Date().toISOString();
/** Site order: international, then cn, then this machine (the last fallback). */
const REGION_RANK: Record<string, number> = { international: 0, cn: 1, local: 2 };
const bySite = (a: ImageExecutionBinding, b: ImageExecutionBinding) => (REGION_RANK[a.region] ?? 3) - (REGION_RANK[b.region] ?? 3) || a.binding_id.localeCompare(b.binding_id);
/** An image made on this machine is refined on this machine first (when a ready local binding exists); the cloud order follows. */
const localFirst = (a: ImageExecutionBinding, b: ImageExecutionBinding) => Number(b.region === 'local') - Number(a.region === 'local') || bySite(a, b);
/** Where the node that made the image ran; undefined for an image nobody can trace to a workspace node. */
const madeOn = (source: Source) => source.origin ? nodeTarget(source.origin.params) : undefined;
const modelKey = (binding: ImageExecutionBinding) => binding.logical_workflow_id ?? stripSiteSuffix(binding.title);
const sizeOfRow = (row: Row): Size | null => row.output_width && row.output_height ? { width: row.output_width, height: row.output_height } : null;
const siteName = (region: string) => region === 'international' ? '国际站' : region === 'local' ? '本机' : '国内站';

/** The frame (9:16, 16:9, 1:1) a size matches within 3%, or null when it matches none. */
function frameOf(size: Size): ImageAspect | null {
  return IMAGE_ASPECT_VALUES.find(aspect => Math.abs(size.width / size.height / FRAME_RATIO[aspect] - 1) <= FRAME_TOLERANCE) ?? null;
}
/**
 * A refusal before any provider task exists, so the other site of the same model can be tried without double spending: the Runtime answered a 4xx or
 * ADAPTER_UNAVAILABLE. Paid-gate refusals, the work cap, input errors and maintenance are never a reason to switch site (same rule as `acp image-workspace run`).
 */
function definitiveSiteRefusal(error: unknown): boolean {
  if (!(error instanceof PlatformError)) return false;
  if (error.code.startsWith('PAID_') || error.code === 'IMAGE_WORK_CAP' || error.code === 'VALIDATION_FAILED' || error.code === 'RUNTIME_MAINTENANCE') return false;
  return error.code === 'ADAPTER_UNAVAILABLE' ? error.httpStatus === 503 : error.httpStatus >= 400 && error.httpStatus < 500;
}
function withDetails(error: PlatformError, details: unknown): PlatformError {
  const next = new PlatformError(error.code, error.message, error.fix, error.httpStatus);
  Object.defineProperty(next, 'details', { value: details, enumerable: false, writable: true, configurable: true });
  return next;
}

export interface ImageRefineServiceOptions {
  now?: () => number;
  /** How long a read of the binding catalog (it checks every binding against its cloud workflow) is reused (default 30 s; 0 reads it every time). */
  catalogTtlMs?: number;
}

export class ImageRefineService {
  private readonly store: Store;
  private readonly now: () => number;
  private readonly ttl: number;
  /** The starts in progress, by request key (a repeat of the key shares the answer, after checking it is the same request), and the refinements being driven. */
  private readonly running = new Map<string, { material: string; action: ImageRefineAction; work: Promise<ImageRefinement> }>();
  private readonly driving = new Set<string>();
  private readonly history = new Map<string, { at: number; samples: CoinSample[] }>();
  private catalogRead: { at: number; value: Promise<{ entries: Readiness; failure: string | null }> } | undefined;

  private readonly unsubscribe: () => void = () => {};
  private readonly settling = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly runtime: Pick<RuntimeService, 'getStore' | 'getProject' | 'cloneMaterialV2'>, private readonly images: Pick<ImageWorkspaceService, 'configuredBindings' | 'catalog' | 'create' | 'prepare'>,
    private readonly jobs: (Pick<GraphJobService, 'get' | 'submit'> & Partial<Pick<GraphJobService, 'subscribe'>>) | undefined, private readonly mediaInfo: Pick<MediaInfoService, 'describe'>, options: ImageRefineServiceOptions = {}) {
    this.store = runtime.getStore();
    this.now = options.now ?? Date.now;
    this.ttl = options.catalogTtlMs ?? 30_000;
    // A refinement that finishes while nobody reads its view must still be recorded (and kept like a saved source): settle it when its job succeeds, and once at start for the ones
    // that finished while the Runtime was down.
    this.unsubscribe = this.jobs?.subscribe?.(job => { if (job.status === 'succeeded') this.settle(job.job_id); }) ?? this.unsubscribe;
    queueMicrotask(() => this.sweep());
  }

  /** Stops watching jobs and waits for the settling in progress (the Runtime is shutting down). */
  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    await Promise.allSettled([...this.settling]);
  }

  private sweep(): void {
    if (this.closed) return;
    try {
      if (!this.store.hasTable('image_refinements')) return;
      // A row whose node exists but whose job_id was never saved (the Runtime stopped between the job's creation and the save) is looked up by the job's key, like the rest.
      for (const row of this.store.db.prepare('SELECT * FROM image_refinements WHERE output_material_id IS NULL AND (job_id IS NOT NULL OR node_id IS NOT NULL)').all() as unknown as Row[]) this.settleRow(row);
    } catch { /* the store may already be closed; a view settles the same rows */ }
  }

  /** Records the output of a refinement whose job succeeded. Never throws: a view reads the same job again. */
  private settle(jobId: string): void {
    if (this.closed) return;
    try {
      if (!this.store.hasTable('image_refinements')) return;
      let row = this.store.db.prepare('SELECT * FROM image_refinements WHERE job_id=? AND output_material_id IS NULL').get(jobId) as unknown as Row | undefined;
      if (!row) {
        // The job succeeded before its row saved the job id: the job's own key says which refinement it is.
        const key = (this.store.db.prepare('SELECT idempotency_key FROM graph_jobs WHERE job_id=?').get(jobId) as { idempotency_key: string } | undefined)?.idempotency_key;
        if (key?.startsWith(JOB_KEY_PREFIX)) row = this.store.db.prepare('SELECT * FROM image_refinements WHERE refinement_id=? AND output_material_id IS NULL').get(key.slice(JOB_KEY_PREFIX.length)) as unknown as Row | undefined;
      }
      if (row) this.settleRow(row);
    } catch { /* a view reads the same job again */ }
  }
  private settleRow(row: Row): void {
    if (this.closed) return;
    const work = this.refinementOf(row).then(() => undefined, () => undefined).finally(() => { this.settling.delete(work); });
    this.settling.add(work);
  }

  // ---------------------------------------------------------------------------------------------------------------------------------- read
  /** What can be done with this image now, and every refinement already started from it (newest first, state read from the graph job). */
  async view(materialId: string): Promise<ImageRefineView> {
    const source = await this.inspect(materialId);
    const plans = await this.plansFor(source);
    const rows = this.store.hasTable('image_refinements') ? this.store.db.prepare('SELECT * FROM image_refinements WHERE source_material_id=? ORDER BY created_at DESC, rowid DESC').all(materialId) as unknown as Row[] : [];
    const refinements: ImageRefinement[] = [];
    for (const row of rows) refinements.push(await this.refinementOf(row));
    return ImageRefineView.parse({
      material_id: materialId, source_size: source.size, upscaled: source.upscaled, is_2k: source.size ? isImage2K(source.size.width, source.size.height) : false,
      options: ACTIONS.map(action => plans[action].option), refinements,
    });
  }

  // --------------------------------------------------------------------------------------------------------------------------------- start
  /**
   * Starts one paid refinement. The same idempotency key returns the same refinement and sends nothing a second time (a start that never reached the provider
   * is carried on with the same key). A refused option answers 422 VALIDATION_FAILED with `details.reason_code` before anything is created.
   */
  async start(materialId: string, raw: unknown): Promise<ImageRefinement> {
    const input = StartImageRefineInput.parse(raw);
    const running = this.running.get(input.idempotency_key);
    if (running) {
      if (running.material !== materialId || running.action !== input.action) throw this.keyConflict();
      return running.work;
    }
    const work: Promise<ImageRefinement> = this.begin(materialId, input).finally(() => { if (this.running.get(input.idempotency_key)?.work === work) this.running.delete(input.idempotency_key); });
    this.running.set(input.idempotency_key, { material: materialId, action: input.action, work });
    return work;
  }

  private keyConflict = () => new PlatformError('IDEMPOTENCY_CONFLICT', '这个幂等键已用于另一次精修', '换一张图或换一个动作时使用新的幂等键。', 409);

  private async begin(materialId: string, input: StartImageRefineInput): Promise<ImageRefinement> {
    const existing = this.rowByKey(input.idempotency_key);
    if (existing) {
      if (existing.source_material_id !== materialId || existing.action !== input.action) throw this.keyConflict();
      return this.resume(existing);
    }
    if (!this.jobs) throw new PlatformError('ADAPTER_UNAVAILABLE', '图任务服务不可用，不能提交精修', '检查 Runtime 的图任务服务；没有创建作品，也没有提交任何任务。', 503);
    // A new key never opens a second paid submission while an earlier one of the same image and action may already be at the provider (its answer is unknown),
    // and it carries on an earlier start that never got as far as a job instead of creating another (empty) work.
    const earlier = this.store.db.prepare('SELECT * FROM image_refinements WHERE source_material_id=? AND action=? ORDER BY created_at DESC, rowid DESC').all(materialId, input.action) as unknown as Row[];
    let open: Row | undefined;
    for (const sibling of earlier) {
      const row = this.adopt(sibling), view = await this.refinementOf(row);
      if (this.blocksNewStart(view)) throw this.unknownRefusal(view);
      if (!open && !view.job_id && !view.output_material_id) open = this.rowById(row.refinement_id) ?? row;
    }
    if (open) {
      const context = open.node_id ? undefined : await this.contextOf(open);
      this.store.db.prepare('INSERT OR IGNORE INTO image_refinement_aliases(alias_key,refinement_id,created_at) VALUES (?,?,?)').run(input.idempotency_key, open.refinement_id, nowIso());
      return this.drive(open, context);
    }
    const source = await this.inspect(materialId);
    const plan = (await this.plansFor(source))[input.action];
    if (!plan.option.available) throw this.refusal(plan.option);
    const at = nowIso(), row: Row = { refinement_id: `refine_${randomUUID()}`, source_material_id: materialId, action: input.action, idempotency_key: input.idempotency_key,
      project_id: null, node_id: null, job_id: null, output_material_id: null, output_width: null, output_height: null, error: null, created_at: at, updated_at: at };
    this.store.db.prepare(`INSERT INTO image_refinements(refinement_id,source_material_id,action,idempotency_key,project_id,node_id,job_id,output_material_id,output_width,output_height,error,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.refinement_id, row.source_material_id, row.action, row.idempotency_key, null, null, null, null, null, null, null, at, at);
    return this.drive(row, { source, plan });
  }

  /** A start with a saved row: a job (found by key when the Runtime stopped before saving it) means look; none means carry on submitting. */
  private resume(saved: Row): Promise<ImageRefinement> {
    const row = this.adopt(saved);
    return row.job_id ? this.refinementOf(row) : this.drive(row);
  }

  /**
   * An outcome that a read-only reconcile can still settle: the submission is unknown (reconciling), the observation ran out, or the job cannot be read although its work
   * exists. A job that is gone with its deleted work, or one that succeeded without an image (final, nothing left to reconcile), would block the image for good, so they do not.
   */
  private blocksNewStart(view: ImageRefinement): boolean {
    if (view.state !== 'unknown' || !view.job_id) return false;
    let job: GraphJobView | undefined;
    try { job = this.jobs?.get(view.job_id); } catch { job = undefined; }
    if (!job) { try { return Boolean(view.project_id && this.runtime.getProject(view.project_id)); } catch { return false; } }
    return job.status === 'reconciling' || (job.status === 'failed' && job.error?.code === 'PROVIDER_OBSERVATION_EXHAUSTED');
  }

  /** The earlier start's job may be at the provider and its outcome is unknown: nothing new is sent; the caller reads the original state first. */
  private unknownRefusal(view: ImageRefinement): PlatformError {
    const what = view.action === 'upscale' ? '超分' : '2K 重生成';
    const error = new PlatformError('TASK_NOT_RUNNABLE', `这张图上一次${what}的结果未知，可能已经扣费${view.error ? `：${view.error}` : ''}；没有提交新的精修。`,
      `只读核对，不要换幂等键重提：acp materials-v2 refine-options ${view.source_material_id}；acp graph job-get ${view.job_id ?? '<job_id>'}。原任务经 acp graph reconcile-cloud 对账出结果（成功或确认失败）后，这张图才能再开始新的精修。`, 409);
    return withDetails(error, { reason_code: 'REFINE_RESULT_UNKNOWN', action: view.action, refinement_id: view.refinement_id, source_material_id: view.source_material_id, project_id: view.project_id, job_id: view.job_id });
  }

  private refusal(option: ImageRefineOption): PlatformError {
    const code = option.reason_code ?? 'NO_BINDING';
    const error = new PlatformError('VALIDATION_FAILED', option.reason ?? REASONS[code], FIXES[code], 422);
    return withDetails(error, { reason_code: code, action: option.action });
  }

  /** Work, source copy, prepared node and job, each step saved before the next, so a repeated request carries on where the last one stopped. */
  private async drive(start: Row, known?: { source: Source; plan: Plan }): Promise<ImageRefinement> {
    let row = start;
    this.driving.add(row.refinement_id);
    try {
      try {
        if (!row.node_id) {
          const context = known ?? await this.contextOf(row);
          row = await this.prepareWork(row, context.source, context.plan);
        }
        row = await this.submit(row);
      } catch (error) {
        row = this.save(this.rowById(row.refinement_id) ?? row, { error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
        // A paid-gate refusal reaches the caller with its own code, message, fix and status; the details only say where the prepared work is.
        if (error instanceof PlatformError && error.code.startsWith('PAID_')) throw withDetails(error, { refinement_id: row.refinement_id, project_id: row.project_id, node_id: row.node_id, job_idempotency_key: this.jobKey(row) });
        throw error;
      }
    } finally { this.driving.delete(row.refinement_id); }
    return this.refinementOf(row);
  }

  /** A saved start that still has to prepare its node asks the source again; an option that is gone by now refuses like a fresh request. */
  private async contextOf(row: Row): Promise<{ source: Source; plan: Plan }> {
    const source = await this.inspect(row.source_material_id);
    const plan = (await this.plansFor(source))[row.action];
    if (!plan.option.available) throw this.refusal(plan.option);
    return { source, plan };
  }

  private jobKey = (row: Row) => `${JOB_KEY_PREFIX}${row.refinement_id}`;

  private async prepareWork(start: Row, source: Source, plan: Plan): Promise<Row> {
    const run = plan.run!;
    let row = start;
    // The work is made once: a repeated start carries on in the work the row already names (renaming the source in between changes nothing).
    if (!row.project_id) {
      const prefix = row.action === 'upscale' ? '超分' : '2K';
      const work = this.images.create({ name: `${prefix} · ${source.label}`.slice(0, 160), idempotency_key: `${this.jobKey(row)}:work`, ...(source.debug ? { output_purpose: 'debug' as const } : {}) });
      row = this.save(row, { project_id: work.project_id });
    }
    const projectId = row.project_id!;
    const copy = row.action === 'upscale' ? this.copyInto(projectId, source.material_id) : undefined;
    let lastRefusal: unknown;
    for (const [index, binding] of run.bindings.entries()) {
      try {
        const prepared = await this.images.prepare(projectId, {
          binding_id: binding.binding_id, prompt: run.prompt, aspect: run.aspect, site_reason: run.reason(binding, index).slice(0, 500), idempotency_key: `${this.jobKey(row)}:prepare`,
          ...(copy ? { source_material_id: copy } : { seed: run.seed!, size: run.size! }),
        });
        return this.save(row, { node_id: prepared.node_id });
      } catch (error) {
        // Preparing creates nothing at the provider: only a definitive refusal moves to the other site of the same model.
        if (!definitiveSiteRefusal(error) || index === run.bindings.length - 1) throw error;
        // The estimate the user accepted was this machine's (free): never carry on to a paid cloud site without a new estimate. A new start plans again with what is ready.
        if (binding.region === 'local' && run.bindings[index + 1]!.region !== 'local') throw error;
        lastRefusal = error;
      }
    }
    throw lastRefusal;
  }

  /** The image inside the refinement's own work (the upscale input); a repeated start finds the copy it already made. */
  private copyInto(projectId: string, materialId: string): string {
    const made = this.store.db.prepare(`SELECT material_id FROM materials_v2 WHERE project_id=? AND json_valid(metadata_json) AND json_extract(metadata_json,'$.migrated_from_material_id')=? ORDER BY created_at LIMIT 1`)
      .get(projectId, materialId) as { material_id: string } | undefined;
    return made?.material_id ?? this.runtime.cloneMaterialV2(materialId, projectId).material_id;
  }

  private async submit(start: Row): Promise<Row> {
    const job = await this.jobs!.submit(start.project_id!, start.node_id!, this.jobKey(start));
    return this.save(start, { job_id: job.job_id, error: null });
  }

  // --------------------------------------------------------------------------------------------------------------------------- refinements
  /** The refinement of a request key: its own key, or a key that carried it on (see `begin`). */
  private rowByKey(key: string): Row | undefined {
    const db = this.store.db;
    return (db.prepare('SELECT * FROM image_refinements WHERE idempotency_key=?').get(key)
      ?? db.prepare('SELECT r.* FROM image_refinement_aliases a JOIN image_refinements r ON r.refinement_id=a.refinement_id WHERE a.alias_key=?').get(key)) as unknown as Row | undefined;
  }
  private rowById(id: string): Row | undefined { return this.store.db.prepare('SELECT * FROM image_refinements WHERE refinement_id=?').get(id) as unknown as Row | undefined; }
  /**
   * A row with a prepared node but no saved job id may still have a job: the Runtime can stop between the job's creation and saving its id. The job is found by the key it was
   * submitted with (the same lookup `GraphJobService.submit` dedupes on) and recorded; only a row without such a job is a start that never reached the provider.
   */
  private adopt(row: Row): Row {
    if (row.job_id || row.output_material_id || !row.project_id || !row.node_id) return row;
    const found = this.store.db.prepare('SELECT job_id FROM graph_jobs WHERE project_id=? AND idempotency_key=?').get(row.project_id, this.jobKey(row)) as { job_id: string } | undefined;
    return found ? this.save(row, { job_id: found.job_id, error: null }) : row;
  }
  private save(row: Row, change: Partial<Pick<Row, 'project_id' | 'node_id' | 'job_id' | 'error' | 'output_material_id' | 'output_width' | 'output_height'>>): Row {
    // Only the columns that change are written: a copy of the row held by a caller further up may be older than the database (prepareWork saves the work and the node itself).
    const next = { ...row, ...change, updated_at: nowIso() }, columns = Object.keys(change) as Array<keyof typeof change>;
    this.store.db.prepare(`UPDATE image_refinements SET ${columns.map(column => `${column}=?`).join(',')}${columns.length ? ',' : ''}updated_at=? WHERE refinement_id=?`)
      .run(...columns.map(column => change[column] ?? null), next.updated_at, next.refinement_id);
    return next;
  }

  private async refinementOf(saved: Row): Promise<ImageRefinement> {
    let row = this.adopt(saved);
    let state: ImageRefineState, error = row.error, output = row.output_material_id, size = sizeOfRow(row);
    if (output) state = 'succeeded';
    else if (!row.job_id) {
      state = this.driving.has(row.refinement_id) ? 'submitted' : 'failed';
      error ??= state === 'failed' ? '提交没有完成，没有创建云端任务；用同一个幂等键再提交一次即可继续。' : null;
    } else {
      let job: GraphJobView | undefined;
      try { job = this.jobs?.get(row.job_id); } catch { job = undefined; }
      if (!job) { state = 'unknown'; error = `读不到原任务 ${row.job_id}；只读核对（acp graph job-get ${row.job_id}），不要重新提交。`; }
      else if (job.status === 'queued') state = 'submitted';
      else if (job.status === 'running') state = 'running';
      else if (job.status === 'reconciling') { state = job.error?.code === 'PROVIDER_SUBMISSION_UNKNOWN' ? 'unknown' : 'running'; error = state === 'unknown' ? job.error?.message ?? error : error; }
      else if (job.status === 'succeeded') {
        const image = job.outputs.image;
        if (typeof image !== 'string' || !image) { state = 'unknown'; error = '任务已成功，但没有图片产物；只读核对原任务。'; }
        // The output was erased with its work afterwards (a purge): the job still says succeeded, the image is gone and is not recorded again.
        else if (!this.store.getMaterialV2(image)) { state = 'failed'; error = '输出图片已随作品永久删除'; }
        else { state = 'succeeded'; output = image; row = await this.record(row, image); size = sizeOfRow(row); error = null; }
      } else if (job.status === 'failed') {
        state = job.error?.code === 'PROVIDER_OBSERVATION_EXHAUSTED' ? 'unknown' : 'failed';
        error = job.error?.message ?? '生成失败';
      } else { state = 'failed'; error = '任务已取消'; }
    }
    // A succeeded refinement whose size was not readable yet (the file is still being probed) is measured again.
    if (output && !size) { row = await this.measure(row); size = sizeOfRow(row); }
    return ImageRefinement.parse({
      refinement_id: row.refinement_id, source_material_id: row.source_material_id, action: row.action, state, output_material_id: output ?? null, output_size: size,
      error: state === 'succeeded' ? null : error, project_id: row.project_id, job_id: row.job_id, created_at: row.created_at, updated_at: row.updated_at,
    });
  }

  /** The job succeeded: remember the output and its size, and keep it as long as the source is kept. */
  private async record(row: Row, outputId: string): Promise<Row> {
    const size = await this.sizeOf(outputId);
    this.store.transaction(() => { this.keepLikeSource(row.source_material_id, outputId); });
    return this.save(row, { output_material_id: outputId, output_width: size?.width ?? null, output_height: size?.height ?? null, error: null });
  }
  private async measure(row: Row): Promise<Row> {
    const size = await this.sizeOf(row.output_material_id!);
    return size ? this.save(row, { output_width: size.width, output_height: size.height }) : row;
  }
  private async sizeOf(materialId: string): Promise<Size | null> {
    try {
      const [info] = await this.mediaInfo.describe([materialId]);
      return info && info.probe === 'ready' && info.width && info.height ? { width: info.width, height: info.height } : null;
    } catch { return null; }
  }

  /**
   * A refinement of a saved image (an asset the user chose, a pack member) is kept like it: the output is not left to the 7-day expiry of generated outputs,
   * and is durable when the source is. A source that expires normally gives an output that expires normally.
   */
  private keepLikeSource(sourceId: string, outputId: string): void {
    const source = this.store.getMaterialV2(sourceId);
    if (!source || !this.durable(sourceId, source.retention_class)) return;
    const at = nowIso();
    if (this.store.hasTable('generated_output_retention')) this.store.db.prepare('UPDATE generated_output_retention SET preserved_at=COALESCE(preserved_at,?) WHERE material_id=? AND expired_at IS NULL').run(at, outputId);
    if (source.retention_class === 'durable') this.store.db.prepare("UPDATE materials_v2 SET retention_class='durable' WHERE material_id=?").run(outputId);
  }
  private durable(materialId: string, retentionClass: string): boolean {
    if (retentionClass === 'durable') return true;
    return this.store.hasTable('generated_output_retention') && Boolean(this.store.db.prepare('SELECT 1 FROM generated_output_retention WHERE material_id=? AND preserved_at IS NOT NULL').get(materialId));
  }

  // ------------------------------------------------------------------------------------------------------------------------------- source
  private bindings(): readonly ImageExecutionBinding[] {
    try { return this.images.configuredBindings(); } catch { return []; }
  }

  private async inspect(materialId: string): Promise<Source> {
    const none: Source = { material_id: materialId, image: false, project_id: null, label: `图片 ${materialId.slice(-8)}`, size: null, model: null, upscaled: false, durable: false, debug: false, origin: null };
    const row = this.store.getMaterialV2(materialId);
    if (!row || row.type_id !== 'image' || !row.mime_type.startsWith('image/')) return none;
    let info: MediaInfo | undefined;
    try { [info] = await this.mediaInfo.describe([materialId]); } catch { info = undefined; }
    if (!info || info.probe === 'unavailable') return none;
    const meta = parseObject(row.metadata_json), origin = this.originOf(materialId, meta), bindings = this.bindings();
    const bound = origin ? bindings.find(binding => binding.binding_id === String(origin.params.workbench_binding)) : undefined;
    const upscaled = bound?.mode === 'upscale' || origin?.title === '超清放大候选' || info.model.mode === 'upscale' || /超分/.test(info.model.label ?? '')
      || Boolean(this.store.hasTable('image_refinements') && this.store.db.prepare("SELECT 1 FROM image_refinements WHERE output_material_id=? AND action='upscale'").get(materialId));
    const projectId = origin?.project_id ?? row.project_id;
    let label = none.label;
    if (projectId) { try { label = this.runtime.getProject(projectId).name || label; } catch { /* the work may be gone: the id stands in */ } }
    return {
      material_id: materialId, image: true, project_id: row.project_id, label, size: info.probe === 'ready' && info.width && info.height ? { width: info.width, height: info.height } : null,
      model: info.model, upscaled, durable: this.durable(materialId, row.retention_class), origin,
      debug: meta.output_purpose === 'debug' || Boolean(row.project_id && this.store.isDebugProject(row.project_id)),
    };
  }

  /** The node that made the image: the run the output commit wrote into the material (a copy keeps it), else the lineage row; its params as frozen when it ran. */
  private originOf(materialId: string, meta: Record<string, unknown>): Origin | null {
    const db = this.store.db;
    let runId = typeof meta.node_run_id === 'string' ? meta.node_run_id : typeof meta.produced_by_run_id === 'string' ? meta.produced_by_run_id : null;
    if (!runId && this.store.hasTable('material_lineages')) runId = (db.prepare('SELECT produced_by FROM material_lineages WHERE material_id=? AND produced_by IS NOT NULL LIMIT 1').get(materialId) as { produced_by: string } | undefined)?.produced_by ?? null;
    if (!runId) return null;
    const run = db.prepare('SELECT project_id,node_id,graph_revision FROM graph_node_runs WHERE node_run_id=?').get(runId) as { project_id: string; node_id: string; graph_revision: number } | undefined;
    const revision = run ? this.store.getGraphRevision(run.project_id, Number(run.graph_revision)) : undefined;
    if (!run || !revision) return null;
    const nodes = parseObject(revision.graph_json).nodes;
    const node = Array.isArray(nodes) ? nodes.find(entry => isRecord(entry) && entry.id === run.node_id) : undefined;
    return isRecord(node) && isRecord(node.params) ? { project_id: run.project_id, node_id: run.node_id, title: String(node.title ?? ''), params: node.params } : null;
  }

  // -------------------------------------------------------------------------------------------------------------------------------- plans
  private catalog(): Promise<{ entries: Readiness; failure: string | null }> {
    const at = this.now();
    if (this.catalogRead && at - this.catalogRead.at < this.ttl) return this.catalogRead.value;
    const value = this.images.catalog().then(catalog => ({ failure: null, entries: new Map(catalog.bindings.map(binding => [binding.binding_id, { ready: binding.ready, reason: binding.reason, coins: binding.estimate?.per_image_coins ?? null }])) as Readiness }),
      error => ({ failure: error instanceof Error ? error.message : String(error), entries: new Map() as Readiness }));
    this.catalogRead = { at, value };
    return value;
  }

  private async plansFor(source: Source): Promise<Record<ImageRefineAction, Plan>> {
    // The catalog checks every binding against its cloud workflow: only an image that can get as far as a binding needs it.
    const { entries, failure } = source.image ? await this.catalog() : { entries: new Map() as Readiness, failure: null };
    const bindings = this.bindings();
    const ready = (binding: ImageExecutionBinding) => entries.get(binding.binding_id)?.ready === true;
    const why = (binding: ImageExecutionBinding) => entries.get(binding.binding_id)?.reason ?? failure ?? '未核验';
    const coins = (binding: ImageExecutionBinding) => entries.get(binding.binding_id)?.coins ?? null;
    return { upscale: this.upscalePlan(source, bindings, ready, why, coins), regenerate_2k: this.regeneratePlan(source, bindings, ready, why, coins) };
  }

  private no(action: ImageRefineAction, code: ImageRefineUnavailable, reason: string = REASONS[code]): Plan {
    return { run: null, option: { action, available: false, reason_code: code, reason, output_size: null, estimate_coins: null, binding_id: null, model_label: null } };
  }
  private label(binding: ImageExecutionBinding): string { return mediaModelLabel({ logical_workflow_id: binding.logical_workflow_id ?? null, workflow_name: binding.title }) ?? binding.title; }

  private upscalePlan(source: Source, bindings: readonly ImageExecutionBinding[], ready: (b: ImageExecutionBinding) => boolean, why: (b: ImageExecutionBinding) => string, coins: (b: ImageExecutionBinding) => number | null): Plan {
    if (!source.image) return this.no('upscale', 'NOT_IMAGE');
    if (source.upscaled) return this.no('upscale', 'ALREADY_UPSCALED');
    if (!source.size) return this.no('upscale', 'SIZE_UNKNOWN');
    const aspect = frameOf(source.size);
    if (!aspect) return this.no('upscale', 'NO_BINDING', `VOSR2 超分只支持 9:16、16:9、1:1 画幅的图片；这张图是 ${source.size.width}×${source.size.height}。`);
    // A cloud-made image is refined as before (the two sites only); only an image this machine made may also use a local binding, and then it comes first.
    const local = madeOn(source) === 'local';
    const configured = bindings.filter(binding => binding.mode === 'upscale' && binding.size_ports && bindingAspects(binding).aspects.includes(aspect) && (local || binding.region !== 'local')).sort(local ? localFirst : bySite);
    if (!configured.length) return this.no('upscale', 'NO_BINDING', '没有配置并核验 VOSR2 超分绑定。');
    const usable = configured.filter(ready);
    if (!usable.length) return this.no('upscale', 'NO_BINDING', `VOSR2 超分绑定还没有就绪：${why(configured[0]!)}`.slice(0, 300));
    // One binding per site, international first; the second is only tried when the first is refused outright.
    const order = usable.filter((binding, index) => usable.findIndex(other => other.region === binding.region) === index);
    const first = order[0]!, factor = upscaleFactor(first);
    const output = { width: Math.round(source.size.width * factor), height: Math.round(source.size.height * factor) };
    if (output.width > MAX_EDGE || output.height > MAX_EDGE) return this.no('upscale', 'ALREADY_2K', `这张图放大 ${factor} 倍后会超过 ${MAX_EDGE} 像素边长，不能再超分。`);
    return {
      option: { action: 'upscale', available: true, reason_code: null, reason: null, output_size: output, estimate_coins: coins(first), binding_id: first.binding_id, model_label: this.label(first) },
      run: { bindings: order, aspect, prompt: UPSCALE_PROMPT,
        reason: (binding, index) => index === 0 ? (binding.region === 'local' ? `这张图是本机生成的，在本机超分：${binding.binding_id} 已就绪` : binding.region === 'international' ? `国际站优先：${binding.binding_id} 已就绪` : `国内站：${binding.binding_id} 已就绪（国际站没有就绪的超分绑定）`) : `上一个站点被明确拒绝，改用${siteName(binding.region)}的 ${binding.binding_id}` },
    };
  }

  /**
   * The catalog's median is of the binding's runs at its default size (1080p previews), so it understates a 2K run. The binding's own successful runs at exactly the 2K size
   * give the median when there are at least three of them; otherwise the catalog median is scaled by the pixel ratio (2K size over the binding's default size for this
   * frame) and rounded up to a whole coin, which is what RunningHub charges. No history at all stays unknown (null), never an invented number.
   */
  private estimate2k(binding: ImageExecutionBinding, aspect: ImageAspect, size: Size, median: number | null): number | null {
    const target = size.width * size.height;
    const same = this.coinHistory(binding).filter(sample => sample.pixels === target);
    if (same.length >= SAME_SIZE_SAMPLES) { const own = medianOf(same.map(sample => sample.coins)); if (own !== null) return roundCoins(own); }
    if (median === null) return null;
    const base = binding.size_ports?.sizes[aspect];
    if (!base) return median;
    return Math.ceil(Math.round(median * target / (base.width * base.height) * 1e6) / 1e6);
  }
  /** The successful runs of the binding's workflow on its site, read from the saved receipts (reused for the catalog's TTL: it scans up to 600 receipts). */
  private coinHistory(binding: ImageExecutionBinding): CoinSample[] {
    if (binding.region === 'local') return [];
    const inline = binding.submit_mode === 'inline' ? { kind: 'image' as const, binding_id: binding.binding_id } : undefined;
    const key = `${binding.cloud_workflow_id}:${binding.region}${inline ? ':inline:' + binding.binding_id : ''}`, at = this.now(), known = this.history.get(key);
    if (known && at - known.at < this.ttl) return known.samples;
    let samples: CoinSample[] = [];
    try { samples = readCoinHistory(this.store.db, binding.cloud_workflow_id!, binding.region, inline); } catch { samples = []; }
    this.history.set(key, { at, samples });
    return samples;
  }

  private regeneratePlan(source: Source, bindings: readonly ImageExecutionBinding[], ready: (b: ImageExecutionBinding) => boolean, why: (b: ImageExecutionBinding) => string, coins: (b: ImageExecutionBinding) => number | null): Plan {
    if (!source.image) return this.no('regenerate_2k', 'NOT_IMAGE');
    if (!source.size) return this.no('regenerate_2k', 'SIZE_UNKNOWN');
    if (isImage2K(source.size.width, source.size.height)) return this.no('regenerate_2k', 'ALREADY_2K');
    const origin = source.origin, params = origin?.params;
    // Only a text-to-image output of the image workspace can be repeated: no source image, no region or local edit, and a generation binding
    // (`workbench_source_port` is only the port the binding declares for a source image; it says nothing about this run).
    if (!origin || !params || params.workbench_candidate !== true || params.workbench_source != null || params.workbench_region_edit != null || params.workbench_public_local_edit != null)
      return this.no('regenerate_2k', 'NOT_GENERATED');
    const original = bindings.find(binding => binding.binding_id === String(params.workbench_binding));
    if (!original) return this.no('regenerate_2k', 'NO_BINDING', '生成这张图的绑定已不在当前配置里，不能按原样重新生成。');
    if (original.mode !== 'generate') return this.no('regenerate_2k', 'NOT_GENERATED');
    const overrides = isRecord(params.instance_overrides) ? params.instance_overrides : {};
    const seed = original.seed_port ? overrides[original.seed_port] : undefined;
    if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > SEED_MAX) return this.no('regenerate_2k', 'NO_SEED');
    const promptPort = typeof params.workbench_prompt_port === 'string' ? params.workbench_prompt_port : original.prompt_port;
    const prompt = promptPort && typeof overrides[promptPort] === 'string' ? overrides[promptPort] as string : typeof params.workbench_prompt === 'string' ? params.workbench_prompt : '';
    if (!prompt.trim()) return this.no('regenerate_2k', 'NOT_GENERATED');
    const aspect = ImageAspect.safeParse(params.workbench_aspect).data ?? frameOf(source.size);
    if (!aspect) return this.no('regenerate_2k', 'SIZE_UNKNOWN', `这张图是 ${source.size.width}×${source.size.height}，不属于 9:16、16:9、1:1 任一画幅。`);
    const supports = (binding: ImageExecutionBinding) => Boolean(binding.size_ports && binding.seed_port && bindingAspects(binding).aspects.includes(aspect));
    if (!supports(original)) return this.no('regenerate_2k', 'NO_BINDING', `生成这张图的绑定没有 ${aspect} 的宽高端口或随机种子端口，不能指定 2K。`);
    // The same binding first; the same model on the other site only stands in when the original is not ready.
    // The same model on another place: a cloud-made image never falls over to a local binding (as before); a locally made one falls back to the cloud sites in site order.
    const siblings = bindings.filter(binding => binding.binding_id !== original.binding_id && binding.mode === 'generate' && binding.region !== original.region && (original.region === 'local' || binding.region !== 'local') && modelKey(binding) === modelKey(original) && supports(binding)).sort(bySite);
    const order = [original, ...siblings].filter(ready);
    if (!order.length) return this.no('regenerate_2k', 'NO_BINDING', `生成这张图的绑定还没有就绪：${why(original)}`.slice(0, 300));
    const first = order[0]!, size = { ...IMAGE_2K_SIZES[aspect] };
    return {
      option: { action: 'regenerate_2k', available: true, reason_code: null, reason: null, output_size: size, estimate_coins: this.estimate2k(first, aspect, size, coins(first)), binding_id: first.binding_id, model_label: this.label(first) },
      run: { bindings: order, aspect, prompt, seed, size,
        reason: (binding, index) => binding.binding_id === original.binding_id ? `沿用原图的绑定 ${binding.binding_id}（同提示词、同种子）` : `${index === 0 ? '原绑定未就绪' : '原站点被明确拒绝'}，改用同模型的${siteName(binding.region)}绑定 ${binding.binding_id}（同提示词、同种子）` },
    };
  }
}
