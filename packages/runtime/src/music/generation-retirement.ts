import { MUSIC_JOB_WORKFLOW_IDS, PlatformError } from '@acp/contract';

/** The deleted music routes (Music 3, T8, normal YuE2, MuLaCover; code deleted 2026-11-07). Their stored rows stay in the database as history. */
const retiredWorkflows = new Set<string>([...MUSIC_JOB_WORKFLOW_IDS, 'mulacover', 'minimax-music3', 'yue2_normal_cloud_v169']);
const retiredNodes = new Set(['ACPMusicT8', 'ACPMusicT8Job', 'YuE2ModelLoader', 'YuE2GenerateSong']);
const NEW_SONGS = '新歌用原生 YuE2 云端工作区：acp music-create 起稿，acp music-workspace production / auto 渲染。';

export function rejectRetiredMusicGeneration(): never {
  throw new PlatformError('GENERATION_DISABLED_BY_POLICY', '旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover）已删除，不能再发起生成或续跑', `${NEW_SONGS}已有作品和已发行歌曲只保留查看。`, 410);
}

/** A version made by a deleted route: it stays listed and readable (songs, versions, release records), but is no longer re-verified, reviewed,
 *  re-rendered, exported or repackaged (user decision 2026-11-07). */
export function rejectRetiredMusicVersion(): never {
  throw new PlatformError('GENERATION_DISABLED_BY_POLICY', '这个版本来自已删除的旧音乐路线（Music 3、T8、普通 YuE2、MuLaCover），不再复核、重渲染、导出或重新打包', `历史版本只保留查看，已发行的发行包和发行记录不受影响。${NEW_SONGS}`, 410);
}

/** Provider-receipt schemas, providers and material protocols of the deleted routes. Detection only: their rows are history and are never verified again. */
const RETIRED_RECEIPT_SCHEMAS = new Set(['acp-normal-yue2-v169-receipt-v1', 'acp-t8-existing-native-task-adoption-v1', 'acp-t8-existing-plan-task-adoption-v1',
  'acp-t8-plan-only-local-render-v1', 'acp-t8-existing-supplied-abc-task-adoption-v1', 'acp-t8-existing-edited-abc-cloud-task-adoption-v1',
  'acp-existing-mulacover-task-adoption-v1', 'acp-existing-mulacover-midi-task-adoption-v1']);
export const RETIRED_MUSIC_PROVIDERS = ['runninghub.normal-yue2-v169', 't8.plan-only-local-render'] as const;
const RETIRED_MATERIAL_PROTOCOLS = new Set(['acp-t8-cloud-native-v2', 'acp-t8-cloud-plan-v1', 'acp-t8-plan-only-local-render-v1', 'acp-t8-supplied-abc-render-v1',
  'acp-t8-edited-abc-cloud-render-v1', 'acp-mulacover-adoption-v1', 'acp-mulacover-adoption-v2-midi']);
/** A provider task of a deleted route: its provider, its receipt schema, or a T8 cloud music receipt (`native_music`). */
export function isRetiredMusicReceipt(provider: unknown, receipt: unknown): boolean {
  if ((RETIRED_MUSIC_PROVIDERS as readonly unknown[]).includes(provider)) return true;
  if (!receipt || typeof receipt !== 'object') return false;
  const value = receipt as Record<string, unknown>;
  return RETIRED_RECEIPT_SCHEMAS.has(String(value.schema)) || value.native_music !== undefined;
}
/** A material made by a deleted route (T8 / YuE2 music Job artifacts, MuLaCover adoptions, normal YuE2 renders, supplied/edited-score renders). */
export function isRetiredMusicMaterial(metadata: Record<string, unknown>): boolean {
  return metadata.music_job_schema_version === 1 || (RETIRED_MUSIC_PROVIDERS as readonly unknown[]).includes(metadata.provider)
    || RETIRED_MATERIAL_PROTOCOLS.has(String(metadata.protocol)) || retiredWorkflows.has(String(metadata.workflow_id));
}

/** New submissions only: recovery verifies the original receipt instead of applying today's generation policy. */
export function assertCurrentMusicGeneration(params: Record<string, unknown>, doc?: Record<string, unknown>, prompt?: Record<string, unknown>): void {
  const builtin = (doc?.extra as { acp?: { builtin_workflow_id?: string } } | undefined)?.acp?.builtin_workflow_id;
  const saved = doc?.saved_api_graph;
  const nodes = [
    ...(Array.isArray(doc?.nodes) ? doc.nodes : []),
    ...(saved && typeof saved === 'object' && !Array.isArray(saved) ? Object.values(saved) : []),
    ...Object.values(prompt ?? {}),
  ];
  if (params.normal_yue2_cloud_v169_binding_id !== undefined || params.mode === 'music'
    || retiredWorkflows.has(String(params.workflow_id)) || retiredWorkflows.has(String(builtin)) || params.music_model === 'mulacover'
    || nodes.some(item => {
      const type = item && typeof item === 'object' ? String(item.type ?? item.class_type ?? '') : '';
      return retiredNodes.has(type) || /mulacover/i.test(type);
    })) rejectRetiredMusicGeneration();
}
