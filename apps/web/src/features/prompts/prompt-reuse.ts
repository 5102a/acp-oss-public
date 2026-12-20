import { PromptAsset } from '@acp/contract/assets/prompt-assets';
import type { MaterialLibraryItem } from '@acp/contract/assets';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';
export type PromptSource = { materialId: string } | { projectId: string; enhancementId: string };
export function adjustedPrompt(prompt: string, adjustment: string): string {
  return adjustment.trim() ? `原始提示词：
${prompt}

追加调整：
${adjustment.trim()}

以追加调整为准修改原始提示词，其余明确内容保留。` : prompt;
}
export const promptAssetOf = (item: Pick<MaterialLibraryItem, 'metadata_json'>) => PromptAsset.parse(item.metadata_json.prompt_asset);
export function promptImageUrl(projectId: string, source: PromptSource): string {
  const params = new URLSearchParams({ image_project: projectId });
  if ('materialId' in source) params.set('prompt_asset', source.materialId);
  else { params.set('prompt_project', source.projectId); params.set('prompt_enhancement', source.enhancementId); }
  return '/images?' + params;
}
export function promptSourceFromUrl(search: string): PromptSource | null {
  const params = new URLSearchParams(search), materialId = params.get('prompt_asset'), projectId = params.get('prompt_project'), enhancementId = params.get('prompt_enhancement');
  return materialId ? { materialId } : projectId && enhancementId ? { projectId, enhancementId } : null;
}
export async function readImagePrompt(api: { assets: Pick<HttpCreativePlatformApi['assets'], 'listMaterialLibrary'> }, source: PromptSource): Promise<string> {
  let prompt: string;
  if ('materialId' in source) {
    const page = await api.assets.listMaterialLibrary({ collection: 'assets', material_ids: [source.materialId], prompt_media_type: 'image' });
    if (!page.items[0]) throw new Error('提示词资产不存在、已移出资产库或已删除。请先将素材保存为资产，再重新选择。');
    prompt = promptAssetOf(page.items[0]).prompt;
  } else {
    throw new Error('请先将这条提示词保存为资产，再从资产库应用到图片创作。');
  }
  if (!prompt.trim() || prompt.length > 12000) throw new Error('图片提示词须为1–12000字，请缩短内容后再应用。');
  return prompt;
}
