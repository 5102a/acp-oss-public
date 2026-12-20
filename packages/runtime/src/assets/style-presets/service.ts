import { CustomStylePresetDefinition, describeStyleConflicts, lintStylePreset, PlatformError, REALISM_PRESET_ID, resolveStyleSelection, SaveStyleStackInput, STYLE_DIMENSIONS, StyleDraftInput, StylePresetCopyInput, StylePresetCreateInput,
  StylePresetGetQuery, StylePresetListQuery, StylePresetUpdateInput, StyleResolveInput, StyleStackListQuery, type AssetCategory, type StyleDraftResult, type StyleLintReport, type StylePresetHistory,
  type StylePresetListResponse, type StylePresetProvenance, type StylePresetSummary, type StylePresetView, type StylePresetWriteResult, type StyleResolution, type StyleRule, type StyleStackDeleteResponse,
  type StyleStackListResponse, type StyleStackView } from '@acp/contract';
import type { Store } from '../../db.ts';
import type { SingerAppearanceGuideRunner } from '../candidate-appearance-guide.ts';
import { builtinCatalog, summaryOf, type CatalogRow } from './catalog.ts';
import { assignedVariant, buildStyleSnapshot, definitionSha256, styleLines, type StyleSnapshot } from './compose.ts';
import { CustomStyleStore } from './custom-store.ts';
import { buildDraftPrompt, draftInputDigest, parseDraftReply } from './draft.ts';

export type StylePresetServiceOptions = { store?: Store; runner?: SingerAppearanceGuideRunner | undefined; now?: () => string };
type LintItem = StyleLintReport['errors'][number];

/**
 * 风格预设 service. Phase 1 was the built-in catalog read side; phase 2 adds the custom presets of migration 0081 (create, update with versions, copy, switch off, archive,
 * history), the AI draft and the 常用组合, all on the same road: a custom preset becomes a catalog row, so resolve, freeze and the batch snapshot treat it exactly like a
 * built-in one. `resolve` is the no-side-effect check the page and the agents call before paying; `freeze` is the same check inside a batch start, turning a conflict into a 422
 * and a valid selection into the snapshot the batch keeps.
 */
