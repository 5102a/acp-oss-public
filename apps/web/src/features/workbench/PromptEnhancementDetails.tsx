import { PromptActions } from '../prompts/PromptActions.tsx';
import { FormGrid, Stack, DetailDisclosure, Field, Textarea } from '../../design-system/index.ts';

export function PromptEnhancementDetails({ original, prompt, enhancementId, projectId }: { original?: string; prompt: string; enhancementId?: string; projectId?: string }) {
  if (!enhancementId || original === undefined) return null;
  return <DetailDisclosure label="提示词增强记录" title="生成时实际使用的提示词"><Stack><FormGrid>
    <Field label="原始输入"><Textarea readOnly rows={4} value={original} /></Field>
    <Field label="模型适配后的提示词"><Textarea readOnly rows={4} value={prompt} /></Field>
    </FormGrid>
    {projectId && <PromptActions source={{ projectId, enhancementId }} prompt={prompt} name="图片生成提示词" mediaType="image" showImageGeneration={false} />}
    <small>记录：{enhancementId} · 已固定在本次生成版本中</small>
  </Stack></DetailDisclosure>;
}
