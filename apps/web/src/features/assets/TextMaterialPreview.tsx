import { useEffect, useState } from 'react';
import type { MaterialLibraryItem } from '@acp/contract/assets';
import { materialDownloadUrl, formatApiError } from '../../runtime-api.ts';
import { Alert, CopyText, Dialog, Field, Loading, Textarea } from '../../design-system/index.ts';
import { PromptActions } from '../prompts/PromptActions.tsx';
import { promptAssetOf } from '../prompts/prompt-reuse.ts';

export function TextMaterialPreview({ item, onClose }: { item: MaterialLibraryItem; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null), [error, setError] = useState('');
  useEffect(() => { const abort = new AbortController();
    void fetch(materialDownloadUrl(item.material_id), { signal: abort.signal }).then(async response => {
      if (!response.ok) throw Error('文字素材读取失败');
      const content = await response.text();
      if (!abort.signal.aborted) setText(content);
    }).catch(e => { if (!abort.signal.aborted) setError(formatApiError(e)); });
    return () => abort.abort();
  }, [item.material_id]);
  return <Dialog open size="wide" title={item.label} onClose={onClose} footer={<>
    {item.metadata_json.screenwriting && item.project_id && <a className="ds-btn is-primary" href={'/screenwriting?project=' + encodeURIComponent(item.project_id)}>在编剧工作台编辑</a>}
    <a className="ds-btn" href={materialDownloadUrl(item.material_id)} download>下载原文</a>
  </>}>{error && <Alert tone="danger">{error}</Alert>}{text === null && !error && <Loading label="正在读取文字素材…" />}{text !== null && <Textarea readOnly rows={20} aria-label="文字素材正文" value={text} />}</Dialog>;
}

export function PromptMaterialPreview({item,deleted,onClose}:{item:MaterialLibraryItem;deleted?:boolean;onClose:()=>void}) {
  const prompt=promptAssetOf(item);
  return <Dialog open closeOnOverlay size="wide" title={item.label} onClose={onClose}>
    <Field label="提示词内容"><Textarea readOnly rows={12} value={prompt.prompt} /></Field>
    <CopyText text={prompt.prompt}>复制提示词</CopyText>
    {!deleted && <PromptActions source={{materialId:item.material_id}} isAsset={item.asset} saveSource={!item.asset ? {projectId:prompt.source_project_id,enhancementId:prompt.enhancement_id} : undefined} prompt={prompt.prompt} name={item.label} mediaType={prompt.media_type} />}
  </Dialog>;
}
