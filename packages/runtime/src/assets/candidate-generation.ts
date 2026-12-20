import { GraphService } from '../graph-service.ts';
import { WorkflowService } from '../workflows/workflow-service.ts';
import { prepareGenerationCopies } from '../execution/generation-copies.ts';
import { randomInt, randomUUID } from 'node:crypto';
import { GenerateSingerCandidatesInput, SingerCandidateGeneration, SINGER_CANDIDATE_SIZES, PlatformError, type ImageSize, type SingerVariation, type SingerCandidatePromptRecipe } from '@acp/contract';
import type { Store } from '../db.ts';
import type { ImageWorkspaceService } from '../features/image/workspace-service.ts';
import type { GraphJobService } from '../graph-job-service.ts';
import type { AssetCategory, SingerCandidateSet, SingerVoice, CandidateTag } from '@acp/contract';
import { ASSET_GENERATION_CONFIG } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { singerVariationPlan } from './singer-variation-plan.ts';
import { IMAGE_WORK_CAP } from '@acp/contract/image';
import { compileCandidatePromptRecipe } from './candidate-prompts.ts';
import type { SingerAppearanceGuideRunner } from './candidate-appearance-guide.ts';
import { readCandidateImages } from './candidate-appearance-guide.ts';
import { castingText, YOUNG_ADULT_DEFAULT, CANDIDATE_MEDIUMS, compileCandidateStyle, realSkinEnhancePrompt } from './candidate-style.ts';
import { castingIsReplaced, composeEnhancePrompt, enhanceLabel, enhanceNote, fragmentOf, framingIsReplaced, hasRealism, mediumPreset, mediumRotationReplaced, postPassPresets, styleBatchPresets, styleLines, styleNote, variantTags, type StyleSnapshot } from './style-presets/compose.ts';
import { legacyRealismSnapshot } from './style-presets/catalog.ts';
import { defaultStylePresetService, type StylePresetService } from './style-presets/service.ts';
import type { RuntimeService } from '../store.ts';
import type { CandidatePreferenceInput } from '@acp/contract';
/** Bindings with a real successful run behind them: an inline binding saved as pending (no qualifying run yet) is never chosen by attributes. */
const qualifiedBindings = <T extends { qualification?: { external_task_id: string | null } }>(bindings: readonly T[]): T[] => bindings.filter(binding => binding.qualification?.external_task_id !== null);

