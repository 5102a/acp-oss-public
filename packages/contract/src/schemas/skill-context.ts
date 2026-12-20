import { z } from "zod";


export const SkillTaskType = z.enum([
  "text_to_image",
  "image_to_image",
  "image_edit",
  "video_gen",
  "style",
  "text",
  "delivery",
]);
export type SkillTaskType = z.infer<typeof SkillTaskType>;

export const EditScene = z.enum([
  "head_swap",
  "outfit_swap",
  "instruct",
  "multi_ref",
  "background",
]);
export type EditScene = z.infer<typeof EditScene>;

export const SkillCategory = z.enum([
  "image",
  "video",
  "drama",
  "style",
  "text",
  "delivery",
  "system",
  "audio",
  "tool",
]);
export type SkillCategory = z.infer<typeof SkillCategory>;
