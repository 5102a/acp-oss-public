import { createHash } from 'node:crypto';
import { SITE_RESOURCES, mapSiteResource, type SiteResourceRule, type SiteResourceTable, type SiteTarget } from './site-resources.js';

/**
 * Compile one canonical API-format graph for a target site (docs/plans/portable-runninghub-workflows-20261110.md).
 *
 * Pure: no I/O, the input graph is never modified. The node catalog of the target (RunningHub `/object_info` or a local ComfyUI's object_info) is handed in as a
 * function; `loadSiteCatalog` below fetches it for a graph and is the only part that talks to a provider. The compiler
 *  1. rewrites resource names for the target (site-resources.ts),
 *  2. refuses nodes this platform never submits,
 *  3. checks the graph against the catalog (node, inputs, required inputs, link slots, combo values),
 * and never renames or removes a node, and never touches a save node: node ids are the output ports of every recorded run.
 * All problems of one graph are collected and thrown together as one SiteCompileError.
 */
export type SiteGraphNode = { class_type: string; inputs: Record<string, unknown>; _meta?: unknown };
export type SiteGraph = Record<string, SiteGraphNode>;
export type SiteNodeDefinition = { input?: Record<string, unknown>; output?: readonly unknown[] };
export type SiteCatalog = (type: string) => SiteNodeDefinition | null | undefined;

/** Nodes that execute arbitrary code or cannot be copied between sites. They are replaced in the canonical graph, never rewritten by the compiler. */
export const DENIED_SITE_NODE_TYPES: readonly string[] = ['RB_Code', 'FL_ZipDirectory', 'GODMT_Exec', 'OmostLoadCanvasPythonCodeNode', 'RHHiddenNodes'];

export type SiteCompileProblemCode = 'INVALID_GRAPH' | 'NODE_DENIED' | 'NODE_MISSING' | 'UNKNOWN_INPUT' | 'MISSING_REQUIRED_INPUT' | 'OUTPUT_SLOT' | 'DANGLING_LINK'
  | 'VALUE_NOT_IN_CATALOG' | 'PRIVATE_LORA_NOT_LOCAL';
export interface SiteCompileProblem { code: SiteCompileProblemCode; node_id: string; class_type: string; input?: string; detail: string; suggestions?: string[] }

export class SiteCompileError extends Error {
  readonly code: SiteCompileProblemCode;
  readonly node_id: string;
  readonly class_type: string;
  readonly input?: string;
  constructor(readonly problems: readonly SiteCompileProblem[], readonly target: SiteTarget) {
    const first = problems[0]!;
    const list = problems.slice(0, 12).map(problem => `${problem.code} 节点${problem.node_id}(${problem.class_type})${problem.input ? '.' + problem.input : ''}`).join('；');
    super(`站点编译未通过（目标 ${target}，共 ${problems.length} 个问题）：${list}${problems.length > 12 ? '；…' : ''}`);
    this.name = 'SiteCompileError';
    this.code = first.code; this.node_id = first.node_id; this.class_type = first.class_type;
    if (first.input !== undefined) this.input = first.input;
  }
}

export interface SiteCompilePlan {
  target: SiteTarget;
  resource_map: Array<{ node_id: string; class_type: string; input: string; rule: SiteResourceRule; entry?: string; from: string; to: string }>;
  filled_defaults: Array<{ node_id: string; class_type: string; input: string; value: unknown }>;
  unverifiable: Array<{ node_id: string; class_type: string; input: string; value: unknown; reason: 'combo_options_empty' | 'upload_slot' | 'dynamic_input' | 'ignored_input' | 'combo_options_hidden' }>;
  catalog_types_checked: string[];
}