type Slot = { copies_per_prompt?: number; copies_expanded?: boolean; label: string; prompt: string; seed: number; realism?: boolean; enhance_binding_id?: string; enhance_slot_binding_id?: string; enhance_failed?: string; enhance_project_id?: string; enhance_source_id?: string; enhance_node_id?: string; tags?: CandidateTag[]; style?: StyleSnapshot; binding_id?: string; node_id?: string; project_id?: string; variations?: SingerVariation[]; size?: ImageSize; output_purpose?: 'debug' | 'user'; creative_mode?: 'style'; reference_selection?: CandidatePreferenceInput; reference_images?: Array<{ material_id: string; sha256: string }>; preference_features?: CandidateTag[]; guidance_note?: string };
type Row = SingerCandidateGeneration & { subject_id: string; request_sha256: string; project_id: string | null; previous_set_id: string | null; plan_json: string };
const active = (status: string) => status === 'preparing' || status === 'running';
/** The presets of a batch: its frozen snapshot, or for a batch written before the preset library existed with only the `realism` flag, 真人质感 alone (same texts as ever). */
const styleOf = (plan: Slot[]): StyleSnapshot | undefined => plan[0]?.style ?? (plan[0]?.realism ? legacyRealismSnapshot(plan.length) : undefined);
const CANDIDATE_TAG_MAX = 6;
const totalOf = (plan: Slot[]) => plan.length * (plan[0]?.copies_expanded ? 1 : plan[0]?.copies_per_prompt ?? 1);
export type GenerationTable = 'singer_candidate_generations' | 'asset_candidate_generations';
export interface CandidateOwner {
  get(id: string): { name: string; voice?: SingerVoice; category?: AssetCategory; candidate_set: SingerCandidateSet | null; image_confirmation: unknown; generation?: SingerCandidateGeneration | null };
  registerCandidates(id: string, input: unknown): unknown;
}
export function candidateGeneration(store: Store, subjectId: string, table: GenerationTable = 'singer_candidate_generations'): SingerCandidateGeneration | null {
  if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return null;
  const row = store.db.prepare(`SELECT * FROM ${table} WHERE subject_id=? ORDER BY rowid DESC LIMIT 1`).get(subjectId);
  const plan: Slot[] = row ? JSON.parse(String(row.plan_json)) : [];
  const enhanceJob = (slot: Slot) => slot.enhance_project_id && slot.enhance_node_id
    ? store.db.prepare("SELECT status,outputs_json FROM graph_jobs WHERE project_id=? AND node_id=?").get(slot.enhance_project_id, slot.enhance_node_id) : undefined;
  const assignments = plan.flatMap(slot => {
    const projectId = slot.project_id ?? (typeof row?.project_id === 'string' ? row.project_id : undefined);
    if (!slot.node_id || !projectId) return [];
    const job = store.db.prepare("SELECT outputs_json FROM graph_jobs WHERE project_id=? AND node_id=? AND status='succeeded'").get(projectId, slot.node_id);
    const enhanced = enhanceJob(slot);
    // 真人质感: the registered candidate is the enhanced image when its pass succeeded, else the original.
    const material = (enhanced?.status === 'succeeded' ? JSON.parse(String(enhanced.outputs_json)).image : undefined) ?? (job ? JSON.parse(String(job.outputs_json)).image : undefined);
    // shortcut: legacy labels only prove two untruncated choices, use stored tags for new batches.
    const legacyStyle = plan[0]?.variations === undefined ? /^(写实 · 清透|半写实 · 灵动|动漫 · 清新|3D · 温柔)(?: \d+)?$/.exec(slot.label)?.[1] : undefined;
    const tags = slot.tags ?? (legacyStyle ? [{ dimension: '画风', value: legacyStyle }] : plan[0]?.variations?.slice(0, 2).flatMap((dimension, index) => {
      const value = slot.label.split(' · ')[index + 1];
      return value && dimension.values.includes(value) ? [{ dimension: dimension.dimension, value }] : [];
    }) ?? []);
    return material ? [{ material_id: material, tags }] : [];
  });
  const enhancement = plan[0]?.enhance_binding_id ? { completed: plan.filter(slot => slot.enhance_failed || ['succeeded', 'failed', 'canceled'].includes(String(enhanceJob(slot)?.status))).length,
    enhanced: plan.filter(slot => enhanceJob(slot)?.status === 'succeeded').length, total: totalOf(plan) } : undefined;
  return row ? SingerCandidateGeneration.parse({ generation_id: row.generation_id, status: row.status, completed: row.completed, total: totalOf(plan), copies_per_prompt: plan[0]?.copies_per_prompt, candidate_tags: assignments, enhancement,
    appearance_brief: row.appearance_brief, aspect: row.aspect, output_purpose: plan[0]?.output_purpose, realism: plan[0]?.realism, style_presets: plan[0]?.style ? styleBatchPresets(plan[0].style) : undefined, creative_mode: plan[0]?.creative_mode, reference_selection: plan[0]?.reference_selection, preference_features: plan[0]?.preference_features, guidance_note: plan[0]?.guidance_note, variations: plan[0]?.variations, error: row.error, created_at: row.created_at }) : null;
}
export function assetCandidatePlan(brief: string, voice: SingerVoice | undefined, batch: string, count = 4, variations?: SingerVariation[], recipe?: SingerCandidatePromptRecipe, category: AssetCategory = 'person', realism = false, style?: StyleSnapshot): Slot[] {
  const config = ASSET_GENERATION_CONFIG[category], person = category === 'person';
  // 风格预设: a frozen snapshot, or the legacy 真人质感 switch (people only) standing for the 真人质感 preset alone.
  const snapshot = style ?? (person && realism ? legacyRealismSnapshot(count) : undefined), pinned = mediumPreset(snapshot);
  const identities = ['soft oval face, narrow almond eyes, straight brows, delicate short nose', 'gently angular face, wider-set eyes, arched brows, defined straight nose',
    'round face with full cheeks, rounder eyes, short rounded nose, fuller lips', 'long oval face, smaller hooded eyes, longer straight nose, defined upper lip',
    'diamond-shaped face, subtle high cheekbones, narrow eyes, gently aquiline nose', 'heart-shaped face, wide forehead and tapered jaw, upturned eyes, small nose',
    'soft square face, broader jaw, open eyes, soft broad-based nose, defined cupid bow', 'softly tapered jaw, full cheeks, downturned almond eyes, low soft nose bridge, full lower lip',
    'oblong face, softly rounded chin, deep-set eyes, narrow straight nose, thin upper lip', 'rounded heart-shaped face, gentle cheekbones, monolid eyes, small upturned nose, bow-shaped lips'];
  // A medium preset, or 真人质感 (every candidate is a photograph), ends the multi-style rotation: it would put real skin on anime and 3D renders.
  const styles = mediumRotationReplaced(snapshot) ? [0] : count === 2 ? [0, 2] : count === 3 ? [0, 2, 3] : [0, 1, 2, 3];
  const seed = randomInt(0, 2 ** 32);
  const combinations = singerVariationPlan(variations ?? [], count);
  const faces = singerVariationPlan([{ dimension: '脸型与五官', values: identities }], count);
  const explicitFaces = variations?.some(item => /脸型|五官|面部结构|相貌|长相/.test(item.dimension));
  return Array.from({ length: count }, (_, index) => {
    const [rotationLabel, personMedium, otherMedium] = CANDIDATE_MEDIUMS[styles[index % styles.length]!]!;
    const label = pinned ? pinned.definition.name : rotationLabel, medium = pinned ? fragmentOf(pinned.definition, category).en : person ? personMedium : otherMedium;
    // Only the old rotation writes its own "Render medium" line; the shared-look branch (variations: []) needs the medium preset's line like every other branch.
    const accents = styleLines(snapshot, index, 'en', category, { skipMedium: variations === undefined }), accentsWithMedium = styleLines(snapshot, index, 'en', category);
    const tagged = (base: CandidateTag[]) => [...base, ...variantTags(snapshot, index).filter(tag => !base.some(item => item.dimension === tag.dimension))].slice(0, CANDIDATE_TAG_MAX);
    const choices = combinations[index]!;
    const variationText = variations?.map((dimension, i) => `${dimension.dimension}：${choices![i]}`).join('；');
    return { label: variations === undefined ? count > 4 ? `${label} ${Math.floor(index / 4) + 1}` : label! : `候选 ${index + 1}${variationText ? ` · ${choices.slice(0, 2).map(value => value.length > 22 ? value.slice(0, 21) + '…' : value).join(' · ')}` : ''}`.slice(0, 80),
      tags: tagged(variations === undefined ? [{ dimension: '画风', value: label! }] : variations.map((dimension, i) => ({ dimension: dimension.dimension, value: choices[i]! }))),
      ...(index === 0 && variations !== undefined ? { variations } : {}), seed: (seed + index * 2654435761) >>> 0, prompt: recipe ? [
        `Create ${config.subject}${framingIsReplaced(snapshot) ? '' : `, ${recipe.framing}`}.`,
        ...variations!.map((dimension, d) => recipe.dimensions.find(item => item.dimension === dimension.dimension)!.options.find(option => option.source === choices[d])!.prompt),
        recipe.fixed,
        person ? YOUNG_ADULT_DEFAULT : '',
        ...accentsWithMedium,
        `${framingIsReplaced(snapshot) ? '' : `${recipe.framing}. `}Clear readable details, no text, no watermark, no collage.`,
      ].filter(Boolean).join('\n') : [
    `Create ${config.subject}${framingIsReplaced(snapshot) ? '' : `, ${config.framing}`}.`,
    `共同特征（所选差异维度的旧描述仅作基准；其余明确要求必须保留）：${brief}`,
    voice ? `音乐题材与音色：${voice.style_tags.join('、')}；${voice.timbre}。形象应符合这一题材。` : '',
    person ? `${YOUNG_ADULT_DEFAULT} Natural, appealing, contemporary styling.` : '',
    person ? `Independent casting identity ${batch.slice(-12)}-${index + 1}: ${explicitFaces ? `use the explicitly assigned facial features below; compatible unspecified detail cues: ${faces[index]![0]!.split(', ').filter(detail => !/face|jaw|cheek|forehead/.test(detail)).join(', ')}` : faces[index]![0]}. Vary facial geometry, eye shape, brow and nose proportions only where unspecified in the shared brief; preserve explicitly fixed physical traits. Cast a distinctly different original person, never reuse a common face with another outfit, angle or expression.` : `Independent asset design ${batch.slice(-12)}-${index + 1}. Preserve the specified shared traits.`,
    variations === undefined ? `Render medium for THIS candidate: ${medium}. The user's physical features stay fixed across media; any photography wording in the shared brief does not override this candidate's medium.`
      : variationText ? `本张已获用户允许的差异：${variationText}。这些维度必须采用本张取值，明确覆盖共同描述中的同类要求；不能退回共同描述中同类属性的旧取值，不能混入其他候选的取值。其余共同特征必须保留。未列出的属性按共同描述，不擅自改变。`
        : person ? (pinned ? '按共同描述保持发型、服装、气质等设定，画风按下方所选的风格预设。仅在未指定的面部细节中区分原创人物。' : '按共同描述保持画风、发型、服装、气质等设定。仅在未指定的面部细节中区分原创人物，不擅自切换画风。')
          : pinned ? '按共同描述保持全部明确特征，画风按下方所选的风格预设，不擅自改变未选中的维度。' : '按共同描述保持全部明确特征，不擅自改变未选中的维度。',
    ...accents,
    'Clear readable details, no text, no watermark, no collage.',
  ].filter(Boolean).join('\n') }; });
}

