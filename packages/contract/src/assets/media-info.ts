import { z } from 'zod';
import type { MediaInfoData } from './media-info-format.ts';

export * from './media-info-format.ts';

/** One request reads at most this many materials. */
export const MEDIA_INFO_MAX_IDS = 100;

const id = z.string().trim().min(1).max(240);
export const MediaInfoModel = z.object({
  label: z.string().nullable(), detail: z.string().nullable(), id: z.string().nullable(),
  site: z.enum(['cn', 'international', 'local']).nullable(), mode: z.string().nullable(), based_on: z.string().nullable(),
  source: z.enum(['workflow_name', 'frozen_node', 'adapter_metadata', 'tool', 'none']),
}).strict();
/**
 * What a preview shows about one image or video: measured pixel size, aspect and the generating model. `probe` says whether the size was read now (`ready`),
 * is still being read (`pending`: ask again), could not be read (`failed`) or cannot exist (`unavailable`: expired, unknown id, not an image or video).
 * A separate read endpoint, not a field on MaterialDescriptor: those responses are strict and older clients must keep parsing them.
 */
export const MediaInfo = z.object({
  material_id: id, kind: z.enum(['image', 'video', 'other']), mime_type: z.string(), size_bytes: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable(), height: z.number().int().positive().nullable(),
  aspect: z.string().nullable(), aspect_exact: z.boolean().nullable(), aspect_reduced: z.string().nullable(), megapixels: z.number().nonnegative().nullable(),
  resolution_label: z.string().nullable(), duration_seconds: z.number().nonnegative().nullable(), fps: z.number().positive().nullable(), codec: z.string().nullable(),
  model: MediaInfoModel, probe: z.enum(['ready', 'pending', 'failed', 'unavailable']), probe_note: z.string().nullable(),
}).strict();
export type MediaInfo = MediaInfoData;
// The schema and the display-only types must stay the same shape.
const _sameShape = (value: z.infer<typeof MediaInfo>): MediaInfoData => value;
void _sameShape;
export const MediaInfoBatch = z.object({ items: MediaInfo.array() }).strict();
export type MediaInfoBatch = z.infer<typeof MediaInfoBatch>;
/** `?ids=a,b,c` (comma separated, or the key repeated): 1 to 100 material ids; a repeated id is read once. */
export const MediaInfoQuery = z.object({
  ids: z.preprocess(value => typeof value === 'string' ? value.split(',').map(item => item.trim()).filter(Boolean) : value,
    z.array(id).min(1, '至少给一个素材 ID').max(MEDIA_INFO_MAX_IDS, `一次最多读取 ${MEDIA_INFO_MAX_IDS} 个素材`)),
}).strict();
export type MediaInfoQuery = z.input<typeof MediaInfoQuery>;
