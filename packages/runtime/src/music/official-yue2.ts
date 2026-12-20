/** Flattened official Text-to-Music chain, BF16 checkpoint and two saved outputs.
 * https://github.com/Comfy-Org/workflow_templates/blob/main/templates/audio_yue2_text2music.json
 * Cloud workflow IDs are configured at deployment time via ACP_OFFICIAL_YUE2_CLOUD_ID; none are pinned in the public snapshot. */
export const OFFICIAL_YUE2_BINDING_ID = process.env.ACP_OFFICIAL_YUE2_BINDING_ID?.trim() || 'official-yue2-cn-unconfigured';
export const OFFICIAL_YUE2_PROMPT_SHA256 = 'aa57e56fab91f9e3df7087f2e631f764b1e5e7066708cf332bdd46d2327f55dc';
export const OFFICIAL_YUE2_PIN = { cloud: process.env.ACP_OFFICIAL_YUE2_CLOUD_ID?.trim() || '', doc: '882c18baef3ba65970e7245b8c958d2e26139d415409cccfb10bed5c8a6947ca' } as const;
