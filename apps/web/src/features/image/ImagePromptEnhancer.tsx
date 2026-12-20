import { useRef, useState } from 'react';
import type { EnhanceImagePromptInput, EnhancedImagePrompt } from '@acp/contract/image';
import { formatApiError } from '../../runtime-api.ts';
import { imageApi } from './image-api.ts';
import { PromptActions } from '../prompts/PromptActions.tsx';
import { Inline, Alert, Button, Dialog, Field, Textarea } from '../../design-system/index.ts';

export function ImagePromptEnhancer({ projectId, input, disabled, onApply }: {
  projectId: string; input: EnhanceImagePromptInput; disabled?: boolean; onApply: (prompt: string) => void;
}) {
  const key = JSON.stringify([projectId, input]), current = useRef(key), inFlight = useRef(false);
  current.current = key;
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [result, setResult] = useState<{ key: string; original: string; value: EnhancedImagePrompt } | null>(null);
  const [applied, setApplied] = useState<{ before: string; after: string } | null>(null);
  const enhance = async () => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError('');
    try {
      const value = await imageApi.enhancePrompt(projectId, input);
      if (current.current !== key) { setError('提示词或模型参数已变化，请按当前内容重新润色。'); return; }
      setResult({ key, original: input.prompt, value });
    } catch (failure) { if (current.current === key) setError(formatApiError(failure)); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const changed = result?.key !== key;
  return <div className="iw-prompt-enhancer">
    <Inline className="iw-actions"><Button type="button" size="sm" busy={busy} disabled={disabled || busy || !input.prompt.trim()} onClick={() => void enhance()}>AI 润色</Button>
      {applied?.after === input.prompt && <Button type="button" size="sm" variant="quiet" disabled={disabled || busy} onClick={() => { onApply(applied.before); setApplied(null); }}>还原润色前</Button>}
      <small>生成前会按当前模型自动增强 · 预览有 LLM 用量，未改动的结果可复用</small></Inline>
    {error && <Alert tone="danger">{error}</Alert>}
    {result && <Dialog open closeOnOverlay size="wide" title={`AI 润色 · ${result.value.model}`} description="使用 Agent 设置中的文本模型，有 API 用量。采用后替换提示词，生成仍由你明确提交。" onClose={() => setResult(null)}
      footer={<><Button type="button" onClick={() => setResult(null)}>保留原文</Button><Button type="button" variant="primary" disabled={disabled || changed} onClick={() => {
        if (current.current !== result.key) return;
        setApplied({ before: result.original, after: result.value.prompt }); onApply(result.value.prompt); setResult(null);
      }}>采用润色</Button></>}>
      <div className="iw-compare-pickers"><Field label="原提示词"><Textarea readOnly rows={9} value={result.original} /></Field><Field label="润色后"><Textarea readOnly rows={9} value={result.value.prompt} /></Field></div>
      {result.value.enhancement_id && <PromptActions key={result.value.enhancement_id} source={{ projectId, enhancementId: result.value.enhancement_id }} name="图片润色提示词" prompt={result.value.prompt} mediaType="image" disabled={disabled || changed} maxLength={12000} showImageGeneration={false} onUse={text => { onApply(text); setResult(null); }} />}
      {changed && <Alert tone="warn">提示词或执行参数已变化，不能采用过期结果。</Alert>}
    </Dialog>}
  </div>;
}
