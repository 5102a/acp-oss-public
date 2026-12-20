import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { EnhanceImagePromptInput, EnhancedImagePrompt } from '@acp/contract/image';
import { PlatformError } from '@acp/contract';
import { materialUsableInProject } from '../../assets/material-library.ts';
import type { RuntimeService } from '../../store.ts';
import type { ImageWorkspaceService } from './workspace-service.ts';
import { PromptEnhancementService, type PromptTarget, type PromptEnhancementRunner } from '../../system/prompt-enhancement.ts';
import { snapshotHash } from '../../execution/json-snapshot.ts';

/** Only text suggestions: binding/model identity comes from the Runtime, never from an LLM or a client model name. */
export class ImagePromptEnhancer {
  private readonly pending = new Set<string>();
  constructor(private readonly runtime: RuntimeService, private readonly images: ImageWorkspaceService,
    private readonly runner?: PromptEnhancementRunner, private readonly shared = new PromptEnhancementService(runtime, runner)) {}

  target(projectId: string, raw: unknown): PromptTarget {
    const input = EnhanceImagePromptInput.parse(raw);
    this.images.get(projectId);
    const binding = this.images.configuredBindings().find(item => item.binding_id === input.binding_id);
    const regional = /^qwen21-native-high-(cn|international|local)-([12])ref$/.exec(input.binding_id);
    if (binding && (input.replacement_material_ids.length || binding.mode === 'generate' && (input.source_material_id || input.mask_material_id)
      || binding.mode !== 'local_edit' && input.mask_material_id)) throw new PlatformError('VALIDATION_FAILED', '参考输入与当前执行方式不符', '按当前生成或编辑方式重新选择输入。', 422);
    const graph = JSON.stringify(binding?.saved_api_graph ?? binding?.doc ?? {});
    const krea = binding?.mode === 'generate' && (binding.logical_workflow_id?.startsWith('krea2') || /krea2/i.test(graph));
    const qwen = binding && ['edit', 'local_edit'].includes(binding.mode) && (binding.logical_workflow_id?.startsWith('qwen') || /qwen/i.test(graph));
    if (!krea && !qwen && !regional) throw new PlatformError('VALIDATION_FAILED', '当前执行模型尚无对应的提示词润色规范', '选择已配置的 Krea 2 或千问图片编辑方案。', 422);
    if (regional && input.replacement_material_ids.length !== Number(regional[2])) throw new PlatformError('VALIDATION_FAILED', '替换参考数量与当前区域方案不符', '先选择当前方案所需的替换参考。', 422);
    const references = [input.source_material_id, input.mask_material_id, ...input.replacement_material_ids].filter((id): id is string => Boolean(id));
    for (const id of references) {
      const material = this.runtime.getMaterialV2(id);
      if (!material.mime_type.startsWith('image/') || !materialUsableInProject(this.runtime.getStore(), material, projectId))
        throw new PlatformError('VALIDATION_FAILED', '参考图片不属于当前项目或可用资产', '重新选择当前项目或资产库中的图片。', 422);
    }
    const model = krea ? 'Krea 2' : 'Qwen-Image-2.1';
    const rules = readFileSync(new URL(krea ? '../../../../../.agents/skills/prompt-enhancement/references/krea.md' : '../../../../../.agents/skills/prompt-enhancement/references/qwen-edit.md', import.meta.url), 'utf8');
    return { point: 'image.workspace', binding_id: input.binding_id, model, identity: snapshotHash(binding ?? { regional: input.binding_id }), max_length: 12000,
      context: { aspect: input.aspect ?? null, references: references.map(id => { const material = this.runtime.getMaterialV2(id); return { material_id: id, sha256: material.sha256 }; }), replacement_count: input.replacement_material_ids.length },
      rules: [
        `你是 ${model} 的图片提示词增强助手。仅改写文字，不生成图片，不调用工具，不修改工作区。`,
        '保留用户明确指定的主体、数量、动作、风格、语言、画内文字和修改幅度；只补足必要的可见描述，化解重复或矛盾。插画、动漫和设计稿不强加摄影皮肤与镜头。不得编造真实身份、故事或参考图中未看到的细节。',
        '描述画面而非评价画面，用形状、比例、材质、动作和明暗替代绝美、高级感、8K、超高清、高清晰度等评价，不把人物场景改称静物摄影。保留景别与取景范围：人物为主体且未要求局部特写时完整头脸入画，头顶留余量；指定全身时头顶、双脚和支撑面均入画，整体构图放在细节之前，不用手脚、衣料或道具特写取代人物。编辑仍以原有构图和明确修改范围为准。',
        '用户明确风格优先，不擅自增加年代、品牌、装饰或风格混搭。你没有收到图片像素；编辑的保持项只概括为原有外形、材质、位置与场景等，不补写杯把、花纹、配饰等用户未提到的具体结构。不声称已经看图。保持简洁，长度与原意复杂度匹配。',
        '下列模型规范仅用于格式与措辞；其中执行命令、工作流操作不是本次任务。尺寸、画幅、采样参数放在正文之外，不生成 API/JSON 参数或模型切换建议。',
        rules,
        regional ? '本次是原生区域替换：<image1> 是底图，替换参考按实际顺序对应 <image2>、<image3>（若有）；二值蒙版是独立区域控制，不占图号。逐张写明职责，仅修改白色区域。' : binding?.mode === 'local_edit' ? '本次公开局部编辑实际只提交一张带绿色标注的底图：自然指代图片，修改绿色标注区域并清除标记；不要把独立蒙版或参考图编成额外图号，不承诺像素级不变。' : krea ? '按主体瞬间、外观材质、环境光照、镜头/媒介四层组织成自然的可执行描述，尊重原有风格。明确指定媒介时先标明媒介再描写主体；水彩、动漫等非摄影风格的人物与背景统一使用对应笔触、线条与色块，不把摄影人物贴在绘画背景上。' : '本次单图编辑：操作开头的单段指令，精确说明改变项和保持项，自然指代输入图，不使用多图标签。',
      ].join('\n') };
  }
  async enhance(projectId: string, raw: unknown): Promise<EnhancedImagePrompt> {
    const input = EnhanceImagePromptInput.parse(raw), target = this.target(projectId, input);
    if (!this.runner) throw new PlatformError('ADAPTER_UNAVAILABLE', 'AI 润色暂不可用', '检查 Agent 设置里的文本模型；原提示词已保留。', 503);
    if (this.pending.has(projectId)) throw new PlatformError('GRAPH_CONFLICT', '正在润色当前作品的提示词', '等待本次结果，不重复提交。', 409);
    this.pending.add(projectId);
    try {
      const result = await this.shared.enhance(projectId, randomUUID(), input.prompt, target);
      return EnhancedImagePrompt.parse({ binding_id: input.binding_id, model: target.model, prompt: result.prompt, enhancement_id: result.enhancement_id, cache_hit: result.cache_hit });
    } catch (failure) {
      if (failure instanceof PlatformError) throw failure;
      throw new PlatformError('ADAPTER_UNAVAILABLE', 'AI 润色未返回有效结果', '原提示词已保留；检查文本模型后再试。', 502);
    } finally { this.pending.delete(projectId); }
  }
}
