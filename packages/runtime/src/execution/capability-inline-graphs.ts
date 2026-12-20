import { createHash } from 'node:crypto';
import { h3SingingCanonicalGraph, mvShotCanonicalGraph, nativeHighCloudApi, type SopStageId } from '@acp/adapter-comfyui';
import { canonicalGraphSha256, type RunningHubWorkflowPrompt } from '@acp/adapter-runninghub';
import { INLINE_CAPABILITY_KINDS, type InlineCapabilityKind } from './runninghub-inline.ts';
import { instrumentalGraph } from '../music/instrumental-graph.ts';

/**
 * The platform capabilities that run their own canonical graph inline (docs/plans/portable-runninghub-workflows-20261110.md, phase 2), one catalog entry per
 * capability and site. The graph is a repo resource, never a copy read from a site, so one graph serves both RunningHub sites and, later, a local ComfyUI: nothing
 * here is RunningHub-specific except the `site` of an entry, and a further target (`local`) is one more entry per capability, not a new shape.
 *
 * Which graph is pinned: `expected_provider_prompt_sha256` (SHA-256 of the graph's JSON text, what nodes carry) and `canonicalGraphSha256` (key-order independent, what receipts
 * carry). A qualification run (a succeeded inline receipt) names both, so editing a resource sends the capability back to "pending" until a site runs it once.
 */
export type CapabilitySite = 'cn' | 'international';
export const CAPABILITY_SITES: readonly CapabilitySite[] = ['international', 'cn'];
/** Where a capability entry runs: a RunningHub site, or `local` (this machine's ComfyUI; no carrier, free, outside the paid gate; the last fallback, docs/product-spec.md 4.4). */
export type CapabilityTarget = CapabilitySite | 'local';
export const CAPABILITY_TARGETS: readonly CapabilityTarget[] = ['international', 'cn', 'local'];
export const capabilityTargetLabel = (target: CapabilityTarget): string => target === 'local' ? '本机' : target === 'cn' ? '国内站' : '国际站';

export interface CapabilityProbe {
  /** One line: what the qualifying run is. */
  summary: string;
  /** The cost-relevant parameters the cheapest valid probe uses (documentation; the quote is what the paid gate shows). */
  parameters: Record<string, unknown>;
  /** The CLI command that prepares the probe node (the paid quote and submission are the normal `acp paid quote` / `acp graph job-submit --confirm`). */
  command: string;
}

export interface CapabilityInlineBinding {
  kind: InlineCapabilityKind;
  /** Unique over all capabilities: what `inline_graph_ref.binding_id` of a node and its receipt names. */
  binding_id: string;
  /** The function the entries of every site share (same canonical graph). */
  logical_id: string;
  site: CapabilityTarget;
  title: string;
  /** A fresh copy of the canonical API graph. */
  graph(): RunningHubWorkflowPrompt;
  probe: CapabilityProbe;
}

const REGION_EDIT_PROBE_PARAMETERS = { source_png: '1024x1024 opaque PNG', mask_png: 'same size, binary, white = edit, a small white block', crop_size: 1024, seed: 1, note: 'cheapest valid crop_size is 64, but it does not exercise the model realistically' };
const MV_PROBE_PARAMETERS = { sampling_length_frames: 22, width: 768, height: 1344, steps: 20, fps: 24, note: 'the sample-stage gate holds every new shot to about 1MP (768x1344); the shortest valid native length is 22 frames (17k+5); a real shot of the planned storyboard is the normal probe' };
const SINGING_PROBE_PARAMETERS = { sampling_length_frames: 22, width: 768, height: 1344, steps: 20, fps: 24, note: 'same gates as an MV shot; the continuation probe needs a succeeded single-shot checkpoint as context (context_frames 5/22/39/56)' };

const cache = new Map<string, RunningHubWorkflowPrompt>();
const memo = (key: string, build: () => RunningHubWorkflowPrompt) => () => {
  let graph = cache.get(key);
  if (!graph) { graph = build(); cache.set(key, graph); }
  return structuredClone(graph);
};

