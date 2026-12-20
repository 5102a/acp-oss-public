import { PlatformError, SimpleMusicCandidateRequest, type GraphNode, type WorkflowIOSchema } from '@acp/contract';
import { createHash } from 'node:crypto';
import type { RunningHubWorkflowPrompt } from '@acp/adapter-runninghub';
import { snapshotHash } from '../execution/json-snapshot.ts';

export type InstrumentalStage = 'music_plan' | 'music_instrumental';
/** Historical requests retain their 900-second template; new requests use the five-minute graph. */
export function instrumentalMaxDuration(template: Record<string, unknown>): 300 | 900 {
  const value = (template['5'] as { inputs?: { max_duration?: unknown } } | undefined)?.inputs?.max_duration;
  if (value !== 300 && value !== 900) throw new Error('器乐模板时长上限无效');
  return value;
}
export function assertInstrumentalRequest(node: GraphNode, request: ReturnType<typeof SimpleMusicCandidateRequest.parse>): void {
  const { input } = request, stage = node.params.instrumental_stage;
  const maxDuration = instrumentalMaxDuration(request.native_template!);
  const base = 'music_simple_' + snapshotHash(input.idempotency_key).slice(0, 24);
  const values = node.params.instance_overrides;
  const expected = { style: input.brief.style, lyrics: input.lyrics, seed: input.seed, score_prefix: `${node.id}_score`,
    ...(stage === 'music_instrumental' ? { sampling_seed: input.seed, audio_prefix: `${node.id}_audio` } : {}) };
  const ref = node.params.runninghub_inline_graph_ref as { kind?: string; binding_id?: string } | undefined;
  if (!['music_plan', 'music_instrumental'].includes(String(stage)) || node.id !== (stage === 'music_plan' ? base.replace('music_simple_', 'music_plan_') : base)
    || input.brief.kind !== 'instrumental' || input.instance_type !== 'plus' || input.cfg_scale !== 1
    || !input.lyrics.trim() || input.lyrics.split(/\r?\n/).some(line => line.trim() && !/^\[(Intro|Verse|Pre-Chorus|Chorus|Bridge|Outro|Instrumental)\]$/.test(line.trim()))
    || node.params.instrumental_yue2_binding_id !== input.binding_id || snapshotHash(values) !== snapshotHash(expected)
    || ref?.kind !== stage || ref?.binding_id !== `${stage}${stage === 'music_instrumental' && maxDuration === 300 ? '-5min' : ''}-inline-${node.params.runninghub_region}`
    || node.params.expected_provider_prompt_sha256 !== createHash('sha256').update(JSON.stringify(instrumentalGraph(stage as InstrumentalStage, maxDuration))).digest('hex')
    || snapshotHash(request.native_template) !== snapshotHash(instrumentalGraph('music_instrumental', maxDuration)))
    throw new PlatformError('GRAPH_CONFLICT', '器乐候选的原始请求、曲式标签或固定参数不一致', '从当前冻结重新准备，不加入歌词或改动质量参数。', 409);
}
/** Official ComfyUI YuE2 operators, with the same BF16 checkpoint and 32-step quality settings as the qualified song chain. */
export function instrumentalGraph(stage: InstrumentalStage, maxDuration: 300 | 900 = 300): RunningHubWorkflowPrompt {
  const loader = { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'yue2_3b_bf16.safetensors' } };
  const text = { class_type: 'SaveText', inputs: { text: stage === 'music_plan' ? ['4', 0] : '', filename_prefix: 'acp_score', format: 'txt' } };
  if (stage === 'music_plan') return { '1': loader, '4': { class_type: 'YuE2GenerateABC', inputs: { clip: ['1', 1], style: '', lyrics: '', seed: 0, mode: 'full', max_abc_tokens: 8192,
    temperature: 0.7, top_p: 0.9, top_k: 30, repetition_penalty: 1.005, penalty_window: 100 } }, '11': text };
  return { '1': loader,
    '5': { class_type: 'YuE2GenerateMusic', inputs: { clip: ['1', 1], style: '', lyrics: '', abc: '', seed: 0, mode: 'full', max_duration: maxDuration,
      temperature: 1, top_p: 0.95, top_k: 100, repetition_penalty: 1.2, cfg_scale: 1 } },
    '6': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['5', 0] } },
    '7': { class_type: 'EmptyYuE2LatentAudio', inputs: { seconds: ['5', 1], batch_size: 1 } },
    '8': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['7', 0], seed: 0, steps: 32,
      cfg: 1, sampler_name: 'dpm_2', scheduler: 'sgm_uniform', denoise: 1 } },
    '9': { class_type: 'VAEDecodeAudio', inputs: { samples: ['8', 0], vae: ['1', 2] } },
    '10': { class_type: 'SaveAudioAdvanced', inputs: { audio: ['9', 0], filename_prefix: 'acp_instrumental', format: 'flac' } }, '11': text };
}

/** Expose only musical conditions, seeds and filenames; quality parameters remain in the canonical graph. */
export function instrumentalWorkflow(stage: InstrumentalStage, maxDuration: 300 | 900 = 300) {
  const graph = instrumentalGraph(stage, maxDuration), generator = stage === 'music_plan' ? '4' : '5';
  const fields = [[generator, 'style', 'style'], [generator, 'lyrics', 'lyrics'], [generator, 'seed', 'seed'], ['11', 'filename_prefix', 'score_prefix'],
    ...(stage === 'music_plan' ? [] : [['5', 'abc', 'abc'], ['11', 'text', 'score_abc'], ['8', 'seed', 'sampling_seed'], ['10', 'filename_prefix', 'audio_prefix']])];
  const nodes = Object.entries(graph).map(([id, node]) => {
    const named = Object.fromEntries(Object.entries(node.inputs).filter(([, value]) => !Array.isArray(value)));
    return { id: Number(id), type: node.class_type, inputs: Object.keys(named).map(name => ({ name, widget: { name } })), widgets_values_named: named };
  });
  const inputs = fields.map(([id, field, port]) => ({ port: port!, label: port!, type: field === 'seed' ? 'scalar.number' as const : 'scalar.text' as const, direction: 'in' as const,
    required: true, advanced: false, bind: { kind: 'widget' as const, node_id: Number(id), widget_index: Object.keys(nodes.find(node => node.id === Number(id))!.widgets_values_named).indexOf(field!) } }));
  const outputs = [['11', 'abc', 'scalar.text'], ...(stage === 'music_plan' ? [] : [['10', 'audio', 'material.audio']])].map(([node, port, type]) => ({
    port: port!, label: port!, type: type as 'scalar.text' | 'material.audio', direction: 'out' as const, required: true, advanced: false, bind: { kind: 'artifact' as const, node_id: Number(node), file_index: 0 } }));
  return { name: stage === 'music_plan' ? 'YuE2 纯音乐原始写谱' : 'YuE2 器乐曲谱生成音频',
    doc: { nodes, links: [], saved_api_graph: graph, extra: { acp: { builtin_workflow_id: stage } } }, io_schema: { inputs, outputs } satisfies WorkflowIOSchema };
}
