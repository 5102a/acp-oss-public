import { useCallback, useEffect, useRef, useState } from 'react';
import { ASSET_GENERATION_CONFIG, type AssetCategory, type AssetGenerationView } from '@acp/contract/assets';
import { sdk, formatApiError } from '../../api.ts';
import { ActionBar, FormGrid, CardFooter, Alert, Button, Checkbox, Dialog, Field, Input, Loading, Select, Textarea, useConfirm, useToast } from '../../design-system/index.ts';
import { CandidateGenerator } from './CandidateGenerator.tsx';
import { checkVoiceFields } from './asset-voice.ts';
import { voiceSummary } from '../singers/singers-model.ts';
import { VoiceAuditionPanel } from './VoiceAuditionPanel.tsx';

// One function per call for the life of the page, not a new arrow on every render: the generation panel's effects depend on them, and this dialog renders on every poll.
const listStylePresets: typeof sdk.assets.listStylePresets = query => sdk.assets.listStylePresets(query);
const resolveStylePresets: typeof sdk.assets.resolveStylePresets = input => sdk.assets.resolveStylePresets(input);
const listStylePresetExamples: typeof sdk.assets.listStylePresetExamples = query => sdk.assets.listStylePresetExamples(query);

export function AssetGenerationDialog({ assetId, initialCategory, onClose, onChanged }: { assetId?: string; initialCategory: AssetCategory; onClose: () => void; onChanged: (category: AssetCategory) => void }) {
  const [id, setId] = useState(assetId), [asset, setAsset] = useState<AssetGenerationView | null>(null), [category, setCategory] = useState(initialCategory);
  const [name, setName] = useState(''), [brief, setBrief] = useState(''), [description, setDescription] = useState('');
  const [timbre, setTimbre] = useState(''), [range, setRange] = useState(''), [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), sequence = useRef(0);
  const ask = useConfirm(), toast = useToast(), config = ASSET_GENERATION_CONFIG[asset?.category ?? category];
  const load = useCallback(async () => {
    if (!id) return;
    const mine = ++sequence.current;
    try { const result = await sdk.assets.getAssetGeneration(id); if (mine === sequence.current) { setAsset(result); setError(''); } }
    catch (cause) { if (mine === sequence.current) setError(formatApiError(cause)); }
  }, [id]);
  const running = ['preparing','running'].includes(asset?.generation?.status ?? '');
  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, running ? 3000 : 15000);
    return () => { clearInterval(timer); sequence.current++; };
  }, [load, running]);
  const changed = () => { void load(); onChanged(asset?.category ?? category); };
  const [generateVoice, setGenerateVoice] = useState(false);
  const voiceCheck = category === 'person' ? checkVoiceFields(timbre, range, tags, generateVoice) : {};
  // 音色试听: offered whenever the new person will have a voice; ticked, one paid clip is started right after the profile is made.
  const [audition, setAudition] = useState(true);
  const willHaveVoice = category === 'person' && !voiceCheck.problem && Boolean(voiceCheck.voice || voiceCheck.generate_voice);
  const create = async () => {
    if (busy || voiceCheck.problem) return; setBusy(true); setError('');
    try {
      const result = await sdk.assets.createAssetGeneration({ category, name, description, appearance_brief: brief,
        ...(voiceCheck.voice ? { voice: voiceCheck.voice } : {}), ...(voiceCheck.generate_voice ? { generate_voice: voiceCheck.generate_voice } : {}) });
      setAsset(result); setId(result.asset_id); onChanged(result.category);
      if (willHaveVoice && audition && result.voice) {
        try { await sdk.assets.startVoiceAudition(result.asset_id, { idempotency_key: `create:${result.asset_id}` }); }
        catch (cause) { setError(`档案已创建，声音试听没有开始：${formatApiError(cause)}。可以在下面重新生成试听。`); }
      }
    } catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!id || !await ask({ title: '移除资产档案', message: '档案会移到“已移除档案”，可以恢复。所有生成素材及已有引用保留。', confirmLabel: '移入回收', tone: 'danger' })) return;
    setBusy(true);
    try { await sdk.assets.deleteAssetGeneration(id); onChanged(asset?.category ?? category); onClose(); } catch (cause) { setError(formatApiError(cause)); } finally { setBusy(false); }
  };
  return <Dialog open size="large" className="asset-generation" title={id ? `${asset?.name ?? config.label} · 候选生成` : '新建资产 · 候选生成'} onClose={onClose}>
    {error && <Alert tone="danger">{error}</Alert>}
    {!id ? <form className="sg-form" onSubmit={event => { event.preventDefault(); void create(); }}>
      <FormGrid className="sg-form-grid"><Field label="资产分类"><Select value={category} disabled={busy} onValueChange={value => setCategory(value as AssetCategory)}>{Object.entries(ASSET_GENERATION_CONFIG).map(([value, item]) => <option key={value} value={value}>{item.label}</option>)}</Select></Field>
        <Field label="资产名称"><Input required maxLength={100} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></Field></FormGrid>
      <Field label="候选共同特征" hint={config.hint}><Textarea required maxLength={1000} value={brief} disabled={busy} onChange={event => setBrief(event.target.value)} /></Field>
      {category === 'person' && <Checkbox label="生成音色：按上面的描述设计这个人物的声音（音色、音域、声音风格）；下面填了的项照用，没填的由 AI 推断" checked={generateVoice} disabled={busy} onCheckedChange={checked => setGenerateVoice(Boolean(checked))} />}
      {category === 'person' && <FormGrid className="sg-form-grid">
        <Field label="音色（可选）"><Input maxLength={200} value={timbre} onChange={event => setTimbre(event.target.value)} disabled={busy} /></Field>
        <Field label="音域（可选）"><Input maxLength={200} value={range} onChange={event => setRange(event.target.value)} disabled={busy} /></Field>
        <Field label="声音风格（可选，逗号分隔）"><Input value={tags} onChange={event => setTags(event.target.value)} disabled={busy} /></Field>
      </FormGrid>}
      {category === 'person' && (voiceCheck.problem ? <p className="ds-error" role="alert">{voiceCheck.problem}</p> : <p className="ds-hint">{generateVoice ? '创建时用 Agent 设置里的文本模型设计声音（会产生 API 用量），声音设定随档案保存，做歌时使用。' : '声音信息可以不填；要填就音色、音域、声音风格三项都填，或勾选“生成音色”。'}</p>)}
      {willHaveVoice && <Checkbox label="同时生成一段声音试听：用 Qwen3-TTS 声音设计（RunningHub 国际站）按声音设定朗读一句试听句，按实际运行时长计费" checked={audition} disabled={busy} onCheckedChange={checked => setAudition(Boolean(checked))} />}
      <Field label="用途与简介（可选）"><Textarea maxLength={1000} value={description} onChange={event => setDescription(event.target.value)} disabled={busy} /></Field>
      <p className="ds-hint">给出风格与感觉，系统负责整体设计；生成后挑喜欢的图片继续收敛，确认后才提交生图。</p>
      <ActionBar  className="sg-actions"><Button onClick={onClose} disabled={busy}>取消</Button><Button type="submit" variant="primary" busy={busy} disabled={!name.trim() || !brief.trim() || Boolean(voiceCheck.problem)}>创建并设置候选</Button></ActionBar>
    </form> : asset ? <>
      <p className="ds-hint">{config.label} · {asset.description || '生成候选先进入素材库，由你选定后用于长期复用。'}</p>
      {asset.voice && <p className="ds-hint">声音：{voiceSummary(asset.voice)}</p>}
      {asset.voice && asset.category === 'person' && asset.output_purpose !== 'debug' && <VoiceAuditionPanel assetId={asset.asset_id} />}
      <CandidateGenerator key={asset.asset_id} asset={asset} onGenerate={input => sdk.assets.generateAssetCandidates(asset.asset_id, input)} onAnalyze={input => sdk.assets.inferAssetPreferences(asset.asset_id, input)} onListStylePresets={listStylePresets} onResolveStylePresets={resolveStylePresets} onListStylePresetExamples={listStylePresetExamples} styleActions={sdk.assets}
        onPick={materialId => sdk.assets.confirmAssetImage(asset.asset_id, { set_id: asset.candidate_set!.set_id, candidate_material_id: materialId })} onChanged={changed} onNotice={(tone, text) => toast.show(text, { tone })} />
      <CardFooter className="sg-detail-foot"><Button icon="trash" disabled={busy || running} onClick={() => void remove()}>移入回收</Button></CardFooter>
    </> : !error && <Loading label="正在读取资产生成信息…" />}
  </Dialog>;
}
