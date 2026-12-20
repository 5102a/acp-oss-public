import { z } from "zod";

/**
 * MaterialThumbSourceSchema: represents an image/video/audio asset or preview thumb source.
 * Compatible with MaterialThumbSource in web:
 * string (url or id) or an object with material_id, url, thumb_url, mime_type, kind, etc.
 */
export const MaterialThumbSourceSchema = z.union([
  z.string(),
  z
    .object({
      material_id: z.string().optional(),
      url: z.string().optional(),
      thumb_url: z.string().optional(),
      mime_type: z.string().optional(),
      kind: z.string().optional(),
    })
    .passthrough(),
]);
export type MaterialThumbSourceSchema = z.infer<typeof MaterialThumbSourceSchema>;

export const TemplatePayloadSchema = z.union([
  z.object({ kind: z.literal("blank") }).strict(),
  z.object({
    kind: z.literal("workflow"),
    name: z.string().min(1),
    workflowJson: z.string().min(1),
  }).passthrough(),
  z.object({
    kind: z.literal("catalog"),
    items: z.array(z.string()),
  }).passthrough(),
]);
export type TemplatePayloadSchema = z.infer<typeof TemplatePayloadSchema>;

export const TemplateSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    blurb: z.string().default(""),
    badge: z.string().default(""),
    icon: z.enum(["text", "image", "video", "audio", "agent", "spark"]).default("spark"),
    payload: TemplatePayloadSchema,
    case_images: z.array(MaterialThumbSourceSchema).default([]),
    preview_nodes: z.array(z.string()).default([]),
  })
  .passthrough();
export type TemplateSchema = z.infer<typeof TemplateSchema>;