function build(): CapabilityInlineBinding[] {
  const bindings: CapabilityInlineBinding[] = [];
  for (const site of CAPABILITY_TARGETS) {
    const label = capabilityTargetLabel(site);
    if (site !== 'local') for (const stage of ['music_plan', 'music_instrumental'] as const) bindings.push({ kind: stage, logical_id: stage,
      binding_id: capabilityBindingId(stage, stage, site), site, title: `${stage === 'music_plan' ? 'YuE2纯音乐写谱' : 'YuE2器乐渲染（历史）'}（${label}）`, graph: () => instrumentalGraph(stage, 900),
      probe: { summary: '沿当前冻结纯音乐作品完成首次真实运行，不额外生成测试歌曲', parameters: { checkpoint: 'yue2_3b_bf16.safetensors', steps: 32 },
        command: 'acp music-workspace auto <project_id> --song <song_id>（冻结档案 kind=instrumental）' } });
    if (site !== 'local') bindings.push({ kind: 'music_instrumental', logical_id: 'music_instrumental-5min',
      binding_id: capabilityBindingId('music_instrumental', 'music_instrumental-5min', site), site, title: `YuE2器乐渲染（最长5分钟，${label}）`, graph: () => instrumentalGraph('music_instrumental'),
      probe: { summary: '沿当前冻结作品验证2–5分钟完整纯音乐，不另生成测试作品', parameters: { checkpoint: 'yue2_3b_bf16.safetensors', steps: 32, max_duration: 300 },
        command: 'acp music-workspace auto <project_id> --song <song_id>' } });
    for (const count of [1, 2] as const) bindings.push({ kind: 'region_edit', logical_id: `qwen21-native-high-${count}ref`, binding_id: capabilityBindingId('region_edit', `qwen21-native-high-${count}ref`, site), site,
      title: `原生高分区域编辑（${count}参考，内联，${label}）`, graph: memo(`nh${count}`, () => nativeHighCloudApi(count) as unknown as RunningHubWorkflowPrompt),
      probe: { summary: `区域编辑内联探测：${count} 个替换参考，一次真实成功运行即资格`, parameters: { ...REGION_EDIT_PROBE_PARAMETERS, replacement_refs: count },
        command: `acp image-workspace region-edit-prepare <project_id> --input-file request.json（请求里 "region":"${site}"、"submit_mode":"inline_probe"）` } });
    bindings.push({ kind: 'mv_shot', logical_id: 'h3-mv-shot', binding_id: capabilityBindingId('mv_shot', 'h3-mv-shot', site), site,
      title: `MV H3 镜头（内联，${label}）`, graph: memo('mv', () => mvShotCanonicalGraph() as unknown as RunningHubWorkflowPrompt),
      probe: { summary: 'MV 单镜样片的内联探测：按已确认的分镜出一个样片，一次真实成功运行即资格', parameters: MV_PROBE_PARAMETERS,
        command: `acp mv prepare --run-root <R> --site ${site} --submit-mode inline_probe --shots <最短镜头>；随后 acp mv confirm --run-root <R> --shots <同一镜头>（付费闸门报价与授权）、acp mv resume --run-root <R> --until-change；见 docs/portable-workflows-inline-capabilities.md` } });
    for (const mode of ['single', 'continuation'] as const) bindings.push({ kind: 'singing', logical_id: `h3-singing-${mode}`, binding_id: capabilityBindingId('singing', `h3-singing-${mode}`, site), site,
      title: `H3 演唱${mode === 'single' ? '单镜' : '续接镜'}（内联，${label}）`, graph: memo(`sing-${mode}`, () => h3SingingCanonicalGraph(mode) as unknown as RunningHubWorkflowPrompt),
      probe: { summary: `H3 演唱${mode === 'single' ? '单镜' : '续接镜'}的内联探测：一次真实成功运行即资格`, parameters: SINGING_PROBE_PARAMETERS,
        command: `acp workflows inline-capabilities --kind singing --site ${site}：本项 probe 的 workflow_create、node_template、material_ports、steps 是资格运行的完整准备；见 docs/portable-workflows-inline-capabilities.md` } });
  }
  return bindings;
}

/** `<logical id>-inline-<site>`, except the region edit's, which keeps the historic `qwen21-native-high-<site>-<n>ref` order. */
export function capabilityBindingId(kind: InlineCapabilityKind, logicalId: string, site: CapabilityTarget): string {
  if (kind === 'region_edit') { const count = /(\d)ref$/.exec(logicalId)?.[1]; return `qwen21-native-high-inline-${site}-${count}ref`; }
  return `${logicalId}-inline-${site}`;
}

let catalog: CapabilityInlineBinding[] | undefined;
/** Every capability binding, in a stable order (international first). */
export function capabilityInlineBindings(): readonly CapabilityInlineBinding[] { return catalog ??= build(); }

export function findCapabilityBinding(ref: { kind: string; binding_id: string }): CapabilityInlineBinding | undefined {
  return capabilityInlineBindings().find(entry => entry.kind === ref.kind && entry.binding_id === ref.binding_id);
}
export const regionEditInlineBindingId = (site: CapabilityTarget, replacementCount: number): string => capabilityBindingId('region_edit', `qwen21-native-high-${replacementCount}ref`, site);
export const mvShotInlineBindingId = (site: CapabilityTarget): string => capabilityBindingId('mv_shot', 'h3-mv-shot', site);
export const singingInlineBindingId = (mode: 'single' | 'continuation', site: CapabilityTarget): string => capabilityBindingId('singing', `h3-singing-${mode}`, site);
export const sopStageInlineBindingId = (stage: SopStageId, site: CapabilityTarget): string => capabilityBindingId('sop_stage', stage, site);

/** The hash a node pins as `expected_provider_prompt_sha256` and an inline receipt records as `provider_prompt_sha256`: SHA-256 of the graph's JSON text. */
export const graphJsonSha256 = (graph: unknown): string => createHash('sha256').update(JSON.stringify(graph)).digest('hex');
export const graphCanonicalSha256 = (graph: unknown): string => canonicalGraphSha256(graph);
/**
 * The node parameters that name a capability graph to run inline: on a RunningHub site (`carrier` given) the cloud runner's `runninghub_submit_mode` and
 * `runninghub_inline_graph_ref`; on this machine (`carrier` null) the local runner's `inline_target: 'local'` and `inline_graph_ref` with the comfyui backend and no
 * `runninghub_*` key at all (the cloud runner, the paid gate and the placement all key on those).
 */
export function inlineNodeParams(kind: InlineCapabilityKind, bindingId: string, carrier: string | null): Record<string, unknown> {
  return carrier === null
    ? { backend: 'comfyui', preferred_backend: 'comfyui', execution_backend: 'comfyui', inline_target: 'local', inline_graph_ref: { kind, binding_id: bindingId } }
    : { runninghub_submit_mode: 'inline', runninghub_inline_graph_ref: { kind, binding_id: bindingId } };
}
export { INLINE_CAPABILITY_KINDS };
