import { useEffect, useRef, useState } from 'react';
import { PROMPT_REVERSE_MAX_BYTES, PROMPT_REVERSE_MIMES, type PromptReverseCatalog, type ReversedPrompt, type ReversePromptInput } from '@acp/contract/system/prompt-reverse';
import type { MaterialLibraryItem } from '@acp/contract/assets';
import { formatApiError, materialDownloadUrl } from '../../runtime-api.ts';
import { promptsApi } from './prompts-api.ts';
import { materialLibraryApi } from '../../material-library-api.ts';
import { ImagePreview } from '../../ImagePreview.tsx';
import { FormGrid, Inline, Alert, Button, CopyText, Dialog, Field, Input, Loading, Pagination, Section, Select, Textarea, useConfirm, useListPage, useToast } from '../../design-system/index.ts';
import { PromptActions } from './PromptActions.tsx';
import './prompt-generator.css';

type Source = { id: string; name: string; mime: string };
export function PromptReverse({ onClose, onCompleted }: { onClose: () => void; onCompleted: () => void }) {
  const [catalog, setCatalog] = useState<PromptReverseCatalog | null>(null), [error, setError] = useState('');
  const [source, setSource] = useState<Source | null>(null), [model, setModel] = useState<ReversePromptInput['model_id']>('krea-2'), [instruction, setInstruction] = useState('');
  const [search, setSearch] = useState(''), [kind, setKind] = useState('image'), [items, setItems] = useState<MaterialLibraryItem[]>([]), [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [result, setResult] = useState<ReversedPrompt | null>(null), [preview, setPreview] = useState(false);
  const [listError, setListError] = useState(''), [reload, setReload] = useState(0);
  const flight = useRef(false), request = useRef({ fingerprint: '', key: '' }), toast = useToast(), confirm = useConfirm();
  useEffect(() => { let active = true; void promptsApi.getPromptReverseCatalog().then(value => { if (active) setCatalog(value); }).catch(cause => { if (active) setError(formatApiError(cause)); }); return () => { active = false; }; }, []);
  const [page, setPage] = useListPage(JSON.stringify([search, kind]));
  useEffect(() => {
    let active = true; setLoading(true); setListError('');
    void materialLibraryApi.listMaterialLibrary({ collection: 'materials', kind: kind as 'image' | 'video' | 'audio', search, offset: (page - 1) * 200, limit: 200 }, false)
      .then(value => { if (active) { setItems(value.items.filter(item => (PROMPT_REVERSE_MIMES as readonly string[]).includes(item.mime_type))); setTotal(value.total); } })
      .catch(cause => { if (active) setListError(formatApiError(cause)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [search, kind, page, reload]);
  const selectSource = (next: Source) => {
    setSource(next); const type = next.mime.split('/')[0];
    const compatible = catalog?.models.filter(item => item.source_types.includes(type as 'image' | 'video' | 'audio'));
    if (compatible?.length && !compatible.some(item => item.id === model)) setModel(compatible[0]!.id);
  };
  const upload = async (file: File | undefined) => {
    if (!file || flight.current) return;
    if (!(PROMPT_REVERSE_MIMES as readonly string[]).includes(file.type) || !file.size || file.size > PROMPT_REVERSE_MAX_BYTES) { setError('请选择80 MB以内的PNG、JPEG、WebP、MP4、WAV、MP3或FLAC原件。'); return; }
    flight.current = true; setBusy(true); setError('');
    try { const { registerLocalMaterialFile } = await import('../../api.ts'); const material = await registerLocalMaterialFile(file); selectSource({ id: material.material_id, name: file.name, mime: material.mime_type }); setKind(material.mime_type.split('/')[0]!); setReload(value => value + 1); }
    catch (cause) { setError(formatApiError(cause)); }
    finally { flight.current = false; setBusy(false); }
  };
  const run = async () => {
    if (flight.current || !source || !catalog || !await confirm({ title: '反推提示词', message: '所选媒体原件会发送给固定的Gemini 3.8 Flash，并加载目标模型Skill，先独立观察，再结合Skill转写，有两阶段模型用量；仅返回文字。相同请求核对原记录，不自动重复调用。', confirmLabel: '开始反推' })) return;
    flight.current = true; setBusy(true); setError('');
    const input = { source_material_id: source.id, model_id: model, instruction: instruction.trim() }, fingerprint = JSON.stringify(input);
    try {
      if (request.current.fingerprint !== fingerprint) {
        request.current = { fingerprint, key: crypto.randomUUID() };
        try {
          const saved = sessionStorage.getItem('acp-prompt-reverse-request'), previous = saved ? JSON.parse(saved) : null;
          if (previous?.fingerprint === fingerprint && typeof previous.key === 'string') request.current = previous;
          sessionStorage.setItem('acp-prompt-reverse-request', JSON.stringify(request.current));
        } catch { /* This open dialog still reuses its in-memory request key. */ }
      }
      const value = await promptsApi.reversePrompt({ ...input, idempotency_key: request.current.key });
      setResult(value); onCompleted();
    } catch (cause) { setError(formatApiError(cause) + '；原请求保留，相同输入再次提交只核对原记录。'); }
    finally { flight.current = false; setBusy(false); }
  };
  const models = catalog?.models.filter(item => !source || item.source_types.includes(source.mime.split('/')[0] as 'image' | 'video' | 'audio')) ?? [];
  return <Dialog open size="large" title="提示词反推" description="固定由 Gemini 3.8 Flash 理解原件，按目标模型的 Skill 反推提示词；也可从视频音轨反推音乐风格。" closeOnEscape={false} onClose={() => { if (!busy) onClose(); }}>
    {!catalog && !error && <Loading label="正在读取模型…" />}
    <Section className="pg-reverse-section" title="源素材" description="支持PNG、JPEG、WebP、MP4、WAV、MP3、FLAC，单件最多80 MB。">
      <Field label="上传本地图片、视频或音频"><Input type="file" accept={PROMPT_REVERSE_MIMES.join(',')} disabled={busy} onChange={event => { void upload(event.target.files?.[0]); event.target.value = ''; }} /></Field>
      <FormGrid className="pg-reverse-fields"><Field label="素材类型"><Select value={kind} disabled={busy} onValueChange={setKind}><option value="image">图片</option><option value="video">视频</option><option value="audio">音频／音乐</option></Select></Field>
        <Field label="搜索已有素材"><Input value={search} disabled={busy} onChange={event => setSearch(event.target.value)} /></Field></FormGrid>
      {loading ? <Loading label="正在读取素材…" /> : <Field label="选择已有素材"><Select value={source?.id ?? ''} disabled={busy} onValueChange={id => { const item = items.find(item => item.material_id === id); if (item) selectSource({ id, name: item.label, mime: item.mime_type }); }}>
        <option value="">请选择素材</option>{source && !items.some(item => item.material_id === source.id) && <option value={source.id}>{source.name}</option>}
        {items.map(item => <option key={item.material_id} value={item.material_id}>{item.label} · {item.material_id.slice(-8)}</option>)}</Select></Field>}
      <Pagination page={page} pages={Math.max(1, Math.ceil(total / 200))} setPage={setPage} label="反推源素材分页" />
      {listError && <Alert tone="danger">{listError}<Button onClick={() => setReload(value => value + 1)}>重新读取素材</Button></Alert>}
      {source && <Inline className="pg-actions"><span>已选：{source.name}</span><Button disabled={busy} onClick={() => setPreview(true)}>预览源素材</Button></Inline>}
    </Section>
    <Section className="pg-reverse-section" title="反推目标">
      <Field label="目标模型" hint={models.find(item => item.id === model) ? models.find(item => item.id === model)!.description + " · Skill：" + models.find(item => item.id === model)!.skill_id + " · 格式：" + models.find(item => item.id === model)!.prompt_format : undefined}><Select value={model} disabled={busy || !catalog} onValueChange={value => setModel(value as ReversePromptInput['model_id'])}>{models.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</Select></Field>
      <Field label="反推重点或改编要求（可选）" hint="例如：重点描述画风与光线；音乐重点描述配器。未填写时忠实反推，改编不能视为原件事实。"><Textarea rows={3} maxLength={4000} value={instruction} disabled={busy} onChange={event => setInstruction(event.target.value)} /></Field>
      {catalog && <Alert tone="info">{catalog.limitation}</Alert>}
      <Inline className="pg-actions"><Button variant="primary" busy={busy} disabled={busy || !source || !catalog || !models.some(item => item.id === model)} onClick={() => void run()}>反推提示词</Button>
        {error && <Button disabled={busy} onClick={() => { request.current = { fingerprint: '', key: '' }; try { sessionStorage.removeItem('acp-prompt-reverse-request'); } catch { /* in-memory key was cleared */ } setError('已允许下一次使用新请求；请先核对原回执，避免重复用量。'); }}>核对后发起新请求</Button>}</Inline>
    </Section>
    {busy && <Loading label="正在处理原件，请保留页面…" />}{error && <Alert tone="danger">{error}</Alert>}
    {result && <Section className="pg-reverse-section" title={'反推结果 · ' + result.enhancement.model} description={result.enhancement.cache_hit ? '复用原结果，本次未新增调用。' : '已完成模型适配；结果会出现在历史提示词中。'}>
      {(source?.id !== result.source.material_id || catalog?.models.find(item => item.id === model)?.model !== result.enhancement.model || (instruction.trim() || "忠实反推所选素材的提示词") !== result.enhancement.original_prompt) && <Alert tone="warn">素材、目标模型或要求已变化，下方保留的是上次结果。</Alert>}
      <Field label="反推提示词"><Textarea readOnly rows={12} value={result.enhancement.prompt} /></Field>
      <PromptActions key={result.enhancement.enhancement_id} source={{ projectId: result.enhancement.project_id, enhancementId: result.enhancement.enhancement_id }} prompt={result.enhancement.prompt}
        name={'提示词反推 · ' + result.enhancement.model} mediaType={result.enhancement.point.endsWith('music') ? 'music' : result.enhancement.point.endsWith('video') ? 'video' : 'image'} onSaved={onCompleted}
        showImageGeneration={result.enhancement.model !== 'Qwen-Image-2.1'}><CopyText text={result.enhancement.prompt} onCopyFailed={() => toast.error('复制失败，请手动选择文本。')}>复制提示词</CopyText></PromptActions>
      <details><summary>来源与调用回执</summary><p>素材：{result.source.material_id} · SHA-256：{result.source.sha256}</p><p>观察模型：{result.observation.text_model ?? '回执未报告'} · 观察阶段费用：{result.observation.actual_cost === null ? '未回传' : result.observation.actual_cost}</p><p>格式模型：{result.enhancement.text_model ?? '回执未报告'} · 格式阶段费用：{result.enhancement.actual_cost === null ? '未回传' : result.enhancement.actual_cost}</p>
        <p>固定模型：{result.analysis_model} · 本次调用 {result.model_calls} 次</p><p>初步观察：{result.observation.prompt}</p>{result.skills.map(skill => <p key={skill.path}>{skill.path} · {skill.sha256}</p>)}<p>项目：{result.enhancement.project_id} · 增强回执：{result.enhancement.enhancement_id}</p></details>
    </Section>}
    {preview && source && <ImagePreview items={[{ url: materialDownloadUrl(source.id), materialId: source.id, caption: source.name, kind: source.mime.split('/')[0] as 'image' | 'video' | 'audio' }]} onClose={() => setPreview(false)} />}
  </Dialog>;
}