export class StylePresetService {
  private readonly custom: CustomStyleStore | undefined;
  private readonly now: () => string;
  constructor(private readonly base: ReadonlyMap<string, CatalogRow> = builtinCatalog(), private readonly options: StylePresetServiceOptions = {}) {
    const store = options.store ? new CustomStyleStore(options.store) : undefined;
    this.custom = store?.available() ? store : undefined;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  // ---------------------------------------------------------------------------------------------------------------- the catalog
  /** Built-in presets (with their on/off state) and the custom ones, keyed by id. Rebuilt per call: a few hundred small rows. */
  private catalog(): Map<string, CatalogRow> {
    const out = new Map<string, CatalogRow>(), states = this.custom?.states();
    for (const [id, row] of this.base) out.set(id, states?.get(id)?.disabled ? { ...row, status: 'disabled' } : row);
    if (this.custom) for (const [id, row] of this.custom.customRows(states)) out.set(id, row);
    return out;
  }
  private rules(catalog = this.catalog()): StyleRule[] { return [...catalog.values()].map(summaryOf); }
  private viewOf(row: CatalogRow): StylePresetView { return { ...summaryOf(row), definition: row.definition, definition_sha256: row.definition_sha256 }; }
  private requireCustom(): CustomStyleStore {
    if (!this.custom) throw new PlatformError('ADAPTER_UNAVAILABLE', '风格库的自定义存储还没就绪（需要数据库迁移 0081）', '重启 Runtime 完成迁移后再试；内置预设照常可用。', 503);
    return this.custom;
  }
  private missing(id: string): PlatformError { return new PlatformError('VALIDATION_FAILED', `没有这个风格预设：${id}`, '用 acp style-preset list 查看可用预设。', 404); }

  // ---------------------------------------------------------------------------------------------------------------- read side
  list(raw: unknown = {}): StylePresetListResponse {
    const query = StylePresetListQuery.parse(raw), all = query.include_disabled === 'true';
    const presets = this.rules().filter(rule => (all || rule.status === 'active') && (!query.category || rule.applies_to.includes(query.category)) && (!query.dimension || rule.dimension === query.dimension) && (!query.source || rule.source === query.source));
    return { presets };
  }
  get(id: string, raw: unknown = {}): StylePresetView {
    const query = StylePresetGetQuery.parse(raw);
    let row = this.catalog().get(id);
    if (!row) throw this.missing(id);
    if (query.revision !== undefined && query.revision !== row.revision) {
      const older = row.origin === 'custom' ? this.custom?.customRow(id, query.revision) : undefined;
      if (!older) throw new PlatformError('VALIDATION_FAILED', `${row.definition.name}没有第 ${query.revision} 版（当前第 ${row.revision} 版）`, '用 acp style-preset history 查看版本，或去掉 revision。', 404);
      row = older;
    }
    return this.viewOf(row);
  }
  /** Rules, conflicts, warnings, framing and cost for a selection, plus a text preview when it is valid. */
  resolve(raw: unknown): StyleResolution {
    const input = StyleResolveInput.parse(raw), catalog = this.catalog(), base = resolveStyleSelection(this.rules(catalog), input);
    if (!base.ok || !base.presets.length) return { ...base };
    // The preview shows at most three candidates; building the whole batch here would make a huge `count` block the Runtime (review 2026-11-08). Cost still uses the real count.
    const snapshot = buildStyleSnapshot(base, catalog, Math.min(input.count, 3));
    const slots = Array.from({ length: Math.min(3, input.count) }, (_, index) => ({ index: index + 1, styles: snapshot.rotating.flatMap(id => {
      const preset = snapshot.presets.find(item => item.preset_id === id)!, variant = assignedVariant(snapshot, index, id);
      return variant ? [{ preset_id: id, preset: preset.definition.name, variant_id: variant.id, variant: variant.label }] : [];
    }) })).filter(slot => slot.styles.length);
    return { ...base, preview: { en_block: styleLines(snapshot, 0, 'en', input.category).join('\n'), zh_block: styleLines(snapshot, 0, 'zh', input.category).join('\n'), slots } };
  }
  /** The frozen snapshot of a batch request, or undefined when it selects nothing; a conflict throws a 422 that names what to remove. */
  freeze(input: { category: AssetCategory; count: number; mode: 'style' | 'variations' | 'rotation'; reference: boolean; style_presets?: Array<{ preset_id: string; revision?: number | undefined; variant_ids?: string[] | undefined }>; realism?: boolean | undefined;
    appearance_brief?: string; guidance_note?: string | undefined; variation_dimensions?: string[] }): StyleSnapshot | undefined {
    const catalog = this.catalog(), base = resolveStyleSelection(this.rules(catalog), StyleResolveInput.parse({ ...input, style_presets: input.style_presets ?? [] }));
    if (!base.ok) {
      const { message, fix } = describeStyleConflicts(base), error = new PlatformError('VALIDATION_FAILED', message, fix, 422);
      Object.defineProperty(error, 'details', { value: { conflicts: base.conflicts }, enumerable: false, writable: true, configurable: true });
      throw error;
    }
    return base.presets.length ? buildStyleSnapshot(base, catalog, input.count) : undefined;
  }

  // ---------------------------------------------------------------------------------------------------------------- custom presets
  private refuse(message: string, fix: string, details?: unknown, status = 422): PlatformError {
    const error = new PlatformError('VALIDATION_FAILED', message, fix, status);
    if (details !== undefined) Object.defineProperty(error, 'details', { value: details, enumerable: false, writable: true, configurable: true });
    return error;
  }
  /** Names are unique among every built-in preset (switched off or not) and every active custom preset: the name becomes the candidate tag, and two tags may not share a name. */
  private nameTaken(name: string, exceptId?: string): string | undefined {
    for (const [id, row] of this.base) if (row.definition.name === name && id !== exceptId) return id;
    const taken = this.custom?.activeNames().get(name);
    return taken && taken !== exceptId ? taken : undefined;
  }
  /** The one lint of every write: a named reference or a platform rule refuses the save; the warnings travel back to the writer. */
  private lint(definition: CustomStylePresetDefinition, exceptId?: string): StyleLintReport {
    const lint = lintStylePreset(definition);
    if (lint.errors.length) {
      const first = lint.errors[0]!;
      throw this.refuse(lint.errors.map(item => item.message).join('；'), first.fix, { lint });
    }
    const clash = this.nameTaken(definition.name, exceptId);
    if (clash) throw this.refuse(`名称「${definition.name}」已被另一个预设占用（${clash}）`, '换一个名称；候选的标签会用预设名，所以名称不能重复。', { name_taken_by: clash });
    return lint;
  }
  private uniqueName(base: string): string {
    const cut = (suffix: string) => `${base.slice(0, 24 - suffix.length)}${suffix}`;
    let name = cut('（我的）');
    for (let index = 2; this.nameTaken(name) && index < 50; index++) name = cut(`（我的${index}）`);
    return name;
  }
  private written(row: CatalogRow, saved: boolean, lint: StyleLintReport): StylePresetWriteResult { return { saved, validate_only: false, preset: this.viewOf(row), definition_sha256: row.definition_sha256, lint }; }
  private insertCustom(input: { definition: CustomStylePresetDefinition; source: 'manual' | 'agent' | 'ai_draft' | 'copy'; copy_of?: string; key?: string | undefined; provenance?: StylePresetProvenance | undefined }): CatalogRow {
    const custom = this.requireCustom(), now = this.now();
    let id: string;
    try { id = custom.transaction(() => { if (this.nameTaken(input.definition.name)) throw this.refuse(`名称「${input.definition.name}」已被占用`, '换一个名称。'); return custom.insert({ definition: input.definition, source: input.source, copy_of: input.copy_of, request_key: input.key, provenance: input.provenance, now }); }); }
    catch (error) {
      if (error instanceof PlatformError) throw error;
      throw this.refuse(`保存失败：${error instanceof Error ? error.message : String(error)}`, '换一个名称或幂等键后重试。');
    }
    return custom.customRow(id)!;
  }

  create(raw: unknown): StylePresetWriteResult {
    const input = StylePresetCreateInput.parse(raw), custom = this.requireCustom(), digest = definitionSha256(input.definition);
    if (input.idempotency_key) {
      const earlier = custom.byRequestKey(input.idempotency_key);
      if (earlier) {
        if (custom.revisions(earlier.preset_id)[0]?.definition_sha256 !== digest) throw new PlatformError('GRAPH_CONFLICT', '同一创建请求的内容已变化', '保留原幂等键查询结果；新的预设使用新的幂等键。', 409);
        return this.written(custom.customRow(earlier.preset_id)!, false, lintStylePreset(input.definition));
      }
    }
    const lint = this.lint(input.definition);
    if (input.validate_only) return { saved: false, validate_only: true, preset: null, definition_sha256: digest, lint };
    const provenance = input.source === 'ai_draft' ? input.provenance : undefined;
    return this.written(this.insertCustom({ definition: input.definition, source: input.source, key: input.idempotency_key, provenance }), true, lint);
  }

  update(id: string, raw: unknown): StylePresetWriteResult {
    const input = StylePresetUpdateInput.parse(raw), custom = this.requireCustom(), preset = custom.preset(id);
    if (!preset) { if (this.base.has(id)) throw this.refuse('内置预设只读，不能直接改', `先 acp style-preset copy ${id} 另存成自己的，再改副本。`); throw this.missing(id); }
    if (preset.status === 'archived') throw this.refuse('这个预设已归档，不能修改', `先 acp style-preset restore ${id} 恢复。`);
    if (input.base_revision !== preset.current_revision) throw new PlatformError('GRAPH_CONFLICT', `预设已更新到第 ${preset.current_revision} 版，你基于的是第 ${input.base_revision} 版`, '读取最新版本（acp style-preset get）再修改。', 409);
    // The aspect (dimension) is what a preset stacks and excludes by, and what the batch and the history record it under: it is fixed when the preset is created.
    if (input.definition.dimension !== preset.dimension) {
      const label = (dimension: string) => STYLE_DIMENSIONS[dimension as keyof typeof STYLE_DIMENSIONS]?.label ?? dimension;
      throw this.refuse(`预设的方面不能修改（现在是「${label(preset.dimension)}」，不能改成「${label(input.definition.dimension)}」）`, '方面决定它怎样叠加、和谁互斥；需要另一个方面时新建一个预设，原来的可以归档。');
    }
    const lint = this.lint(input.definition, id), digest = definitionSha256(input.definition), current = custom.customRow(id)!;
    if (digest === current.definition_sha256) return { saved: false, validate_only: input.validate_only, preset: input.validate_only ? null : this.viewOf(current), definition_sha256: digest, lint };
    if (input.validate_only) return { saved: false, validate_only: true, preset: null, definition_sha256: digest, lint };
    try { custom.transaction(() => custom.appendRevision(id, preset.current_revision + 1, input.definition, this.now())); }
    catch (error) { throw this.refuse(`保存失败：${error instanceof Error ? error.message : String(error)}`, '换一个名称后重试。'); }
    return this.written(custom.customRow(id)!, true, lint);
  }

  /** Copy a built-in or custom preset as the user's own. A custom preset cannot carry the paid post-pass or take the default casting text over, so a copy drops them and says so. */
  copy(id: string, raw: unknown = {}): StylePresetWriteResult {
    const input = StylePresetCopyInput.parse(raw), custom = this.requireCustom(), source = this.catalog().get(id);
    if (!source) throw this.missing(id);
    // 美人痣, 泪痣 and 面部亮片 do their whole work in the post-generation edit (their generation text only keeps the skin plain). A copy cannot carry the edit, so it would never add the
    // mark and still look like the mark in the style labels: refuse it instead of handing out a preset that does nothing.
    if (source.definition.post_pass?.placements?.length) throw this.refuse(`「${source.definition.name}」靠生成后的图片编辑添加，自定义预设不能带后处理，复制出来的预设不会有任何效果`, '这个预设靠生成后编辑添加，自定义预设不能带后处理；改用内置预设。');
    if (input.idempotency_key) {
      const earlier = custom.byRequestKey(input.idempotency_key);
      if (earlier) { if (earlier.copy_of !== id) throw new PlatformError('GRAPH_CONFLICT', '同一复制请求的内容已变化', '保留原幂等键查询结果；新的复制使用新的幂等键。', 409); return this.written(custom.customRow(earlier.preset_id)!, false, lintStylePreset(source.definition)); }
    }
    const { post_pass, ...rest } = structuredClone(source.definition), dropped: string[] = [];
    if (post_pass) dropped.push('后处理');
    if (rest.replaces.includes('casting')) dropped.push('替换默认选角文字');
    const definition = CustomStylePresetDefinition.parse({ ...rest, name: input.name ?? this.uniqueName(rest.name), replaces: rest.replaces.filter(item => item !== 'casting') });
    const lint = this.lint(definition);
    if (dropped.length) lint.warnings.push({ code: 'COPY_DROPPED', severity: 'warning', path: 'definition', message: `副本去掉了：${dropped.join('、')}（自定义预设不能带）`, fix: '需要这些效果时直接用内置预设。' });
    const provenance: StylePresetProvenance = { copy_of: id, copy_of_revision: source.revision, copy_of_sha256: source.definition_sha256 };
    return this.written(this.insertCustom({ definition, source: 'copy', copy_of: id, key: input.idempotency_key, provenance }), true, lint);
  }

  /** Switch a preset off (or on again): it leaves the selector, and a batch that asks for it is refused; started batches keep their snapshot. Works for built-in and custom presets. */
  setDisabled(id: string, disabled: boolean): StylePresetSummary {
    const custom = this.requireCustom(), row = this.catalog().get(id);
    if (!row) throw this.missing(id);
    if (disabled && id === REALISM_PRESET_ID) throw this.refuse('真人质感是 realism: true 这个旧写法指向的预设，不能停用', '它一直可用；不想用时在批次里不选它。');
    if (row.archived) throw this.refuse('这个预设已归档', `先 acp style-preset restore ${id} 恢复，再启用或停用。`);
    custom.transaction(() => custom.setDisabled(id, disabled, this.now()));
    return summaryOf(this.catalog().get(id)!);
  }
  /** Archive (a custom preset's soft delete) and restore. Built-in presets can only be switched off. */
  setArchived(id: string, archived: boolean): StylePresetSummary {
    const custom = this.requireCustom(), preset = custom.preset(id);
    if (!preset) { if (this.base.has(id)) throw this.refuse('内置预设不能归档，只能停用', `acp style-preset disable ${id}`); throw this.missing(id); }
    if (!archived) {
      const clash = this.nameTaken(preset.name, id);
      if (clash) throw this.refuse(`名称「${preset.name}」已被另一个预设占用（${clash}），不能恢复`, '先给占用的预设改名，或把这个预设复制出来换名。');
    }
    custom.transaction(() => custom.setStatus(id, archived ? 'archived' : 'active', this.now()));
    return summaryOf(this.catalog().get(id)!);
  }

  history(id: string): StylePresetHistory {
    const row = this.catalog().get(id);
    if (!row) throw this.missing(id);
    if (row.origin === 'builtin' || !this.custom) return { preset_id: id, source: 'builtin', revisions: [{ revision: row.revision, definition_sha256: row.definition_sha256, created_at: null, current: true, name: row.definition.name, summary: row.definition.summary, provenance: null }] };
    return { preset_id: id, source: row.source ?? 'manual', revisions: this.custom.revisions(id).map(item => ({ revision: item.revision, definition_sha256: item.definition_sha256, created_at: item.created_at,
      current: item.revision === row.revision, name: item.definition.name, summary: item.definition.summary, provenance: item.provenance })) };
  }

  // ---------------------------------------------------------------------------------------------------------------- AI draft
  /** Drafts at most three single-dimension presets from a sentence or the picked feature points. Nothing is saved; every draft goes through the same lint as a hand-written preset. */
  async draft(raw: unknown): Promise<StyleDraftResult> {
    const input = StyleDraftInput.parse(raw), runner = this.options.runner;
    if (!runner) throw new PlatformError('ADAPTER_UNAVAILABLE', 'AI 起草用的文本模型暂不可用', '检查 Agent 设置中的模型与网关；输入已保留，可以改为手写预设。', 503);
    let reply: string;
    try { reply = await runner(buildDraftPrompt(input), 'style-preset-draft'); }
    catch (error) {
      if (error instanceof PlatformError) throw error;
      throw new PlatformError('ADAPTER_UNAVAILABLE', 'AI 起草暂未完成', '输入已保留，可以重新起草；这个调用没有副作用，可以安全重试。', 502);
    }
    const parsed = parseDraftReply(reply, input), findings: StyleDraftResult['lint'] = [];
    const drafts = parsed.drafts.map((item, index) => {
      const lint = lintStylePreset(item.definition);
      const clash = this.nameTaken(item.definition.name);
      if (clash) lint.warnings.push({ code: 'NAME_TAKEN', severity: 'warning', path: 'name', message: `名称「${item.definition.name}」已被另一个预设占用，保存前要改名`, fix: '换一个名称。' });
      for (const finding of [...lint.errors, ...lint.warnings]) findings.push({ ...finding, draft_index: index });
      return { definition: item.definition, lint, rationale: item.rationale };
    });
    const description = input.description?.slice(0, 200);
    return { drafts, suggested_stack: parsed.suggested_stack, lint: findings, rationale: parsed.rationale, savable: drafts.every(item => !item.lint.errors.length),
      source: { kind: 'ai_draft', input_sha256: draftInputDigest(input), ...(description ? { description } : {}), feature_count: input.preference_features?.length ?? 0 } };
  }

  // ---------------------------------------------------------------------------------------------------------------- 常用组合
  private stackView(row: { stack_id: string; name: string; category: string; items: Array<{ preset_id: string; variant_ids?: string[] | undefined }>; created_at: string; updated_at: string }, catalog: Map<string, CatalogRow>): StyleStackView {
    const unavailable: StyleStackView['unavailable'] = [];
    for (const item of row.items) {
      const preset = catalog.get(item.preset_id);
      if (!preset) unavailable.push({ preset_id: item.preset_id, reason: 'missing' });
      else if (preset.status === 'disabled') unavailable.push({ preset_id: item.preset_id, reason: 'disabled' });
      else if (!preset.definition.applies_to.includes(row.category as AssetCategory)) unavailable.push({ preset_id: item.preset_id, reason: 'not_applicable' });
    }
    return { stack_id: row.stack_id, name: row.name, category: row.category as AssetCategory, items: row.items.map(item => ({ preset_id: item.preset_id, ...(item.variant_ids ? { variant_ids: item.variant_ids } : {}) })), unavailable, created_at: row.created_at, updated_at: row.updated_at };
  }
  listStacks(raw: unknown = {}): StyleStackListResponse {
    const query = StyleStackListQuery.parse(raw), custom = this.requireCustom(), catalog = this.catalog();
    return { stacks: custom.stacks(query.category).map(row => this.stackView(row, catalog)) };
  }
  /**
   * Saves (or, with a stack_id, renames and rewrites) a stack. A stack must be a valid combination for its category when it is saved; later changes show as `unavailable`.
   * A save that keeps the members of a stored stack (a rename) is not checked again: a member switched off since then must not block the new name. A stack_id whose stack was
   * deleted is a 409 (another tab deleted it), never a second insert under the old id.
   */
  saveStack(raw: unknown): StyleStackView {
    const input = SaveStyleStackInput.parse(raw), custom = this.requireCustom(), catalog = this.catalog();
    const items = input.items.map(item => ({ preset_id: item.preset_id, ...(item.variant_ids ? { variant_ids: item.variant_ids } : {}) })), stored = input.stack_id ? custom.stack(input.stack_id) : undefined;
    if (input.stack_id && !stored && custom.stackDeleted(input.stack_id)) throw new PlatformError('GRAPH_CONFLICT', `这个常用组合已被删除：${input.stack_id}`, '刷新常用组合列表；要保留它的内容，去掉 stack_id 另存为一个新的常用组合。', 409);
    if (!stored || stored.category !== input.category || JSON.stringify(stored.items) !== JSON.stringify(items)) {
      const resolution = resolveStyleSelection(this.rules(catalog), { category: input.category, count: 1, style_presets: items, mode: 'style', reference: false });
      if (!resolution.ok) { const { message, fix } = describeStyleConflicts(resolution); throw this.refuse(message, fix, { conflicts: resolution.conflicts }); }
    }
    const now = this.now(), same = custom.stackByName(input.category, input.name);
    if (same && same.stack_id !== input.stack_id) throw this.refuse(`已有同名的常用组合「${input.name}」`, '换一个名称，或带上它的 stack_id 覆盖它。', undefined, 409);
    let id = input.stack_id;
    custom.transaction(() => {
      if (id && stored) custom.updateStack(id, { name: input.name, category: input.category, items, now });
      else id = custom.insertStack({ name: input.name, category: input.category, items, now, ...(id ? { stack_id: id } : {}) });
    });
    return this.stackView(custom.stack(id!)!, catalog);
  }
  deleteStack(id: string): StyleStackDeleteResponse {
    const custom = this.requireCustom();
    if (!custom.deleteStack(id, this.now())) throw new PlatformError('VALIDATION_FAILED', `没有这个常用组合：${id}`, '用 acp style-preset stack-list 查看。', 404);
    return { stack_id: id, deleted: true };
  }
}

let shared: StylePresetService | undefined;
/** The built-in-only service of this process: what a candidate service falls back to when the Runtime did not give it one with the custom store. */
export const defaultStylePresetService = (): StylePresetService => shared ??= new StylePresetService();
