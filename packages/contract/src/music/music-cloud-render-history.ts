import { z } from 'zod';

export const MusicCloudRenderHistoryQuery = z.object({ site: z.enum(['cn', 'international']) }).strict();
export type MusicCloudRenderHistoryQuery = z.infer<typeof MusicCloudRenderHistoryQuery>;
export const MusicCloudRenderHistory = z.object({
  schema: z.literal('acp-music-cloud-render-history-v1'),
  site: MusicCloudRenderHistoryQuery.shape.site,
  samples: z.array(z.object({ coins: z.number().finite().nonnegative(), seconds: z.number().finite().nonnegative() }).strict()).max(40),
}).strict();
export type MusicCloudRenderHistory = z.infer<typeof MusicCloudRenderHistory>;
