import { z } from "zod";
import { CapabilityId } from './capability-routing.ts';
import { SkillTaskType, EditScene } from '../schemas/skill-context.ts';


export const WorkflowModel = z.enum(["krea2", "qwen-2.1", "h3", "other"]);
export type WorkflowModel = z.infer<typeof WorkflowModel>;

export const WorkflowEntry = z
  .object({
    workflow_id: z.string().min(1),
    capability_id: CapabilityId.optional(),
    name: z.string().min(1),
    task_types: z.array(SkillTaskType).default([]),
    edit_scenes: z.array(EditScene).default([]),
    model: WorkflowModel,
    recommended: z.boolean().default(false),
    input_contract: z
      .object({
        base: z.number().int().nonnegative(),
        refs: z.number().int().nonnegative(),
      })
      .default({ base: 0, refs: 0 }),
    prompt_grammar_ref: z.string().default(""),
    workflow_json_ref: z.string().default(""),
    backend_id: z.string().default("comfyui"),
    is_builtin: z.boolean().default(false),
    enabled: z.boolean().default(true),
  })
  .strict();
export type WorkflowEntry = z.infer<typeof WorkflowEntry>;

export const WorkflowsResponse = z
  .object({
    workflows: z.array(WorkflowEntry),
  })
  .strict();
export type WorkflowsResponse = z.infer<typeof WorkflowsResponse>;

export const DEFAULT_WORKFLOWS: WorkflowEntry[] = [
  {
    workflow_id: "krea2_turbo_t2i_i2i",
    name: "Krea 2 Turbo 标准文生图",
    task_types: ["text_to_image"],
    edit_scenes: [],
    model: "krea2",
    recommended: true,
    input_contract: { base: 0, refs: 0 },
    prompt_grammar_ref: "krea2_four_layer",
    workflow_json_ref: "krea2_turbo_t2i_i2i.json",
    backend_id: "comfyui",
    is_builtin: true,
    enabled: true,
  },
  {
    workflow_id: "keyframes_krea",
    name: "Krea 2 关键帧生图",
    task_types: ["text_to_image"],
    edit_scenes: [],
    model: "krea2",
    recommended: false,
    input_contract: { base: 0, refs: 0 },
    prompt_grammar_ref: "krea2_four_layer",
    workflow_json_ref: "krea2_turbo_t2i_i2i.json",
    backend_id: "comfyui",
    is_builtin: true,
    enabled: true,
  },
  {
    workflow_id: "assets_krea",
    name: "Krea 2 资产概念生图",
    task_types: ["text_to_image"],
    edit_scenes: [],
    model: "krea2",
    recommended: false,
    input_contract: { base: 0, refs: 0 },
    prompt_grammar_ref: "krea2_four_layer",
    workflow_json_ref: "krea2_turbo_t2i_i2i.json",
    backend_id: "comfyui",
    is_builtin: true,
    enabled: true,
  },
  {
    workflow_id: "QuadView_krea2_v1",
    name: "Krea 2 四视图角色打样",
    task_types: ["text_to_image"],
    edit_scenes: [],
    model: "krea2",
    recommended: false,
    input_contract: { base: 0, refs: 0 },
    prompt_grammar_ref: "krea2_four_layer",
    workflow_json_ref: "krea2_turbo_t2i_i2i.json",
    backend_id: "comfyui",
    is_builtin: true,
    enabled: true,
  },
  {
    workflow_id: "qwen_edit_basic",
    name: "Qwen 2.1 基础图像编辑/图生图",
    task_types: ["image_edit", "image_to_image"],
    edit_scenes: ["instruct", "background"],
    model: "qwen-2.1",
    recommended: true,
    input_contract: { base: 1, refs: 0 },
    prompt_grammar_ref: "qwen_edit_instruction",
    workflow_json_ref: "qwen_image_2_1_image_edit.json",
    backend_id: "comfyui",
    is_builtin: true,
    enabled: true,
  },
  {
    workflow_id: "qwen_edit_multi_ref",
    name: "Qwen 2.1 多图参考/换头换身",
    task_types: ["image_edit"],
    edit_scenes: ["multi_ref", "head_swap", "outfit_swap"],
    model: "qwen-2.1",
    recommended: false,
    input_contract: { base: 1, refs: 9 },
    prompt_grammar_ref: "qwen_edit_instruction",
    workflow_json_ref: "qwen_image_2_1_image_edit.json",
    backend_id: "comfyui",
    is_builtin: true,
    enabled: true,
  },
  {
    workflow_id: "qwen_edit_upscale",
    name: "Qwen 2.1 高清重绘与放大",
    task_types: ["image_edit"],
    edit_scenes: ["instruct"],
    model: "qwen-2.1",
    recommended: false,
    input_contract: { base: 1, refs: 0 },
    prompt_grammar_ref: "qwen_edit_instruction",
    workflow_json_ref: "qwen_image_2_1_image_edit.json",
    backend_id: "comfyui",
    is_builtin: true,
    enabled: true,
  },
  ...([
    ["qwen21_regular_edit", "Qwen 2.1 常规编辑", "regular_edit", "qwen21/regular_edit.visual.json"],
    ["qwen21_high_res_local_edit", "Qwen 2.1 高分辨率局部修改", "high_res_local_edit", "qwen21/high_res_local_edit.visual.json"],
    ["qwen21_outpaint", "Qwen 2.1 扩图", "outpaint", "qwen21/outpaint.visual.json"],
  ] as const).map(([workflow_id, name, capability_id, workflow_json_ref]): WorkflowEntry => ({
    workflow_id, name, capability_id, workflow_json_ref,
    task_types: ["image_edit"],
    edit_scenes: capability_id === "outpaint" ? [] : ["head_swap", "outfit_swap", "instruct", "multi_ref", "background"],
    model: "qwen-2.1", recommended: true, input_contract: { base: 1, refs: 1 },
    prompt_grammar_ref: "qwen_edit_instruction", backend_id: "comfyui", is_builtin: true, enabled: true,
  })),
];