/** Durable batch intent; existing graph jobs own all execution and recovery. A partial batch never replaces the user's candidates. */
export class CandidateGenerationService {
  private readonly unsubscribe: () => void;
  private readonly pending = new Set<Promise<void>>();
  private readonly enhancing = new Set<string>();
  private closing = false;
  constructor(private readonly store: Store, private readonly owners: CandidateOwner,
    private readonly images: ImageWorkspaceService, private readonly jobs: GraphJobService, private readonly promptRunner?: SingerAppearanceGuideRunner, private readonly table: GenerationTable = 'singer_candidate_generations', private readonly runtime?: RuntimeService, private readonly presets: StylePresetService = defaultStylePresetService()) {
    this.unsubscribe = jobs.subscribe(job => {
      const rows = this.store.db.prepare(`SELECT generation_id FROM ${this.table} WHERE status='running'
        AND (project_id=? OR EXISTS (SELECT 1 FROM json_each(plan_json) WHERE json_extract(value,'$.project_id')=? OR json_extract(value,'$.enhance_project_id')=?))`).all(job.project_id, job.project_id, job.project_id);
      for (const row of rows) this.reconcile(String(row.generation_id));
    });
    for (const row of this.store.db.prepare(`SELECT generation_id FROM ${this.table} WHERE status IN ('preparing','running')`).all()) {
      // A stopped preparation is never blindly resubmitted: some jobs may already have reached the provider.
      this.store.db.prepare(`UPDATE ${this.table} SET status='running',error=COALESCE(error,?) WHERE generation_id=? AND status='preparing'`)
        .run('准备过程被中断；保留已有任务与原候选，不自动重投。', String(row.generation_id));
      this.reconcile(String(row.generation_id));
    }
  }
  private row(id: string): Row { return this.store.db.prepare(`SELECT * FROM ${this.table} WHERE generation_id=?`).get(id) as unknown as Row; }
  start(subjectId: string, raw: unknown): SingerCandidateGeneration {
    const input = GenerateSingerCandidatesInput.parse(raw), digest = snapshotHash(input), singer = this.owners.get(subjectId);
    if (!Number.isSafeInteger(input.count * (input.copies_per_prompt ?? 1))) throw new PlatformError('VALIDATION_FAILED', '设计数量与生成份数的乘积过大', '减少生成数量。', 422);
    const previous = this.store.db.prepare(`SELECT generation_id,request_sha256 FROM ${this.table} WHERE subject_id=? AND request_key=?`).get(subjectId, input.idempotency_key);
    if (previous) {
      const { count, ...legacyInput } = input;
      if (previous.request_sha256 !== digest && !(count === 4 && previous.request_sha256 === snapshotHash(legacyInput))) throw new PlatformError('GRAPH_CONFLICT', '同一换批请求的内容已变化', '保留原请求键查询结果；新的换批使用新请求键。', 409);
      const row = this.row(String(previous.generation_id)), plan: Slot[] = JSON.parse(row.plan_json);
      return SingerCandidateGeneration.parse({ ...Object.fromEntries(Object.entries(row).filter(([key]) => ['generation_id','status','completed','appearance_brief','aspect','error','created_at'].includes(key))), total: totalOf(plan), copies_per_prompt: plan[0]?.copies_per_prompt, output_purpose: plan[0]?.output_purpose, realism: plan[0]?.realism, style_presets: plan[0]?.style ? styleBatchPresets(plan[0].style) : undefined, variations: plan[0]?.variations, creative_mode: plan[0]?.creative_mode, reference_selection: plan[0]?.reference_selection, preference_features: plan[0]?.preference_features, guidance_note: plan[0]?.guidance_note });
    }
    if (singer.image_confirmation) throw new PlatformError('GRAPH_CONFLICT', '这项资产已经选定形象', '保留已确认的形象与资产资料。', 409);
    if (singer.generation && active(singer.generation.status)) throw new PlatformError('GRAPH_CONFLICT', '已有一批候选正在生成', '等待当前批次完成，不要重复提交。', 409);
    if (input.reference_selection && input.creative_mode !== 'style') throw new PlatformError('VALIDATION_FAILED', '参考图收敛需要整体风格生成模式', '使用整体风格模式后重新选择图片。', 422);
    if (!input.creative_mode && (input.preference_features !== undefined || input.guidance_note !== undefined)) throw new PlatformError('VALIDATION_FAILED', '偏好预设需要整体风格生成模式', '使用整体风格模式后重新生成。', 422);
    // 风格预设: stacking rules, category limits (the old 真人质感 refusal is the same check) and the frozen snapshot; a conflict is refused here, before anything is prepared or paid.
    const style = this.presets.freeze({ category: singer.category ?? 'person', count: input.count, mode: input.creative_mode ? 'style' : input.variations?.length ? 'variations' : 'rotation', reference: Boolean(input.reference_selection),
      style_presets: input.style_presets, realism: input.realism, appearance_brief: input.appearance_brief, guidance_note: input.guidance_note, ...(input.variations ? { variation_dimensions: input.variations.map(item => item.dimension) } : {}) });
    if (input.creative_mode && input.variations !== undefined) throw new PlatformError('VALIDATION_FAILED', '整体设计不使用差分组合', '保留风格方向与所选图片，移除差分选项。', 422);
    if (input.creative_mode && !this.promptRunner) throw new PlatformError('ADAPTER_UNAVAILABLE', '整体设计模型暂不可用', '检查 Agent 设置中的模型与网关；尚未提交生图。', 503);
    const referenceImages = input.reference_selection ? readCandidateImages(singer.candidate_set, input.reference_selection, id => {
      if (!this.runtime) throw new PlatformError('ADAPTER_UNAVAILABLE', '参考图片读取暂不可用', '检查图片服务连接。', 503);
      return this.runtime.readMaterialV2Bytes(id);
    }) : undefined;
    // Every batch, the continuation from liked images too, is Krea 2 text-to-image with its own seeds (user 2026-11-09): the liked images only steer the designer's text.
    // Editing the liked image itself kept the same face and, with 真人质感, stacked a second skin pass on an already enhanced photo until it broke up into noise.
    const configured = qualifiedBindings(this.images.configuredBindings()).filter(b => b.mode === 'generate' && b.seed_port && b.logical_workflow_id === 'krea2_turbo_t2i_i2i'
      && Object.values(b.saved_api_graph ?? {}).some(n => /UNETLoader|CheckpointLoader/.test(n.class_type)
        && Object.values(n.inputs).some(value => typeof value === 'string' && /krea2.*turbo/i.test(value))))
      .sort((a, b) => Number(b.region === 'international') - Number(a.region === 'international'));
    const bindings = configured.filter((binding, index) => configured.findIndex(item => item.region === binding.region) === index);
    if (!bindings.length) throw new PlatformError('ADAPTER_UNAVAILABLE', 'Krea 2 文生图尚未配置并核验', '检查对应图片工作流；不会自动改用其他模型。', 503);
    if (input.variations?.length && !this.promptRunner) throw new PlatformError('ADAPTER_UNAVAILABLE', '整理候选差分的文本模型暂不可用', '请检查 AI 润色所用的文本模型连接；不会提交相互冲突的图片提示词。', 503);
    const id = `${this.table === 'singer_candidate_generations' ? 'singergen' : 'assetgen'}_${randomUUID()}`, plan = assetCandidatePlan(input.appearance_brief, singer.voice, id, input.count, input.variations, undefined, singer.category, hasRealism(style), style);
    // Freeze the new default; historical batches retain their original size and replay semantics.
    plan[0]!.size = SINGER_CANDIDATE_SIZES[input.aspect];
    if ((input.copies_per_prompt ?? 1) > 1) plan[0]!.copies_per_prompt = input.copies_per_prompt;
    if (input.creative_mode) plan[0]!.creative_mode = input.creative_mode;
    plan[0]!.preference_features = input.preference_features;
    plan[0]!.guidance_note = input.guidance_note;
    if (style) plan[0]!.style = style;
    if (hasRealism(style)) plan[0]!.realism = true;
    if (style?.post) {
      // The post-pass of the selected presets (真人质感, and since round 4 the marks 美人痣, 泪痣, 面部亮片): every finished candidate gets ONE Qwen edit however many presets
      // carry one, e.g. real skin (pores, a small mole, faint freckles) and the placed marks, without changing the person.
      const enhancer = qualifiedBindings(this.images.configuredBindings()).filter(b => b.mode === 'edit' && b.logical_workflow_id === 'qwen_edit_basic')
        .sort((a, b) => Number(b.region === 'international') - Number(a.region === 'international'))[0];
      if (!enhancer || !this.runtime) {
        const posts = postPassPresets(style), names = posts.map(item => item.definition.name).join('、');
        throw new PlatformError('ADAPTER_UNAVAILABLE', posts.length === 1 && hasRealism(style) ? '真人质感的质感增强（千问图片编辑）尚未配置并核验' : `${names}需要在生成后做图片编辑（千问图片编辑），尚未配置并核验`, '检查千问单图编辑工作流；尚未提交生图。', 503);
      }
      plan[0]!.enhance_binding_id = enhancer.binding_id;
    }
    if (input.reference_selection) { plan[0]!.reference_selection = input.reference_selection; plan[0]!.reference_images = referenceImages!.map(({ material_id, sha256 }) => ({ material_id, sha256 })); }
    if (input.output_purpose) plan[0]!.output_purpose = input.output_purpose;
    const load = this.jobs.cloudQueueLoad(), existingJob = this.store.db.prepare('SELECT 1 FROM graph_jobs WHERE project_id=? AND node_id=?');
    // Count frozen slots still being prepared, before they become queue jobs.
    for (const table of ['singer_candidate_generations', 'asset_candidate_generations']) {
      if (!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      for (const row of this.store.db.prepare(`SELECT project_id,plan_json FROM ${table} WHERE status IN ('preparing','running')`).all()) {
        for (const slot of JSON.parse(String(row.plan_json)) as Slot[]) {
          const binding = bindings.find(item => item.binding_id === slot.binding_id);
          if (binding && !(slot.node_id && existingJob.get(slot.project_id ?? row.project_id ?? '', slot.node_id))) load.set(binding.region, (load.get(binding.region) ?? 0) + 1);
        }
      }
    }
    for (const slot of plan) {
      const binding = bindings.reduce((best, item) => (load.get(item.region) ?? 0) < (load.get(best.region) ?? 0) ? item : best);
      slot.binding_id = binding.binding_id; load.set(binding.region, (load.get(binding.region) ?? 0) + 1);
    }
    this.store.db.prepare(`INSERT INTO ${this.table}
      (generation_id,subject_id,request_key,request_sha256,appearance_brief,aspect,previous_set_id,plan_json,status,created_at) VALUES (?,?,?,?,?,?,?,?,'preparing',?)`)
      .run(id, subjectId, input.idempotency_key, digest, input.appearance_brief, input.aspect, singer.candidate_set?.set_id ?? null, JSON.stringify(plan), new Date().toISOString());
    const work = this.execute(id, bindings[0]!.binding_id).finally(() => this.pending.delete(work));
    this.pending.add(work);
    return candidateGeneration(this.store, subjectId, this.table)!;
  }
  private async execute(id: string, bindingId: string): Promise<void> {
    const row = this.row(id);
    let plan: Slot[] = JSON.parse(row.plan_json);
    try {
      const owner = this.owners.get(row.subject_id), first = plan[0]!, snapshot = styleOf(plan);
      const readReferences = () => first.reference_selection ? readCandidateImages(this.owners.get(row.subject_id).candidate_set, first.reference_selection, id => this.runtime!.readMaterialV2Bytes(id)) : undefined;
      if (first.creative_mode) {
        const references = readReferences();
        if (references && snapshotHash(references.map(({ material_id, sha256 }) => ({ material_id, sha256 }))) !== snapshotHash(first.reference_images)) throw new Error('参考图版本已变化，尚未提交生图。');
        const previousDesigns: Array<{ direction: string; prompt: string }> = [];
        for (let offset = 0; offset < plan.length; offset += IMAGE_WORK_CAP) {
          const designs = await compileCandidateStyle(row.appearance_brief, owner.category ?? 'person', offset, Math.min(IMAGE_WORK_CAP, plan.length - offset), this.promptRunner!, row.subject_id, references, previousDesigns, { preference_features: first.preference_features, guidance_note: first.guidance_note, realism: first.realism }, snapshot);
          previousDesigns.push(...designs);
          // The writer's draft, then the casting text (unless a preset replaces it), then what the presets add in registry order, then the closing line.
          designs.forEach((design, i) => { const slot = plan[offset + i]!, category = owner.category ?? 'person'; slot.prompt = [design.prompt,
            category === 'person' ? YOUNG_ADULT_DEFAULT : '',
            category === 'person' && !castingIsReplaced(snapshot) ? castingText(false, false) : '', ...styleLines(snapshot, offset + i, 'en', category), 'One complete coherent subject, no text, watermark or collage.'].filter(Boolean).join(' ');
            slot.label = `候选 ${offset + i + 1} · ${design.direction}`.slice(0, 80); slot.tags = [{ dimension: '整体方向', value: design.direction }, ...variantTags(snapshot, offset + i)].slice(0, CANDIDATE_TAG_MAX); });
        }
      } else if (plan[0]?.variations?.length) {
        const owner = this.owners.get(row.subject_id), voice = owner.voice, variations = plan[0].variations;
        const recipe = await compileCandidatePromptRecipe(row.subject_id, row.appearance_brief, voice, variations, this.promptRunner!, owner.category);
        const previous = plan, rebuilt = assetCandidatePlan(row.appearance_brief, voice, id, plan.length, variations, recipe, owner.category, previous[0]?.realism === true, snapshot);
        // Merge by position instead of replacing the plan: the batch-level and slot-level fields frozen at start (enhance_binding_id, style, realism, output_purpose, size, binding_id ...)
        // stay, only the recipe-built text, label, tags and seed are new. (Replacing the plan used to drop enhance_binding_id, so 真人质感 + variations silently skipped its skin pass.)
        plan = rebuilt.map((slot, index) => ({ ...previous[index]!, label: slot.label, tags: slot.tags, seed: slot.seed, prompt: slot.prompt, ...(index === 0 ? { variations: slot.variations } : {}), binding_id: previous[index]!.binding_id ?? bindingId }));
        plan[0]!.size ??= SINGER_CANDIDATE_SIZES[row.aspect];
        this.store.db.prepare(`UPDATE ${this.table} SET plan_json=? WHERE generation_id=?`).run(JSON.stringify(plan), id);
      }
      let projectId = '';
      const copies = first.copies_per_prompt ?? 1;
      if (copies > 1) {
        const expanded: Slot[] = [], perWork = Math.floor(IMAGE_WORK_CAP / copies);
        for (const [index, slot] of plan.entries()) {
          if (index % perWork === 0) {
            projectId = this.images.create({ name: this.owners.get(row.subject_id).name + ' · 同提示词候选 ' + (Math.floor(index / perWork) + 1), idempotency_key: id + ':copy-group:' + Math.floor(index / perWork) }).project_id;
            if (first.output_purpose === 'debug') this.store.db.prepare("INSERT OR IGNORE INTO generated_output_project_policies VALUES (?,'debug')").run(projectId);
            if (index === 0) this.store.db.prepare(`UPDATE ${this.table} SET project_id=? WHERE generation_id=?`).run(projectId, id);
          }
          const prepared = await this.images.prepare(projectId, { binding_id: slot.binding_id ?? bindingId, prompt: slot.prompt, seed: slot.seed, aspect: row.aspect, size: first.size ?? SINGER_CANDIDATE_SIZES[row.aspect], idempotency_key: id + ':design:' + index });
          const batch = await prepareGenerationCopies(new GraphService(this.store), new WorkflowService(this.store), projectId, prepared.node_id, { count: copies, idempotency_key: id + ':design-copies:' + index });
          for (const [copyIndex, copy] of batch.copies.entries()) expanded.push({ ...slot, node_id: copy.node_id, project_id: projectId, seed: copy.seed, copies_expanded: true, label: (slot.label + ' · ' + (copyIndex + 1) + '/' + copies).slice(0, 80) });
        }
        plan = expanded;
      } else for (const [index, slot] of plan.entries()) {
        if (index % IMAGE_WORK_CAP === 0) {
          const group = Math.floor(index / IMAGE_WORK_CAP);
          projectId = this.images.create({ name: `${this.owners.get(row.subject_id).name} · 候选形象${plan.length > IMAGE_WORK_CAP ? ` ${group + 1}` : ''}`, idempotency_key: group === 0 ? id : `${id}:group:${group}` }).project_id;
          if (plan[0]?.output_purpose === 'debug') this.store.db.prepare("INSERT OR IGNORE INTO generated_output_project_policies VALUES (?,'debug')").run(projectId);
          if (index === 0) this.store.db.prepare(`UPDATE ${this.table} SET project_id=? WHERE generation_id=?`).run(projectId, id);
        }
        slot.project_id = projectId;
        const prepared = await this.images.prepare(projectId, { binding_id: slot.binding_id ?? bindingId, prompt: slot.prompt, seed: slot.seed, aspect: row.aspect, size: plan[0]?.size ?? SINGER_CANDIDATE_SIZES[row.aspect], idempotency_key: `${id}:${index}` });
        slot.node_id = prepared.node_id;
      }
      const currentReferences = readReferences();
      if (currentReferences && snapshotHash(currentReferences.map(({ material_id, sha256 }) => ({ material_id, sha256 }))) !== snapshotHash(first.reference_images)) throw new Error('参考图版本已变化，尚未提交生图。');
      // Prepare and qualify the entire batch before any paid submission.
      this.store.db.prepare(`UPDATE ${this.table} SET plan_json=? WHERE generation_id=?`).run(JSON.stringify(plan), id);
      for (const [index, slot] of plan.entries()) {
        if (this.closing) throw new Error('服务正在停止；保留已提交任务，不自动重投。');
        await this.jobs.submit(slot.project_id!, slot.node_id!, `${id}:${index}`);
      }
    } catch (error) {
      this.store.db.prepare(`UPDATE ${this.table} SET error=? WHERE generation_id=?`).run(error instanceof Error ? error.message : '候选生成失败', id);
    } finally {
      this.store.db.prepare(`UPDATE ${this.table} SET status='running' WHERE generation_id=?`).run(id);
      this.reconcile(id);
    }
  }
  private reconcile(id: string): void {
    const row = this.row(id);
    if (!row || row.status !== 'running') return;
    const plan: Slot[] = JSON.parse(row.plan_json);
    const projectIds = new Set([row.project_id, ...plan.flatMap(slot => [slot.project_id, slot.enhance_project_id])].filter((id): id is string => Boolean(id)));
    const jobs = [...projectIds].flatMap(projectId => this.jobs.listProject(projectId)), byNode = new Map(jobs.map(job => [`${job.project_id}:${job.node_id}`, job]));
    const baseJob = (slot: Slot) => byNode.get(`${slot.project_id ?? row.project_id}:${slot.node_id}`);
    const enhanceJob = (slot: Slot) => slot.enhance_project_id && slot.enhance_node_id ? byNode.get(`${slot.enhance_project_id}:${slot.enhance_node_id}`) : undefined;
    const completed = plan.filter(slot => baseJob(slot)?.status === 'succeeded').length;
    this.store.db.prepare(`UPDATE ${this.table} SET completed=? WHERE generation_id=?`).run(completed, id);
    if (this.enhancing.has(id)) return;
    // 真人质感: once every candidate exists, run the skin pass (also a pass left unsubmitted by a restart, while others still run); the batch is registered only after it.
    if (completed === plan.length && plan[0]?.enhance_binding_id && plan.some(slot => !slot.enhance_failed && !enhanceJob(slot))) { this.launchEnhance(id); return; }
    if (jobs.some(job => ['queued','running','reconciling'].includes(job.status))) return;
    try {
      if (completed !== plan.length) throw new Error(row.error ?? jobs.find(job => job.error)?.error?.message ?? '本批次没有全部成功，原候选已保留。');
      if (plan[0]?.output_purpose === 'debug') {
        this.store.db.prepare(`UPDATE ${this.table} SET status='succeeded',error=NULL WHERE generation_id=?`).run(id);
        return; // Debug batches never replace a user's current candidate set (their outputs are ordinary 7-day outputs, user 2026-11-08).
      }
      this.store.transaction(() => {
        const singer = this.owners.get(row.subject_id);
        if (singer.image_confirmation || (singer.candidate_set?.set_id ?? null) !== row.previous_set_id) throw new Error('候选集或人工选择已变化；本批次产物保留在图片作品中，不覆盖当前形象。');
        const candidates = plan.map(slot => {
          const job = baseJob(slot)!, enhanced = enhanceJob(slot);
          if (!job.outputs.image) throw new Error('生成任务缺少图片产物，原候选已保留。');
          // A failed skin pass keeps the original image: the paid candidate is never lost.
          return { material_id: enhanced?.status === 'succeeded' && enhanced.outputs.image ? enhanced.outputs.image : job.outputs.image, label: slot.label, ...(slot.tags ? { tags: slot.tags } : {}) };
        });
        if (new Set(candidates.map(c => this.store.getMaterialV2(c.material_id)?.sha256)).size !== plan.length) throw new Error('本批次出现重复图片，原候选已保留。');
        const enhancedCount = plan.filter(slot => enhanceJob(slot)?.status === 'succeeded').length;
        this.owners.registerCandidates(row.subject_id, { aspect: row.aspect, prompt_note: `Krea 2 · ${plan.length} 张候选${plan[0]?.variations === undefined ? '，多种画风' : plan[0].variations.length ? '，按所选差分组合' : '，保留共同造型'}${plan[0]?.enhance_binding_id ? `\n${enhanceNote(styleOf(plan), enhancedCount, plan.length)}` : ''}${plan[0]?.style ? `\n${styleNote(plan[0].style)}` : ''}\n共同特征：${row.appearance_brief}${plan[0]?.variations?.length ? `\n均衡组合：${plan[0].variations.map(item => item.dimension).join('、')}` : ''}`, candidates });
        this.store.db.prepare(`UPDATE ${this.table} SET status='succeeded',error=NULL WHERE generation_id=?`).run(id);
      });
    } catch (error) {
      this.store.db.prepare(`UPDATE ${this.table} SET status='failed',error=? WHERE generation_id=?`).run(error instanceof Error ? error.message : '候选登记失败', id);
    }
  }
  private launchEnhance(id: string): void {
    if (this.enhancing.has(id) || this.closing) return;
    this.enhancing.add(id);
    const work = this.enhance(id).finally(() => { this.enhancing.delete(id); this.pending.delete(work); if (!this.closing) this.reconcile(id); });
    this.pending.add(work);
  }
  /**
   * The post-pass (真人质感 and the marks 美人痣, 泪痣, 面部亮片 share ONE edit per candidate). Each step is saved before the next (work, copied source, prepared node, submitted job under a stable key), so a restart resumes
   * without a second paid task. The enhanced images live in their own image work (a work holds at most IMAGE_WORK_CAP images).
   * A slot whose pass cannot be submitted is marked and keeps its original image.
   */
  private async enhance(id: string): Promise<void> {
    const row = this.row(id), plan: Slot[] = JSON.parse(row.plan_json), first = plan[0]!, owner = this.owners.get(row.subject_id), snapshot = styleOf(plan);
    const save = () => this.store.db.prepare(`UPDATE ${this.table} SET plan_json=? WHERE generation_id=?`).run(JSON.stringify(plan), id);
    for (const [index, slot] of plan.entries()) {
      if (this.closing) return;
      if (slot.enhance_failed) continue;
      try {
        if (!slot.enhance_project_id) {
          const group = Math.floor(index / IMAGE_WORK_CAP);
          slot.enhance_project_id = this.images.create({ name: `${owner.name} · ${enhanceLabel(snapshot)}${plan.length > IMAGE_WORK_CAP ? ` ${group + 1}` : ''}`, idempotency_key: `${id}:enhance:${group}` }).project_id;
          if (first.output_purpose === 'debug') this.store.db.prepare("INSERT OR IGNORE INTO generated_output_project_policies VALUES (?,'debug')").run(slot.enhance_project_id);
          save();
        }
        if (!slot.enhance_source_id) {
          const base = this.jobs.listProject(slot.project_id ?? row.project_id!, slot.node_id).find(job => job.status === 'succeeded');
          if (!base?.outputs.image) throw new Error('候选图片缺失，保留原图。');
          slot.enhance_source_id = this.runtime!.cloneMaterialV2(base.outputs.image, slot.enhance_project_id).material_id;
          save();
        }
        if (!slot.enhance_node_id) {
          // Both sites can edit (user 2026-11-09): the pass runs on the site that generated this candidate when that site has the edit, so a batch spread over
          // both sites keeps both sites' slots busy; otherwise the batch's frozen edit binding. The choice is saved before the prepare, so a restart keeps it.
          if (!slot.enhance_slot_binding_id) { slot.enhance_slot_binding_id = this.enhanceBindingFor(slot, first.enhance_binding_id!); save(); }
          slot.enhance_node_id = (await this.images.prepare(slot.enhance_project_id, { binding_id: slot.enhance_slot_binding_id, prompt: snapshot?.post ? composeEnhancePrompt(snapshot, index) : realSkinEnhancePrompt(index),
            source_material_id: slot.enhance_source_id, aspect: row.aspect, idempotency_key: `${id}:enhance:${index}` })).node_id;
          save();
        }
        if (this.closing) return;
        await this.jobs.submit(slot.enhance_project_id, slot.enhance_node_id, `${id}:enhance:${index}`);
      } catch (error) {
        if (this.closing) return;
        slot.enhance_failed = (error instanceof Error ? error.message : `${enhanceLabel(snapshot)}未能提交，保留原图。`).slice(0, 300);
        save();
      }
    }
  }
  /** The Qwen edit binding on the site of the slot's own generation binding, or the batch's frozen one when that site has no ready edit. */
  private enhanceBindingFor(slot: Slot, frozen: string): string {
    const configured = this.images.configuredBindings(), region = configured.find(b => b.binding_id === slot.binding_id)?.region;
    const sameSite = qualifiedBindings(configured).find(b => b.mode === 'edit' && b.logical_workflow_id === 'qwen_edit_basic' && b.region === region);
    return sameSite?.binding_id ?? frozen;
  }
  async close(): Promise<void> { this.closing = true; this.unsubscribe(); await Promise.allSettled(this.pending); }
}
