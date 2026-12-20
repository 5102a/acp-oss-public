import { Card, Button, Field, Input, Select, Textarea } from "../../design-system/index.ts";
import React, { useEffect, useState } from 'react';

import type { VideoBindingCatalog } from '@acp/contract/video';
import { sdk, formatApiError } from '../../api.ts';
import { CopyLineButton } from '../../CopyLineButton.tsx';
import { PROMPT_MODE_NOTE, referenceVideoInput } from './video-request.ts';

/** Collects registered references for the external Agent; no preparation, generation or paid submission happens here. */
export function VideoReferenceInput({ projectId, sourceId = '' }: { projectId: string; sourceId?: string }): JSX.Element {
  const [bindings, setBindings] = useState<VideoBindingCatalog['bindings']>([]), [bindingId, setBindingId] = useState('');
  const [imageId, setImageId] = useState(sourceId), [videoId, setVideoId] = useState(''), [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [line, setLine] = useState('');
  useEffect(() => { if (sourceId) { setImageId(sourceId); setLine(''); } }, [sourceId]);
  useEffect(() => {
    let active = true;
    void sdk.video.bindings().then(result => { if (active) setBindings(result.bindings.filter(binding => binding.ready && binding.input_mode === 'reference_video')); }, failure => { if (active) setError(formatApiError(failure)); });
    return () => { active = false; };
  }, []);
  const binding = bindings.find(item => item.binding_id === bindingId) ?? bindings[0];
  const prepareHandoff = async () => {
    if (!binding || busy) return;
    setBusy(true); setError(''); setLine('');
    try {
      const [source, video] = await Promise.all([sdk.getMaterialV2(imageId.trim()), sdk.getMaterialV2(videoId.trim())]);
      const input = referenceVideoInput(projectId, binding, source, video, prompt);
      setLine(`为项目 ${projectId} 生成参考视频样片。${PROMPT_MODE_NOTE[binding.prompt_mode]}。使用 acp video-workspace run 的请求参数：\n${JSON.stringify(input, null, 2)}`);
    } catch (failure) { setError(formatApiError(failure)); }
    finally { setBusy(false); }
  };
  return <Card as="section" variant="block" className="ds-stack vw-block" aria-labelledby="vw-reference-title">
    <h3 id="vw-reference-title">图片与参考视频</h3>
    <p className="vw-hint">从<a href="/assets">素材库</a>选择已登记的图片与视频，把素材 ID 填在下面；参考视频需保留原音轨，时长应覆盖要生成的片段。核对后交给 Agent 生成样片。</p>
    {!binding ? <p className="vw-muted">当前没有已就绪的参考视频方案。</p> : <>
      <Field label="参考方案"><Select value={binding.binding_id} disabled={busy} onValueChange={value => { setBindingId(value); setPrompt(''); setLine(''); }}>
        {bindings.map(item => <option key={item.binding_id} value={item.binding_id}>{item.title} · {item.region === 'international' ? '国际站' : item.region === 'local' ? '本机' : '国内站'}</option>)}
      </Select></Field>
      <p className="vw-hint" role="note">{PROMPT_MODE_NOTE[binding.prompt_mode]}</p>
      <label>参考图片素材 ID<Input value={imageId} disabled={busy} onChange={event => { setImageId(event.target.value); setLine(''); }} /></label>
      <label>参考视频素材 ID<Input value={videoId} disabled={busy} onChange={event => { setVideoId(event.target.value); setLine(''); }} /></label>
      {binding.prompt_mode !== 'auto_reference' && <label>提示词<Textarea value={prompt} disabled={busy} maxLength={12000} onChange={event => { setPrompt(event.target.value); setLine(''); }} /><small>生成前按当前模型自动增强，有文本模型用量；原始输入保留。</small></label>}
      <Button type="button" disabled={busy || !imageId.trim() || !videoId.trim() || binding.prompt_mode !== 'auto_reference' && !prompt.trim()} onClick={() => void prepareHandoff()}>
        {busy ? '正在核对素材…' : '核对素材，生成交接口令'}
      </Button>
    </>}
    {error && <p role="alert" className="vw-error">{error}</p>}
    {line && <div role="status"><pre className="vw-mono">{line}</pre><CopyLineButton text={line} /></div>}
  </Card>;
}
