import { readFileSync } from 'node:fs';
import { EnhancePromptInput, PlatformError } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { ImagePromptEnhancer } from '../features/image/prompt-enhance.ts';
import type { VideoWorkspaceService } from '../features/video/workbench/video-workspace-service.ts';
import { validateVideoPrompt, videoReferenceCounts, videoInputMode } from '../features/video/workbench/video-binding.ts';
import type { MusicWorkspaceService } from '../workbench/music-workspace-service.ts';
import { PromptEnhancementService, type PromptTarget } from './prompt-enhancement.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { mvShotCanonicalGraph, sopStageWorkflowResources } from '@acp/adapter-comfyui';
import { findCapabilityBinding } from '../execution/capability-inline-graphs.ts';
import { runACPTool } from '../media/acp-tools.ts';
import { materialUsableInProject } from '../assets/material-library.ts';

/** Point adapters resolve the generator from the same bindings as preparation. No client model name is accepted. */
export class WorkbenchPromptEnhancement {
  constructor(private readonly runtime: RuntimeService, private readonly shared: PromptEnhancementService,
    private readonly images: ImagePromptEnhancer, private readonly videos: VideoWorkspaceService, private readonly music?: MusicWorkspaceService) {}
  async enhance(projectId: string, raw: unknown) {
    const input = EnhancePromptInput.parse(raw);
    this.runtime.assertProjectWritable(projectId);
    let target: PromptTarget;
    if (input.point === 'image.workspace') {
      if (input.duration_seconds !== undefined || input.prompt_format !== undefined || input.reference_video_material_id) throw new PlatformError('VALIDATION_FAILED', '图片点位不接收视频参数', '仅传当前图片输入和参考。', 422);
      target = this.images.target(projectId, { binding_id: input.binding_id, prompt: input.prompt, aspect: input.aspect, source_material_id: input.source_material_id,
        mask_material_id: input.mask_material_id, replacement_material_ids: input.replacement_material_ids });
    } else if (input.point === 'image.mv_frame') {
      const binding = findCapabilityBinding({ kind: 'sop_stage', binding_id: input.binding_id });
      if (binding?.logical_id !== 'sop-s1-four-ref' || !input.aspect || !input.source_material_id || input.replacement_material_ids.length !== 3
        || input.mask_material_id || input.duration_seconds !== undefined || input.prompt_format || input.reference_video_material_id)
        throw new PlatformError('VALIDATION_FAILED', '三人物首帧增强须使用实际四参考绑定、画幅和四张图片', '依真实图号传主角、第一配角、场景、第二配角；不要自行指定生成模型。', 422);
      const references = [input.source_material_id, ...input.replacement_material_ids].map(id => this.runtime.getMaterialV2(id));
      if (references.some(material => !material.mime_type.startsWith('image/') || !materialUsableInProject(this.runtime.getStore(), material, projectId)))
        throw new PlatformError('VALIDATION_FAILED', '首帧参考图片不属于当前项目或可用资产', '重新选择实际主配角与场景图片。', 422);
      target = { point: input.point, binding_id: binding.binding_id, model: 'Qwen-Image-2.1', identity: snapshotHash({ binding_id: binding.binding_id, site: binding.site, graph: binding.graph(), io_schema: sopStageWorkflowResources('sop-s1-four-ref').io_schema }), max_length: 12000,
        context: { aspect: input.aspect, on_screen_count: 3, references: references.map((material, index) => ({ image: index + 1, role: ['primary', 'supporting_1', 'scene', 'supporting_2'][index], material_id: material.material_id, sha256: material.sha256 })) },
        rules: readFileSync(new URL('../../../../.agents/skills/prompt-enhancement/references/qwen-edit.md', import.meta.url), 'utf8')
          + '\n输出单段首帧编辑指令。真实图号职责固定：image1主角、image2第一配角、image3场景、image4第二配角。恰好三人，不互换身份；画面为同一瞬间，保持场景与起始姿态，不写终态、分屏、角色卡或额外人物。没有收到图像像素，不编造各人物外貌。',
      };
    } else if (input.point === 'video.workspace') {
      this.videos.get(projectId);
      const binding = this.videos.configuredBindings().find(item => item.binding_id === input.binding_id);
      if (!binding || !/MiniMaxH3/.test(JSON.stringify(binding.saved_api_graph))) throw new PlatformError('VALIDATION_FAILED', '视频点位没有匹配当前生成模型的增强规范', '核对已配置的视频绑定，不手填模型名。', 422);
      if (binding.prompt_mode === 'auto_reference') throw new PlatformError('VALIDATION_FAILED', '当前模型点位不接收人工提示词', '保留参考输入，由原工作流自动描述。', 422);
      if (!input.duration_seconds || !input.prompt_format || input.mask_material_id || input.replacement_material_ids.length) throw new PlatformError('VALIDATION_FAILED', '视频增强需要当前时长、提示词格式及实际参考输入', '使用视频点位的真实参数；蒙版和替换图仅用于图片编辑。', 422);
      const source = input.source_material_id ? this.runtime.getMaterialV2(input.source_material_id) : null;
      const referenceVideo = input.reference_video_material_id ? this.runtime.getMaterialV2(input.reference_video_material_id) : null;
      if (Boolean(source) !== (videoInputMode(binding) !== 'text') || Boolean(referenceVideo) !== (videoInputMode(binding) === 'reference_video')) throw new PlatformError('VALIDATION_FAILED', '视频增强的参考数量与当前点位不一致', '传当前点位实际使用的首帧和动作视频，不编造参考槽。', 422);
      if (source && (!source.mime_type.startsWith('image/') || source.project_id !== null && source.project_id !== projectId)
        || referenceVideo && (!referenceVideo.mime_type.startsWith('video/') || referenceVideo.project_id !== null && referenceVideo.project_id !== projectId)) throw new PlatformError('VALIDATION_FAILED', '视频参考类型或所属项目不符', '重新选择当前项目的首帧和参考视频。', 422);
      target = { point: input.point, binding_id: binding.binding_id, model: 'MiniMax H3', identity: snapshotHash(binding), max_length: 12000,
        context: { duration_seconds: input.duration_seconds, prompt_format: input.prompt_format, reference_counts: videoReferenceCounts(binding), references: [source, referenceVideo].filter(Boolean).map(item => ({ material_id: item!.material_id, sha256: item!.sha256 })) },
        rules: readFileSync(new URL('../../../../.agents/skills/prompt-enhancement/references/h3.md', import.meta.url), 'utf8') + '\n使用当前格式和实际参考槽。保持单镜连续表演，明确入点、出点及可见的自然动作，不添加未绑定人物或镜内叠化。' + (binding.prompt_mode === 'captioner' ? '\n当前文本先送给 Captioner：输出简洁创作描述，不冒充已经生成 H3 六段正文。' : ''),
        validate: prompt => validateVideoPrompt(binding, prompt, input.prompt_format!, input.duration_seconds!),
      };
    } else if (input.point === 'video.mv') {
      if (input.binding_id !== 'h3-mv-shot' || !input.duration_seconds || input.prompt_format !== 'standard' || !input.source_material_id
        || input.replacement_material_ids.length !== 1 || input.mask_material_id || input.reference_video_material_id)
        throw new PlatformError('VALIDATION_FAILED', 'MV 点位须使用固定H3模型、标准格式、实际首帧与唯一主角参考', '传 h3-mv-shot、真实时长、source_material_id及一张有序身份参考，不更换模型或引用槽。', 422);
      const references = [input.source_material_id, ...input.replacement_material_ids].map(id => this.runtime.getMaterialV2(id));
      if (references.some(material => !material.mime_type.startsWith('image/') || !materialUsableInProject(this.runtime.getStore(), material, projectId)))
        throw new PlatformError('VALIDATION_FAILED', 'MV 参考图片不属于当前项目或可用资产', '重新选择实际首帧与本镜主角参考。', 422);
      target = { point: input.point, binding_id: 'h3-mv-shot', model: 'MiniMax H3 Ref2VA', identity: snapshotHash(mvShotCanonicalGraph()), max_length: 12000,
        context: { references: references.map(material => ({ material_id: material.material_id, sha256: material.sha256 })), duration_seconds: input.duration_seconds, prompt_format: 'standard' },
        rules: readFileSync(new URL('../../../../.agents/skills/prompt-enhancement/references/h3.md', import.meta.url), 'utf8')
          + '\n当前为MV镜头的完整标准六字段提示词。Picture 1是实际首帧，Picture 2仅提供本镜主角身份。所有已给歌词台词逐字保留，配角只能反应，不更换唱歌者、人数、动作入出点或光线时段。只优化表达和自然表演，不加入镜内剪辑、叠化或新场景。',
        validate: async prompt => {
          const checked = await runACPTool('check-prompt', { text: prompt, duration_seconds: input.duration_seconds, reference_counts: { Picture: 2, Video: 0, Audio: 0 } });
          if (checked.execution_status !== 'succeeded' || (checked.result as { passed?: boolean })?.passed !== true) throw new PlatformError('VALIDATION_FAILED', '增强后的MV提示词未通过共享H3校验', '核对原始输入与本次增强回执；未提交视频生成。', 422);
        },
      };
    } else {
      const binding = this.music?.bindingIdentities().find(item => item.binding_id === input.binding_id);
      if (!binding) throw new PlatformError('VALIDATION_FAILED', '音乐点位没有已配置的 YuE2 生成绑定', '读取 music-workspace bindings 后使用实际绑定。', 422);
      if (input.source_material_id || input.mask_material_id || input.replacement_material_ids.length || input.duration_seconds || input.prompt_format || input.aspect || input.reference_video_material_id) throw new PlatformError('VALIDATION_FAILED', '音乐风格点位不接收图片或视频参数', '仅传原始风格提示；歌词和已冻结创作另行保留。', 422);
      target = { point: input.point, binding_id: binding.binding_id, model: 'YuE2', identity: snapshotHash(binding), context: {}, max_length: 2000,
        rules: '输出 YuE2 的整体音乐风格软条件。按用户意图明确曲风、情绪、节奏感、配器、声线与歌曲发展；自然连贯，不堆砌互斥标签。不擅自增加歌手、语言、BPM、调性或时长；没有给出时可保持开放。不生成或修改歌词、歌名、曲式标签、ABC音符、参数或发行声明。增强版须在创作评审和冻结前使用；不得在冻结后替换实际生成输入。',
      };
    }
    return this.shared.enhance(projectId, input.idempotency_key, input.prompt, target);
  }
}
