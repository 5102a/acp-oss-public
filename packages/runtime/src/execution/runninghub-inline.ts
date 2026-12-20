import { createHash } from 'node:crypto';
import { PlatformError, type GraphNode } from '@acp/contract';
import { SiteCompileError, canonicalGraphSha256, compileForSite, loadSiteCatalog, type RunningHubClient, type RunningHubWorkflowPrompt, type SiteCompilePlan, type SiteCompileProblem, type SiteGraph, type SiteTarget, type SiteUploadInput } from '@acp/adapter-runninghub';

/**
 * Compiled inline submission (docs/plans/portable-runninghub-workflows-20261110.md): a node with `runninghub_submit_mode: 'inline'` runs the platform's own canonical
 * graph, compiled for the node's site, instead of the graph a site has saved under the carrier workflow id. This module resolves and compiles; the runner submits.
 */
/** `image` and `video` are workspace bindings (the graph is the binding's `saved_api_graph`); the capability kinds are platform capabilities whose canonical graph lives in the repo (capability-inline-graphs.ts). */
export const INLINE_CAPABILITY_KINDS = ['region_edit', 'mv_shot', 'singing', 'sop_stage', 'music_plan', 'music_instrumental'] as const;
export type InlineCapabilityKind = typeof INLINE_CAPABILITY_KINDS[number];
export type InlineGraphKind = 'image' | 'video' | InlineCapabilityKind;
export const isInlineCapabilityKind = (kind: unknown): kind is InlineCapabilityKind => typeof kind === 'string' && (INLINE_CAPABILITY_KINDS as readonly string[]).includes(kind);
export type InlineGraphRef = { kind: InlineGraphKind; binding_id: string };
/** Looks the canonical graph up in the *current* binding configuration; the runner checks it against the hash the node was prepared with. */
export type InlineGraphResolver = ((ref: InlineGraphRef) => RunningHubWorkflowPrompt | null | undefined) & {
  /** The site (or `local`) and carrier the binding runs on now; the runner refuses a node prepared for another one (before any upload). A local binding has no carrier. */
  bindingSite?: (ref: InlineGraphRef) => { region: string; carrier_workflow_id?: string } | undefined;
};

const invalid = (message: string, fix: string): never => { throw new PlatformError('GRAPH_INVALID', message, fix, 422); };