const TARGETS: readonly string[] = ['local', 'cn', 'international'];
const isPlain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** `[source_node_id, output_slot]`, the API-format spelling of a connection. */
const isLink = (value: unknown): value is [string | number, number] => Array.isArray(value) && value.length === 2 && (typeof value[0] === 'string' || typeof value[0] === 'number') && Number.isInteger(value[1]);
const byNode = (a: { node_id: string; input?: string }, b: { node_id: string; input?: string }) => {
  const na = Number(a.node_id), nb = Number(b.node_id);
  const order = Number.isInteger(na) && Number.isInteger(nb) && na !== nb ? na - nb : a.node_id < b.node_id ? -1 : a.node_id > b.node_id ? 1 : 0;
  return order || ((a.input ?? '') < (b.input ?? '') ? -1 : (a.input ?? '') > (b.input ?? '') ? 1 : 0);
};

/** ComfyUI input spec: `[type, config?]`. A combo's options are `spec[0]` (older) or `config.options` of a `COMBO` spec (newer); null = not a combo. */
function comboOptions(spec: unknown): readonly unknown[] | null {
  if (!Array.isArray(spec)) return null;
  if (Array.isArray(spec[0])) return spec[0];
  if (spec[0] === 'COMBO') return isPlain(spec[1]) && Array.isArray(spec[1].options) ? spec[1].options : [];
  return null;
}
const fileExtension = (name: string): string => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
/** Length of the longest run of characters the two (already lower-cased) texts share. */
function longestCommonSubstring(a: string, b: string): number {
  let best = 0, previous = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const row = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) if (a[i - 1] === b[j - 1]) { row[j] = previous[j - 1]! + 1; if (row[j]! > best) best = row[j]!; }
    previous = row;
  }
  return best;
}
/**
 * Up to `limit` options of a combo that look most like `value`, for the refusal of a name the site does not list. Case-insensitive; options with the same file
 * extension as the value come first, then the longer shared run of characters, then the closer length, then plain text order: the same input always gives the same list.
 */
export function closestCatalogOptions(value: unknown, options: readonly unknown[], limit = 5): string[] {
  const wanted = String(value).toLowerCase(), extension = typeof value === 'string' ? fileExtension(wanted) : '';
  return [...new Set(options.filter((option): option is string => typeof option === 'string'))]
    .map(option => { const lower = option.toLowerCase(); return { option, sameExtension: extension !== '' && fileExtension(lower) === extension ? 1 : 0, shared: longestCommonSubstring(wanted, lower), gap: Math.abs(lower.length - wanted.length) }; })
    .sort((a, b) => b.sameExtension - a.sameExtension || b.shared - a.shared || a.gap - b.gap || (a.option < b.option ? -1 : a.option > b.option ? 1 : 0))
    .slice(0, limit).map(entry => entry.option);
}
/** A combo whose options are the files uploaded to the site (`image_upload`, `video_upload`, `audio_upload`, `upload`): its value is filled from the submitted input. */
const isUploadSlot = (spec: unknown): boolean => Array.isArray(spec) && isPlain(spec[1]) && Object.entries(spec[1]).some(([key, flag]) => /(^|_)upload$/.test(key) && Boolean(flag));
/**
 * Inputs whose options are the files currently in the target's input folder, with no upload flag (`LoadLatent.latent` lists the `.latent` files in ComfyUI's input
 * folder; RunningHub lists none). That list is folder state, not a catalog: a placeholder is fed by an upload at run time, and the list grows as runs upload files.
 * Such a value is recorded as `combo_options_empty` whatever the folder holds, so the plan (and its qualification) does not change when files land in the folder.
 */
const INPUT_FOLDER_LISTS: Readonly<Record<string, readonly string[]>> = { LoadLatent: ['latent'] };
const listsInputFolder = (type: string, input: string): boolean => INPUT_FOLDER_LISTS[type]?.includes(input) ?? false;
const specDefault = (spec: unknown): { has: true; value: unknown } | { has: false } => {
  const config = Array.isArray(spec) ? spec[1] : undefined;
  return isPlain(config) && Object.hasOwn(config, 'default') ? { has: true, value: config.default } : { has: false };
};
/** A Comfy v3 autogrow input (`COMFY_AUTOGROW_V3`, `COMFY_AUTOGROW`) whose template says `min: 0`: zero entries are valid, so leaving the group out is not a missing input. */
const autogrowMayBeEmpty = (spec: unknown): boolean => {
  if (!Array.isArray(spec) || typeof spec[0] !== 'string' || !spec[0].startsWith('COMFY_AUTOGROW')) return false;
  const template = isPlain(spec[1]) ? spec[1].template : undefined;
  return isPlain(template) && template.min === 0;
};

