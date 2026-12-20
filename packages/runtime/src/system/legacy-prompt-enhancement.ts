import { readFileSync } from 'node:fs';
import { PlatformError, type PromptEnhancement } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import { materialUsableInProject } from '../assets/material-library.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { runACPTool } from '../media/acp-tools.ts';

type Resolution = { adapterId: string; variantId: string; adapter: unknown };
const supported = new Set(['text-to-image', 'image-to-image', 'image-edit', 'reference-assets-to-video']);

/** Legacy tasks keep their original request; only the immutable attempt records the actual model input. */
export async function enhanceLegacyPrompt(runtime: RuntimeService, projectId: string | null, key: string,
  pipeline: string, original: Record<string, unknown>, resolution: Resolution) {
  if (!runtime.promptEnhancementRequired() || resolution.adapterId === 'mock' || !supported.has(pipeline)) return null;
  if (!projectId) throw new PlatformError('VALIDATION_FAILED', '人工提示词增强需要所属项目', '使用带project_id的workitem，或在submit的inputs.project_id传实际项目编号。', 422);
  runtime.assertProjectWritable(projectId);
  if (resolution.adapterId !== 'comfyui') throw new PlatformError('VALIDATION_FAILED', '旧云端请求没有可核实的生成模型绑定，未提交生成', '使用图片或视频工作区的实际绑定准备输入，再报价执行；不能凭profile或模型名称猜测工作流。', 422);
  const model = resolution.variantId === 'comfyui.krea.t2i' ? 'Krea 2'
    : ['comfyui.qwen.i2i', 'comfyui.qwen.edit'].includes(resolution.variantId) ? 'Qwen-Image-2.1'
    : resolution.variantId === 'comfyui.h3.video' ? 'MiniMax H3' : null;
  if (!model || typeof original.text !== 'string' || !original.text.trim()) throw new PlatformError('VALIDATION_FAILED', '当前生成点位缺少适配规范或人工提示词', '核对实际生成管线与非空text，不自行指定模型。', 422);
  const parameters = { ...(original.parameters as Record<string, unknown> | undefined) };
  if (model === 'MiniMax H3' && typeof parameters.negative_prompt === 'string' && parameters.negative_prompt.trim())
    throw new PlatformError('VALIDATION_FAILED', '当前H3管线不接收负面提示词', '将必要的画面要求改为正向描述；不能静默丢弃负面输入。', 422);
  const references = [
    ...['first_frame', 'last_frame', 'mask_image'].flatMap(role => original[role] ? [{ role, id: String(original[role]) }] : []),
    ...['ref_images', 'ref_audios'].flatMap(role => Array.isArray(original[role]) ? (original[role] as unknown[]).map((id, index) => ({ role: `${role}.${index}`, id: String(id) })) : []),
  ].map(ref => {
    const material = runtime.getMaterialV2(ref.id);
    const mime = ref.role.startsWith('ref_audios.') ? 'audio/' : 'image/';
    if (!material.mime_type.startsWith(mime) || !materialUsableInProject(runtime.getStore(), material, projectId))
      throw new PlatformError('VALIDATION_FAILED', '人工提示词的实际参考素材不属于本项目或类型不符', '使用本项目或已授权资产的真实素材编号。', 422);
    return { ...ref, sha256: material.sha256 };
  });
  const compiler = resolution.adapter as { compile(input: unknown): { graph: unknown } };
  // A fixed seed and text placeholders identify the real compiler without inventing a new random generation.
  const identity = snapshotHash(compiler.compile({ pipeline, inputs: { ...original, text: '__ACP_PROMPT__',
    parameters: { ...parameters, seed: 0, ...(parameters.negative_prompt !== undefined ? { negative_prompt: '__ACP_NEGATIVE__' } : {}) } } }).graph);
  const file = model === 'Krea 2' ? 'comfy-studio/SKILL.md' : model === 'Qwen-Image-2.1' ? 'prompt-enhancement/references/qwen-edit.md' : 'prompt-enhancement/references/h3.md';
  const rules = readFileSync(new URL(`../../../../.agents/skills/${file}`, import.meta.url), 'utf8');
  const actual = structuredClone(original), receipts: PromptEnhancement[] = [];
  const context = { pipeline, references, parameters, profile_ref: original.profile_ref ?? null, workflow_id: original.workflow_id ?? null };
  const positive = await runtime.enhanceModelPrompt(projectId, `${key}:positive`, original.text, {
    point: 'legacy.generation', binding_id: resolution.variantId, model, identity, context, max_length: 12000,
    rules: rules + (model === 'MiniMax H3'
      ? '\n输出当前H3自然语言提示词。首尾帧是引导，不冒充Picture引用槽；额外ref_images才依次对应Picture槽，ref_audios依次对应Audio槽。保持所有歌词台词逐字不变；自然表演、单镜连续，不添加剪辑或新参考。'
      : '\n按实际参考角色和顺序写单段提示词；保持修改范围、语言、画内文字及媒介，不编造图片内容。'),
    validate: async prompt => {
      for (const literal of original.text!.toString().matchAll(/["“]([^"”\n]+)["”]/g)) {
        if (!prompt.includes(literal[1]!)) throw new PlatformError('VALIDATION_FAILED', '增强改写了原始引号内文字', '保留用户指定的台词、歌词及画内文字；未提交生成。', 422);
      }
      if (model !== 'MiniMax H3') return;
      const checked = await runACPTool('check-prompt', { text: prompt, duration_seconds: Number(parameters.length ?? 124) / 24,
        reference_counts: { Picture: references.filter(ref => ref.role.startsWith('ref_images.')).length, Audio: references.filter(ref => ref.role.startsWith('ref_audios.')).length, Video: 0 } });
      if (checked.execution_status !== 'succeeded' || (checked.result as { passed?: boolean })?.passed !== true)
        throw new PlatformError('VALIDATION_FAILED', '增强后的H3文本未通过格式检查', '核对增强回执，未提交视频生成。', 422);
    },
  });
  if (!positive) throw new PlatformError('ADAPTER_UNAVAILABLE', '提示词增强服务不可用', '恢复文本模型后核对原请求，未提交媒体生成。', 503);
  actual.text = positive.prompt; receipts.push(positive);
  if (typeof parameters.negative_prompt === 'string' && parameters.negative_prompt.trim()) {
    const negative = await runtime.enhanceModelPrompt(projectId, `${key}:negative`, parameters.negative_prompt, {
      point: 'legacy.negative', binding_id: resolution.variantId, model, identity, context, max_length: 12000,
      rules: rules + '\n本字段是当前图像模型的负面提示词，只整理用户明确要排除的内容，保持原意、语言和范围；不把排除项改为正向要求，不增加新的禁止项。',
    });
    if (!negative) throw new PlatformError('ADAPTER_UNAVAILABLE', '负面提示词增强服务不可用', '核对原请求，未提交媒体生成。', 503);
    actual.parameters = { ...parameters, negative_prompt: negative.prompt }; receipts.push(negative);
  }
  runtime.assertProjectWritable(projectId);
  for (const ref of references) {
    const current = runtime.getMaterialV2(ref.id);
    if (current.sha256 !== ref.sha256 || !materialUsableInProject(runtime.getStore(), current, projectId))
      throw new PlatformError('GRAPH_CONFLICT', '增强期间参考素材已变化或不可用', '重新核对实际输入；未提交媒体生成。', 409);
  }
  return { inputs: actual, prompt_enhancements: receipts };
}