/** `param` is the node parameter the reference came from (`runninghub_inline_graph_ref` on a site node, `inline_graph_ref` on a local one), named in the refusal. */
export function parseInlineGraphRef(value: unknown, param = 'runninghub_inline_graph_ref'): InlineGraphRef {
  const ref = value as { kind?: unknown; binding_id?: unknown } | null;
  if (!ref || typeof ref !== 'object' || Array.isArray(ref) || Object.keys(ref).some(key => !['kind', 'binding_id'].includes(key)) || (ref.kind !== 'image' && ref.kind !== 'video' && !isInlineCapabilityKind(ref.kind))
    || typeof ref.binding_id !== 'string' || !ref.binding_id) return invalid('内联提交的原件图引用无效', `节点参数 ${param} 须为 { kind: image|video|region_edit|mv_shot|singing|sop_stage, binding_id }；通过对应的工作区或能力入口重新准备。`);
  return { kind: ref.kind as InlineGraphKind, binding_id: ref.binding_id as string };
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** The words of a compile refusal, with every problem listed (the compiler collects them all). */
export function siteCompileMessage(error: Pick<SiteCompileError, 'problems'>): string {
  return error.problems.map(problem => `${problem.code} 节点${problem.node_id}(${problem.class_type})${problem.input ? '.' + problem.input : ''}：${problem.detail}`).join('；');
}

/** What an inline binding says while it has no real successful run of its site and graph yet: shown as the reason it is not ready. */
/** What an inline binding says when its graph now compiles to a different plan than in its qualifying run (compile rules or the site's node catalog changed). */
export const INLINE_PLAN_DRIFT = '编译结果与资格运行时不同（编译规则或站点节点目录已变化）：需要在该站重新跑一次资格运行';
export const PENDING_QUALIFICATION = '待资格运行：这个内联绑定还没有该站、该原件图的真实成功运行证据，暂不可用';

/** Where a node catalog is read from: a RunningHub site client or the local ComfyUI client (`getNodeDefinition`, and a `siteCacheKey` so the read is cached per site). */
export type InlineCatalogSource = { getNodeDefinition(type: string): Promise<{ input?: Record<string, unknown>; output?: readonly unknown[] } | null> };

export interface InlineCompilePreview { plan: SiteCompilePlan | null; problems: SiteCompileProblem[] }
type PreviewCache = Map<string, { at: number; value: Promise<InlineCompilePreview> }>;
const previewCache = new WeakMap<object, PreviewCache>();
/** Keyed by the client's site cache key (one per transport and site; the Runtime builds a fresh client per call); a stub without one is keyed by itself. */
function previewCacheFor(client: object): PreviewCache {
  const keyOf = (client as { siteCacheKey?: () => object }).siteCacheKey, key = typeof keyOf === 'function' ? keyOf.call(client) : client;
  let cache = previewCache.get(key); if (!cache) { cache = new Map(); previewCache.set(key, cache); } return cache;
}
/**
 * Compile `graph` for `site` against the site's live node catalog and report the plan or every problem; never throws for a compile refusal (only when the catalog
 * cannot be read at all). The result is cached per site (client base URL) and graph for a few minutes: bindings are listed and prepared far more often than a site changes.
 */
export async function inlineCompilePreview(client: InlineCatalogSource, site: SiteTarget, graph: RunningHubWorkflowPrompt, options: { ttlMs?: number; now?: () => number; uploadInputs?: readonly SiteUploadInput[] } = {}): Promise<InlineCompilePreview> {
  // The declared upload slots change the plan (a loader without an upload flag), so they are part of the cache key; none declared keeps the key as it was.
  const uploads = options.uploadInputs?.length ? options.uploadInputs : undefined;
  const ttl = options.ttlMs ?? 300_000, now = options.now ?? Date.now, key = `${site}:${canonicalGraphSha256(graph)}${uploads ? ':' + canonicalGraphSha256(uploads) : ''}`;
  const cache = previewCacheFor(client);
  const known = cache.get(key);
  if (known && now() - known.at <= ttl) return known.value;
  const value = (async (): Promise<InlineCompilePreview> => {
    let catalog;
    try { catalog = await loadSiteCatalog(client, graph as SiteGraph); }
    catch {
      if (site === 'local') throw new PlatformError('COMFY_UNAVAILABLE', '无法读取本机 ComfyUI 的节点目录（本机 ComfyUI 未运行？），不能核验原件图能否在本机编译', '启动本机 ComfyUI 后重试；本次没有提交，不自动换站。', 503);
      throw new PlatformError('ADAPTER_UNAVAILABLE', '无法读取站点节点目录，不能核验原件图能否在该站编译', '稍后重试；本次没有外部提交，不自动换站。', 503);
    }
    try { return { plan: compileForSite({ graph: graph as SiteGraph, target: site, catalog, ...(uploads ? { uploadInputs: uploads } : {}) }).plan, problems: [] }; }
    catch (error) { if (error instanceof SiteCompileError) return { plan: null, problems: [...error.problems] }; throw error; }
  })();
  const entry = { at: now(), value };
  cache.set(key, entry);
  value.catch(() => { if (cache!.get(key) === entry) cache!.delete(key); });
  return value;
}

/** The qualification-time form of the preview: a graph that does not compile for the site is not ready, with every problem in the reason. */
export async function inlineCompilePrecheck(client: InlineCatalogSource, site: SiteTarget, graph: RunningHubWorkflowPrompt, options: { uploadInputs?: readonly SiteUploadInput[] } = {}): Promise<SiteCompilePlan> {
  const { plan, problems } = await inlineCompilePreview(client, site, graph, options);
  if (!plan) throw new PlatformError('GRAPH_CONFLICT', `原件图无法${site === 'local' ? '在本机 ComfyUI 上' : `为 ${site} 站`}编译：${siteCompileMessage({ problems })}`, '修正原件图或目标站点资源后重新核验；本次没有外部提交，不自动换站。', 409);
  return plan;
}

/**
 * Resolve the canonical graph of an inline node, check it is the version the node was prepared with, and compile it for `site`. Nothing is uploaded or created here:
 * a refusal is a known failure before any provider task. Reading the site's node catalog is the only provider call (read-only).
 */
export async function compileInlineSubmission(args: { client: RunningHubClient; site: 'cn' | 'international'; node: GraphNode; resolver: InlineGraphResolver | undefined }):
  Promise<{ ref: InlineGraphRef; original: RunningHubWorkflowPrompt; compiled: RunningHubWorkflowPrompt; plan: SiteCompilePlan }> {
  const ref = parseInlineGraphRef(args.node.params.runninghub_inline_graph_ref);
  if (!args.resolver) throw new PlatformError('ADAPTER_UNAVAILABLE', '内联提交没有可用的原件图来源', '通过 Runtime 的图片或视频工作区执行；本次尚未上传或提交。', 503);
  const original = args.resolver(ref);
  const expected = args.node.params.expected_provider_prompt_sha256;
  if (!original) throw new PlatformError('GRAPH_CONFLICT', `平台没有找到原件图（${ref.kind} 绑定 ${ref.binding_id}），尚未上传或提交`, '核对绑定配置后重新准备；保留原任务，不静默更换后端。', 409);
  const current = args.resolver.bindingSite?.(ref);
  if (current && (args.node.params.runninghub_region !== current.region || current.carrier_workflow_id === undefined || String(args.node.params.runninghub_workflow_id) !== current.carrier_workflow_id))
    throw new PlatformError('GRAPH_CONFLICT', '节点准备时的站点或载体与绑定当前的不一致，尚未上传或提交', '用当前绑定重新准备该节点；旧节点不再提交。', 409);
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected) || sha256(JSON.stringify(original)) !== expected)
    throw new PlatformError('GRAPH_CONFLICT', '平台原件图与准备时的版本不一致，尚未上传或提交', '重新准备该候选；保留原任务，不静默更换后端。', 409);
  let catalog;
  try { catalog = await loadSiteCatalog(args.client, original as SiteGraph); }
  catch { throw new PlatformError('ADAPTER_UNAVAILABLE', '无法读取站点节点目录，尚未上传或提交', '稍后重试；本次没有外部提交，不自动换站。', 503); }
  try {
    const { graph, plan } = compileForSite({ graph: original as SiteGraph, target: args.site, catalog });
    return { ref, original, compiled: graph as RunningHubWorkflowPrompt, plan };
  } catch (error) {
    if (!(error instanceof SiteCompileError)) throw error;
    throw new PlatformError('ADAPTER_UNAVAILABLE', `平台原件图无法为 ${args.site} 站编译，尚未上传或提交：${siteCompileMessage(error)}`, '修正原件图或目标站点资源后重试；本次没有外部提交，不自动换站。', 503);
  }
}
