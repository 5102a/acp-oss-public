import type { HttpCreativePlatformApi } from '@acp/sdk/client';

export async function runImageCommand(api: HttpCreativePlatformApi, sub: string | undefined, positional: string[], readBody: () => Record<string, unknown>) {
  if(sub==='bindings'){return await api.image.bindings();}
  if(sub==='region-edit-bindings'){return await api.image.regionEditBindings();}
  if(sub==='region-edit-prepare'){const {PrepareImageRegionEditInput}=await import('@acp/contract/image');return await api.image.regionEdit(positional[0]!,PrepareImageRegionEditInput.parse(readBody()));}
  if(sub==='list'){return await api.image.list();}
  if(sub==='create'){const {CreateImageWorkspaceInput}=await import('@acp/contract/image');return await api.image.create(CreateImageWorkspaceInput.parse(readBody()));}
  if(sub==='get'){return await api.image.get(positional[0]!);}
  if(sub==='enhance-prompt'){const {EnhanceImagePromptInput}=await import('@acp/contract/image');return await api.image.enhancePrompt(positional[0]!,EnhanceImagePromptInput.parse(readBody()));}
  if(sub==='prepare'){const {PrepareImageCandidateInput}=await import('@acp/contract/image');return await api.image.prepare(positional[0]!,PrepareImageCandidateInput.parse(readBody()));}
  if(sub==='select'){const {SelectImageCandidateInput}=await import('@acp/contract/image');return await api.image.select(positional[0]!,SelectImageCandidateInput.parse(readBody()));}
}