/** A graph input the caller feeds with an uploaded file: its combo value is the placeholder the canonical graph carries, never compared with the catalog's options. */
export interface SiteUploadInput { node_id: string; input: string }

/**
 * `uploadInputs`: inputs the caller declares as upload slots (resolved from the binding's material ports). A loader node whose catalog entry carries no `*_upload`
 * flag (a local ComfyUI's `VHS_LoadVideo.video` is a bare file list) is judged by this list instead; such a value is recorded as `upload_slot`. Without it (or without
 * a match) the catalog alone decides, exactly as before.
 */
export function compileForSite(request: { graph: SiteGraph; target: SiteTarget; catalog: SiteCatalog; resources?: SiteResourceTable; uploadInputs?: readonly SiteUploadInput[] }): { graph: SiteGraph; plan: SiteCompilePlan } {
  const { target, catalog } = request, resources = request.resources ?? SITE_RESOURCES;
  const declaredUploads = new Set((request.uploadInputs ?? []).map(slot => JSON.stringify([String(slot.node_id), slot.input])));
  if (!TARGETS.includes(target)) throw new TypeError(`unknown site target ${String(target)}`);
  const problems: SiteCompileProblem[] = [];
  const add = (problem: SiteCompileProblem) => { problems.push(problem); };
  const input = request.graph;
  if (!isPlain(input)) throw new SiteCompileError([{ code: 'INVALID_GRAPH', node_id: '', class_type: '', detail: '原件图不是 API 格式的节点对象' }], target);
  const graph = structuredClone(input) as SiteGraph;
  const ids = Object.keys(graph);
  for (const id of ids) {
    const node = graph[id];
    if (!isPlain(node) || typeof node.class_type !== 'string' || !node.class_type || !isPlain(node.inputs)) add({ code: 'INVALID_GRAPH', node_id: id, class_type: isPlain(node) ? String(node.class_type ?? '') : '', detail: '节点缺少 class_type 或 inputs' });
  }
  if (problems.length) throw new SiteCompileError(problems, target);
  const plan: SiteCompilePlan = { target, resource_map: [], filled_defaults: [], unverifiable: [], catalog_types_checked: [] };
  const denied = new Set(ids.filter(id => DENIED_SITE_NODE_TYPES.includes(graph[id]!.class_type)));

  // 1. Resource names.
  for (const id of ids) {
    if (denied.has(id)) continue;
    const node = graph[id]!;
    for (const [name, value] of Object.entries(node.inputs)) {
      if (typeof value !== 'string') continue;
      const mapping = mapSiteResource(value, target, resources);
      if (mapping.kind === 'refused') add({ code: mapping.code, node_id: id, class_type: node.class_type, input: name, detail: '私有 LoRA 只存在于云端站点，本机目标不能使用' });
      else if (mapping.kind === 'mapped') {
        node.inputs[name] = mapping.to;
        plan.resource_map.push({ node_id: id, class_type: node.class_type, input: name, rule: mapping.rule, ...(mapping.entry ? { entry: mapping.entry } : {}), from: value, to: mapping.to });
      }
    }
  }
  // 2. Nodes this platform never submits.
  for (const id of ids) if (denied.has(id)) add({ code: 'NODE_DENIED', node_id: id, class_type: graph[id]!.class_type, detail: '该节点执行任意代码或无法跨站复制，须在原件图里换成平台节点' });

  // 3. Catalog check.
  const definitions = new Map<string, SiteNodeDefinition | null>(), checked = new Set<string>();
  const definitionOf = (type: string) => {
    if (!definitions.has(type)) definitions.set(type, catalog(type) ?? null);
    return definitions.get(type)!;
  };
  for (const id of ids) {
    if (denied.has(id)) continue;
    const node = graph[id]!, type = node.class_type, definition = definitionOf(type);
    checked.add(type);
    if (!definition) { add({ code: 'NODE_MISSING', node_id: id, class_type: type, detail: `目标站点的节点目录没有 ${type}` }); continue; }
    const required = isPlain(definition.input?.required) ? definition.input!.required as Record<string, unknown> : {};
    const optional = isPlain(definition.input?.optional) ? definition.input!.optional as Record<string, unknown> : {};
    for (const [name, value] of Object.entries(node.inputs)) {
      const spec = Object.hasOwn(required, name) ? required[name] : Object.hasOwn(optional, name) ? optional[name] : undefined;
      if (spec === undefined) {
        const parent = name.includes('.') ? name.slice(0, name.indexOf('.')) : null;
        const declared = parent !== null && (Object.hasOwn(required, parent) || Object.hasOwn(optional, parent));
        if (!declared && isLink(value)) { add({ code: 'UNKNOWN_INPUT', node_id: id, class_type: type, input: name, detail: `目标站点的 ${type} 没有输入 ${name}` }); continue; }
        if (isLink(value)) { const from = String(value[0]); if (!Object.hasOwn(graph, from)) add({ code: 'DANGLING_LINK', node_id: id, class_type: type, input: name, detail: `连线来源节点 ${from} 不在图中` }); continue; }
        plan.unverifiable.push({ node_id: id, class_type: type, input: name, value: structuredClone(value), reason: declared ? 'dynamic_input' : 'ignored_input' });
        continue;
      }
      if (isLink(value)) {
        const from = String(value[0]), source = Object.hasOwn(graph, from) ? graph[from] : undefined;
        if (!source) { add({ code: 'DANGLING_LINK', node_id: id, class_type: type, input: name, detail: `连线来源节点 ${from} 不在图中` }); continue; }
        if (denied.has(from)) continue;
        const sourceDefinition = definitionOf(source.class_type);
        if (sourceDefinition && Array.isArray(sourceDefinition.output) && value[1] >= sourceDefinition.output.length)
          add({ code: 'OUTPUT_SLOT', node_id: id, class_type: type, input: name, detail: `${source.class_type}（节点 ${from}）只有 ${sourceDefinition.output.length} 个输出，连线取第 ${value[1]} 个` });
        continue;
      }
      const options = comboOptions(spec);
      if (options === null) continue;
      if (isUploadSlot(spec) || declaredUploads.has(JSON.stringify([id, name]))) plan.unverifiable.push({ node_id: id, class_type: type, input: name, value: structuredClone(value), reason: 'upload_slot' });
      else if (options.length === 0 || listsInputFolder(type, name)) plan.unverifiable.push({ node_id: id, class_type: type, input: name, value: structuredClone(value), reason: 'combo_options_empty' });
      // RunningHub hides some model lists (DiffusionModelLoaderKJ.model_name lists only 'None'): the value cannot be checked here, the qualifying run proves it.
      else if (options.length === 1 && options[0] === 'None' && value !== 'None') plan.unverifiable.push({ node_id: id, class_type: type, input: name, value: structuredClone(value), reason: 'combo_options_hidden' });
      else if (!options.some(option => option === value)) {
        const suggestions = closestCatalogOptions(value, options);
        add({ code: 'VALUE_NOT_IN_CATALOG', node_id: id, class_type: type, input: name, detail: `${String(value)} 不在目标站点 ${type}.${name} 的可选项里${suggestions.length ? '；相近的有：' + suggestions.join('、') : ''}`,
          ...(suggestions.length ? { suggestions } : {}) });
      }
    }
    for (const [name, spec] of Object.entries(required)) {
      // A dynamic input (autogrow, dynamic combo) is given through its dotted sub-inputs.
      if (Object.hasOwn(node.inputs, name) || Object.keys(node.inputs).some(key => key.startsWith(name + '.'))) continue;
      // An autogrow group whose template allows zero entries (TextEncodeQwenImage21.images, min 0) may be left out entirely: nothing to fill.
      if (autogrowMayBeEmpty(spec)) continue;
      const fallback = specDefault(spec);
      if (!fallback.has) { add({ code: 'MISSING_REQUIRED_INPUT', node_id: id, class_type: type, input: name, detail: `${type} 的必填输入 ${name} 在图里没有，目录也没有默认值` }); continue; }
      node.inputs[name] = structuredClone(fallback.value);
      plan.filled_defaults.push({ node_id: id, class_type: type, input: name, value: structuredClone(fallback.value) });
    }
  }
  if (problems.length) throw new SiteCompileError(problems, target);
  plan.resource_map.sort(byNode); plan.filled_defaults.sort(byNode); plan.unverifiable.sort(byNode);
  plan.catalog_types_checked = [...checked].sort();
  return { graph, plan };
}

/**
 * The platform's own hash of a canonical graph: SHA-256 of the key-sorted JSON, so it does not depend on the order a site (or an editor) happened to write keys in.
 * Same bytes as the Runtime's `snapshotHash` (a copy of its algorithm, because this package cannot import the Runtime): a binding's graph hashes to the same value
 * on both sides.
 */
export function canonicalGraphSha256(graph: unknown): string {
  const ancestors = new Set<object>();
  const visit = (item: unknown): void => {
    if (item === undefined || item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item !== 'object' || (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) || ancestors.has(item)) throw new TypeError('canonical graph holds a value JSON cannot persist');
    ancestors.add(item);
    for (const child of Object.values(item)) visit(child);
    ancestors.delete(item);
  };
  visit(graph);
  const encoded = JSON.stringify(graph);
  if (encoded === undefined) throw new TypeError('canonical graph is empty');
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
    return JSON.stringify(value);
  };
  return createHash('sha256').update(canonical(JSON.parse(encoded))).digest('hex');
}

export const compilePlanSha256 = (plan: SiteCompilePlan): string => createHash('sha256').update(JSON.stringify(plan)).digest('hex');

type CatalogCache = Map<string, { at: number; value: Promise<SiteNodeDefinition | null> }>;
const catalogCaches = new WeakMap<object, CatalogCache>();
/** Keyed by the client's site cache key (one per transport and site; the Runtime builds a fresh client per call); a stub without one is keyed by itself. */
function catalogCacheFor(source: object): CatalogCache {
  const keyOf = (source as { siteCacheKey?: () => object }).siteCacheKey, key = typeof keyOf === 'function' ? keyOf.call(source) : source;
  let cache = catalogCaches.get(key); if (!cache) { cache = new Map(); catalogCaches.set(key, cache); } return cache;
}
/**
 * Fetch the definitions of every node type in `graph` through `source` (a RunningHubClient: `getNodeDefinition`) and return them as a catalog function. The only I/O of
 * this module. Definitions are cached per site (base URL) for `ttlMs` (default 2 minutes) so one submission asks the site once per type; a failed fetch is not cached.
 */
export async function loadSiteCatalog(source: { getNodeDefinition(type: string): Promise<SiteNodeDefinition | null> }, graph: SiteGraph,
  options: { ttlMs?: number; now?: () => number } = {}): Promise<SiteCatalog> {
  const ttl = options.ttlMs ?? 120_000, now = options.now ?? Date.now;
  const cache = catalogCacheFor(source);
  const types = [...new Set(Object.values(graph).map(node => node?.class_type).filter((type): type is string => typeof type === 'string' && !!type && !DENIED_SITE_NODE_TYPES.includes(type)))].sort();
  const loaded = new Map<string, SiteNodeDefinition | null>();
  await Promise.all(types.map(async type => {
    let entry = cache!.get(type);
    if (!entry || now() - entry.at > ttl) {
      const value = source.getNodeDefinition(type);
      entry = { at: now(), value };
      cache!.set(type, entry);
      value.catch(() => { if (cache!.get(type) === entry) cache!.delete(type); });
    }
    loaded.set(type, await entry.value);
  }));
  return type => loaded.get(type) ?? null;
}
